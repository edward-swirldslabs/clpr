import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Runs yahcli / yahcliAsync against a fake launcher script. yahcli.ts reads its directories at
 * import time, so each case sets the env first and imports a fresh module.
 */
const ENV_KEYS = ["YAHCLI_LAUNCHER", "YAHCLI_DIR", "YAHCLI_LOG_DIR"] as const;
const saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
let workDir: string;

function fakeLauncher(body: string): void {
  const launcher = path.join(workDir, "fake-yahcli");
  fs.writeFileSync(launcher, `#!/usr/bin/env bash
counter="${workDir}/calls"
${body}
`, { mode: 0o755 });
  process.env.YAHCLI_LAUNCHER = launcher;
}

async function loadYahcli() {
  vi.resetModules();
  return import("./yahcli.js");
}

beforeEach(() => {
  workDir = fs.mkdtempSync(path.join(os.tmpdir(), "yahcli-run-"));
  process.env.YAHCLI_DIR = workDir;
  process.env.YAHCLI_LOG_DIR = path.join(workDir, "logs");
});

afterEach(() => {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  fs.rmSync(workDir, { recursive: true, force: true });
});

describe("yahcliAsync", () => {
  it("returns the output and writes the log on success", async () => {
    fakeLauncher('echo "account num=1234"');
    const { yahcliAsync } = await loadYahcli();

    const result = await yahcliAsync("probe", ["accounts", "info"], { payer: "1001" });

    expect(result.stdout).toContain("account num=1234");
    expect(fs.readFileSync(result.logPath, "utf8")).toContain("account num=1234");
    expect(path.dirname(result.logPath)).toBe(path.join(workDir, "logs"));
  });

  it("passes the config, working dir, network and payer before the subcommand", async () => {
    fakeLauncher('echo "$@"');
    const { yahcliAsync } = await loadYahcli();

    const result = await yahcliAsync("args", ["clpr", "get-ledger-configuration"], { payer: "1001", network: "localhost" });

    expect(result.stdout).toMatch(new RegExp(`-w ${workDir} -n localhost -p 1001 clpr get-ledger-configuration`));
  });

  it("uses the admin payer for administration and keeps it out of user operations", async () => {
    fakeLauncher('echo "$@"');
    const { yahcliAsync } = await loadYahcli();
    const result = await yahcliAsync("admin", ["clpr", "update-ledger-configuration"], { payer: "2", network: "localhost" });
    expect(result.stdout).toContain("-p 2 clpr update-ledger-configuration");
    await expect(yahcliAsync("reader", ["accounts", "balance"], { payer: "4", network: "localhost" })).rejects.toThrow(/system payer/);
  });

  it("throws on a FAILED line without retrying", async () => {
    fakeLauncher('echo x >> "$counter"; echo "FAILED something broke"');
    const { yahcliAsync } = await loadYahcli();

    await expect(yahcliAsync("fails", ["x"], { payer: "1001" })).rejects.toThrow(/reported FAILED/);
    expect(fs.readFileSync(path.join(workDir, "calls"), "utf8").trim().split("\n")).toHaveLength(1);
  });

  it("throws on a non-zero exit", async () => {
    fakeLauncher("exit 3");
    const { yahcliAsync } = await loadYahcli();

    await expect(yahcliAsync("exits", ["x"], { payer: "1001" })).rejects.toThrow(/exited 3/);
  });

  it("retries a BUSY throttle, then succeeds", async () => {
    fakeLauncher('echo x >> "$counter"; if [ "$(wc -l < "$counter")" -lt 2 ]; then echo "status BUSY"; exit 1; fi; echo done');
    const { yahcliAsync } = await loadYahcli();

    const result = await yahcliAsync("busy", ["x"], { payer: "1001" });

    expect(result.stdout).toContain("done");
    expect(fs.readFileSync(path.join(workDir, "calls"), "utf8").trim().split("\n")).toHaveLength(2);
  });

  it("retries a DUPLICATE_TRANSACTION precheck (concurrent calls with one payer)", async () => {
    fakeLauncher('echo x >> "$counter"; if [ "$(wc -l < "$counter")" -lt 2 ]; then echo ".!. FAILED - could not submit X (precheck=DUPLICATE_TRANSACTION, status=n/a)"; exit 0; fi; echo done');
    const { yahcliAsync } = await loadYahcli();

    const result = await yahcliAsync("dup", ["x"], { payer: "1001" });

    expect(result.stdout).toContain("done");
  });
});

describe("yahcli (sync)", () => {
  it("returns the same result shape as yahcliAsync", async () => {
    fakeLauncher('echo "account num=1234"');
    const { yahcli, yahcliAsync } = await loadYahcli();

    const sync = yahcli("sync", ["x"], { payer: "1001" });
    const async = await yahcliAsync("async", ["x"], { payer: "1001" });

    expect(sync.stdout).toBe(async.stdout);
    expect(sync.combined).toBe(async.combined);
  });

  it("throws on a FAILED line", async () => {
    fakeLauncher('echo "FAILED something broke"');
    const { yahcli } = await loadYahcli();

    expect(() => yahcli("fails", ["x"], { payer: "1001" })).toThrow(/reported FAILED/);
  });
});
