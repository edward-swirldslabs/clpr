import type { ethers } from "ethers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createRejectionWatcher, scanForNewRejection, snapshotLogCursors, waitForEvent } from "./wait-for-response.js";

describe("active CLPR rejection scanning", () => {
  const originalRunLogsDir = process.env.RUN_LOGS_DIR;
  const tempDirs: string[] = [];

  afterEach(() => {
    if (originalRunLogsDir === undefined) delete process.env.RUN_LOGS_DIR;
    else process.env.RUN_LOGS_DIR = originalRunLogsDir;
    for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it("ignores an idempotent no-progress replay but catches a terminal rejection", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "clpr-log-scan-"));
    tempDirs.push(dir);
    process.env.RUN_LOGS_DIR = dir;
    const log = path.join(dir, "node.log");
    writeFileSync(log, "ready\n");
    const cursors = snapshotLogCursors();

    appendFileSync(log, "REJECTED status=CLPR_NO_PROGRESS (already applied)\n");
    expect(scanForNewRejection(cursors)).toBeNull();

    appendFileSync(log, "REJECTED status=CLPR_RUNNING_HASH_MISMATCH\n");
    expect(scanForNewRejection(cursors)).toContain("CLPR_RUNNING_HASH_MISMATCH");
  });

  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  it("does not report a sighted rejection as fatal while its grace window is still open", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "clpr-log-scan-"));
    tempDirs.push(dir);
    process.env.RUN_LOGS_DIR = dir;
    const log = path.join(dir, "node.log");
    writeFileSync(log, "ready\n");
    const cursors = snapshotLogCursors();

    // pollIntervalMs=20 -> grace window is min(3*20, 10_000) = 60ms.
    const checkForFatalRejection = createRejectionWatcher(cursors, 20, "[test]");

    // A rejection for some OTHER transaction lands while this wait is polling.
    appendFileSync(log, "REJECTED status=CLPR_RUNNING_HASH_MISMATCH (someone else's tx)\n");

    // Simulate this wait's own condition never being unsatisfied for the first
    // couple of poll ticks, well inside the 60ms grace window.
    expect(checkForFatalRejection()).toBeNull();
    await sleep(20);
    expect(checkForFatalRejection()).toBeNull();
  });

  it("does not report a burst of rejections that stops before the grace window passes", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "clpr-log-scan-"));
    tempDirs.push(dir);
    process.env.RUN_LOGS_DIR = dir;
    const log = path.join(dir, "node.log");
    writeFileSync(log, "ready\n");
    const cursors = snapshotLogCursors();

    // pollIntervalMs=20 -> grace window is 60ms.
    const checkForFatalRejection = createRejectionWatcher(cursors, 20, "[test]");

    // The shape a relay's harmless replay leaves: a few lines close together, then nothing.
    appendFileSync(log, "REJECTED status=CLPR_RUNNING_HASH_MISMATCH\n");
    expect(checkForFatalRejection()).toBeNull();
    await sleep(20);
    appendFileSync(log, "REJECTED status=CLPR_RUNNING_HASH_MISMATCH\n");
    expect(checkForFatalRejection()).toBeNull();

    // Well past the grace window, with no new rejection since: still not fatal.
    await sleep(100);
    expect(checkForFatalRejection()).toBeNull();
  });

  it("reports rejections that keep arriving past the grace window as fatal", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "clpr-log-scan-"));
    tempDirs.push(dir);
    process.env.RUN_LOGS_DIR = dir;
    const log = path.join(dir, "node.log");
    writeFileSync(log, "ready\n");
    const cursors = snapshotLogCursors();

    const checkForFatalRejection = createRejectionWatcher(cursors, 20, "[test]");

    // The shape of a wedged channel: the relay keeps resubmitting and the rejections keep coming.
    appendFileSync(log, "REJECTED status=CLPR_RUNNING_HASH_MISMATCH\n");
    expect(checkForFatalRejection()).toBeNull();
    await sleep(40);
    appendFileSync(log, "REJECTED status=CLPR_RUNNING_HASH_MISMATCH\n");
    expect(checkForFatalRejection()).toBeNull(); // 40ms in: still inside the 60ms window
    await sleep(40);
    appendFileSync(log, "REJECTED status=CLPR_RUNNING_HASH_MISMATCH\n");
    expect(checkForFatalRejection()).toContain("CLPR_RUNNING_HASH_MISMATCH"); // still arriving 80ms in
  });
});

describe("waitForEvent", () => {
  const originalRunLogsDir = process.env.RUN_LOGS_DIR;
  afterEach(() => {
    if (process.env.RUN_LOGS_DIR) rmSync(process.env.RUN_LOGS_DIR, { recursive: true, force: true });
    if (originalRunLogsDir === undefined) delete process.env.RUN_LOGS_DIR;
    else process.env.RUN_LOGS_DIR = originalRunLogsDir;
  });

  // eth_getLogs on a node a block behind, as ethers 6 wraps it.
  const GETLOGS_BLOCK_LAG = {
    code: "UNKNOWN_ERROR",
    error: { code: -32602, message: "Invalid params" },
    payload: { method: "eth_getLogs", params: [{ fromBlock: "0x2fd", toBlock: "0x2fc" }] },
  };
  const LOG = { blockNumber: 765 } as ethers.EventLog;
  const contractWith = (queryFilter: ReturnType<typeof vi.fn>) => {
    process.env.RUN_LOGS_DIR = mkdtempSync(path.join(tmpdir(), "clpr-wait-for-event-"));
    return {
      runner: { provider: { getBlockNumber: async () => 765 } },
      getAddress: async () => "0xabc",
      filters: { Ping: () => ({}) },
      queryFilter,
    } as unknown as ethers.Contract;
  };
  const wait = (contract: ethers.Contract) => waitForEvent(contract, "Ping", undefined, { fromBlock: 765, pollIntervalMs: 1, timeoutMs: 5_000 });

  it("keeps polling when the node is a block behind, then finds the log", async () => {
    const queryFilter = vi.fn().mockRejectedValueOnce(GETLOGS_BLOCK_LAG).mockResolvedValueOnce([LOG]);
    await expect(wait(contractWith(queryFilter))).resolves.toBe(LOG);
    expect(queryFilter).toHaveBeenCalledTimes(2);
  });

  it("still throws any other eth_getLogs error", async () => {
    const other = { ...GETLOGS_BLOCK_LAG, error: { code: -32000, message: "filter not found" } };
    await expect(wait(contractWith(vi.fn().mockRejectedValue(other)))).rejects.toBe(other);
  });
});
