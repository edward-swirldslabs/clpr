import { ethers } from "ethers";
import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, statSync } from "node:fs";
import path from "node:path";
import { isBlockLagError } from "./evm-signer.js";

// ── Active infra-rejection watcher ──────────────────────────────────────────
//
// A CLPR bundle can be hard-REJECTED by a peer ledger (e.g. a Hiero-based
// ClprSubmitBundleHandler rejecting with CLPR_RUNNING_HASH_MISMATCH) with no
// on-chain trace at all — nothing reverts, no event fires, the relay just
// silently re-queues forever. Left alone, `waitForEvent` has no way to tell
// that apart from "the relay just hasn't gotten to it yet", so it burns the
// full timeout before reporting anything.
//
// These patterns are the same hard-failure signals `getLatestInfraFailureHint`
// looks for post-timeout (see below), but here they're checked ACTIVELY, every
// poll, against only the log bytes appended since this wait started — so a
// rejection that appears mid-wait surfaces well before the full timeout
// instead of waiting it out. Because several waits can be polling the same
// shared log files concurrently, a sighting isn't immediately fatal: see
// `createRejectionWatcher`'s grace window below.
const HARD_FAILURE_PATTERNS: RegExp[] = [
  // A relay can race itself and resubmit an already-applied bundle. The ledger
  // reports CLPR_NO_PROGRESS for that idempotent replay while the real flow
  // continues; every other rejected status remains a terminal signal.
  /REJECTED status=(?!CLPR_NO_PROGRESS\b)\S+/,
  /CLPR_[A-Z_]*MISMATCH/,
  /submitBundle status=FAILED|submitBundle returned:FAILED/i,
  /EvmBundlePreVerifier|bundle pre-verification reverted/i,
];

export interface LogCursor {
  path: string;
  offset: number;
}

function logRoots(): string[] {
  // The pipeline writes relay / port-forward logs to RUN_LOGS_DIR
  // (<product>/runtime/logs; exported by set-env-vars.sh, which the test runners
  // source). The cwd-relative dirs are kept as a fallback for a bare `vitest` run.
  // A concurrent test track's yahcli output (YAHCLI_LOG_DIR) is watched by that track only.
  const roots = [
    ...(process.env.RUN_LOGS_DIR ? [process.env.RUN_LOGS_DIR] : []),
    ...(process.env.YAHCLI_LOG_DIR ? [process.env.YAHCLI_LOG_DIR] : []),
    path.join(process.cwd(), "logs"),
    path.join(process.cwd(), ".run-logs"),
  ];
  return [...new Set(roots)].filter((dir) => existsSync(dir));
}

/** Snapshot every *.log file's current size so later scans only see NEW content. */
export function snapshotLogCursors(): LogCursor[] {
  const cursors: LogCursor[] = [];
  for (const dir of logRoots()) {
    for (const name of readdirSync(dir)) {
      if (!name.endsWith(".log")) continue;
      const filePath = path.join(dir, name);
      try {
        cursors.push({ path: filePath, offset: statSync(filePath).size });
      } catch {
        // File vanished between readdir and stat — skip it.
      }
    }
  }
  return cursors;
}

/**
 * Read only the bytes appended to each tracked log since its cursor (advancing
 * the cursor as it goes) and check them against HARD_FAILURE_PATTERNS. Returns
 * the first matching line, prefixed with its file, or null.
 */
export function scanForNewRejection(cursors: LogCursor[]): string | null {
  for (const cursor of cursors) {
    let size: number;
    try {
      size = statSync(cursor.path).size;
    } catch {
      continue; // Rotated/removed — skip.
    }
    if (size <= cursor.offset) continue;

    let chunk: string;
    try {
      const length = size - cursor.offset;
      const buffer = Buffer.alloc(length);
      const fd = openSync(cursor.path, "r");
      readSync(fd, buffer, 0, length, cursor.offset);
      closeSync(fd);
      chunk = buffer.toString("utf8");
    } catch {
      continue;
    } finally {
      cursor.offset = size;
    }

    for (const line of chunk.split("\n")) {
      if (HARD_FAILURE_PATTERNS.some((p) => p.test(line))) {
        return `${path.relative(process.cwd(), cursor.path)}: ${line.trim()}`;
      }
    }
  }
  return null;
}

// A rejection sighting isn't proof this wait's own transaction was the victim —
// under concurrent load, several waits poll the same shared log files, so the
// first hard-failure line any of them sees may belong to a completely different
// transaction. And relays routinely log short bursts of rejections that do no
// harm: a green run has logged CLPR_RUNNING_HASH_MISMATCH a dozen times in 80
// minutes, in bursts of 3–4 lines about a second apart, all on one connection,
// while every test passed. A wedged channel looks different: the relay keeps
// resubmitting and the rejections keep coming (thousands of
// CLPR_RUNNING_HASH_MISMATCH and CLPR_BUNDLE_VERIFICATION_FAILED lines).
// So a sighting is fatal only if rejections are STILL arriving a grace window
// after the first one, and the awaited event/count hasn't landed meanwhile.
const REJECTION_GRACE_MS = 10_000;

/**
 * Wraps `scanForNewRejection` with a persistence check: the first sighted
 * rejection is remembered, the logs keep being scanned on every check, and the
 * rejection is reported as fatal only once new rejections have kept appearing
 * for at least the grace window (the caller only calls `check()` on ticks where
 * its own success condition wasn't already met). A burst that stops sooner is
 * left to the wait's own timeout, which still reports it as the latest infra hint.
 */
export function createRejectionWatcher(cursors: LogCursor[], pollIntervalMs: number, logPrefix: string) {
  let pending: { message: string; firstSeen: number; lastSeen: number } | null = null;
  const graceMs = Math.min(3 * pollIntervalMs, REJECTION_GRACE_MS);

  return function checkForFatalRejection(): string | null {
    const rejection = scanForNewRejection(cursors);
    const now = Date.now();
    if (rejection) {
      if (pending) {
        pending.lastSeen = now;
        pending.message = rejection;
      } else {
        pending = { message: rejection, firstSeen: now, lastSeen: now };
        console.log(
          `${logPrefix} potential hard infra rejection sighted — fatal only if rejections are ` +
            `still arriving ${Math.round(graceMs / 1000)}s from now:\n  ${rejection}`,
        );
      }
    }
    return pending && pending.lastSeen - pending.firstSeen >= graceMs ? pending.message : null;
  };
}

export interface WaitOptions {
  /** Maximum time to wait in milliseconds (default: 60_000) */
  timeoutMs?: number;
  /** How often to poll for new events in milliseconds (default: 2_000) */
  pollIntervalMs?: number;
  /** First block to scan, inclusive. Defaults to the latest block when waiting starts. */
  fromBlock?: number;
}

/**
 * Polls `contract.queryFilter` until an event matching `filter` is found, or
 * the timeout is reached.
 *
 * @param contract         - The ethers Contract to query
 * @param eventName        - Name of the event to watch
 * @param filter           - An optional predicate applied to each log
 * @param options          - Timeout / poll-interval configuration
 * @returns The first matching `ethers.EventLog`
 */
export async function waitForEvent(
  contract: ethers.Contract,
  eventName: string,
  filter?: (log: ethers.EventLog) => boolean,
  options: WaitOptions = {},
): Promise<ethers.EventLog> {
  const { timeoutMs = 60_000, pollIntervalMs = 500, fromBlock } = options;

  const provider = contract.runner?.provider;
  if (!provider) throw new Error("Contract has no provider attached");

  const addr = await contract.getAddress();
  const startBlock = fromBlock ?? await provider.getBlockNumber();
  const startedAt = Date.now();
  const deadline = startedAt + timeoutMs;
  let lastCheckedBlock = startBlock;
  let pollCount = 0;

  console.log(
    `[wait-for-event] waiting for "${eventName}" on ${addr} from block ${startBlock} ` +
      `(timeout ${Math.round(timeoutMs / 1000)}s, poll every ${pollIntervalMs}ms)`,
  );

  // Heartbeat cadence: every ~15s of elapsed wait, so a stuck poll loop isn't
  // silent for the whole timeout window — the log tells you it's still alive
  // and polling vs. having hung somewhere else entirely.
  const HEARTBEAT_MS = 15_000;
  let nextHeartbeatAt = startedAt + HEARTBEAT_MS;

  // Only new log bytes appended from this point on are considered — a
  // rejection logged before this wait started (e.g. from an earlier test)
  // must never fail THIS wait.
  const rejectionCursors = snapshotLogCursors();
  const checkForFatalRejection = createRejectionWatcher(rejectionCursors, pollIntervalMs, "[wait-for-event]");

  while (Date.now() < deadline) {
    const currentBlock = await provider.getBlockNumber();
    lastCheckedBlock = currentBlock;
    pollCount++;

    // Guard: skip this poll if the chain hasn't advanced past startBlock yet.
    // eth_getLogs rejects fromBlock > toBlock with -32602 Invalid params, which
    // can happen when startBlock was captured as currentBlock+1 but no new block
    // has been produced before the first poll (e.g. Hiero txs complete faster
    // than Besu's block interval).
    if (currentBlock >= startBlock) {
      // A node a block behind its own head has nothing new yet: poll again.
      const logs = (await contract
        .queryFilter(contract.filters[eventName](), startBlock, currentBlock)
        .catch((err: unknown) => {
          if (isBlockLagError(err)) return [];
          throw err;
        })) as ethers.EventLog[];

      for (const log of logs) {
        if (!filter || filter(log)) {
          console.log(
            `[wait-for-event] "${eventName}" observed on ${addr} at block ${log.blockNumber} ` +
              `(${pollCount} polls, ${Math.round((Date.now() - startedAt) / 1000)}s elapsed)`,
          );
          return log;
        }
      }
    }

    // Checked AFTER the event scan above, so a match on this very tick always
    // wins over a rejection whose grace window happens to expire on this tick.
    const rejection = checkForFatalRejection();
    if (rejection) {
      throw new Error(
        `Hard infra rejection confirmed while waiting for "${eventName}" on ${addr} ` +
          `(after ${pollCount} polls, ${Math.round((Date.now() - startedAt) / 1000)}s elapsed, ` +
          `grace window expired without "${eventName}" arriving):\n` +
          `  ${rejection}\n` +
          `  This is a live log signal, not a polling timeout — the underlying operation failed ` +
          `and will never emit "${eventName}".`,
      );
    }

    if (Date.now() >= nextHeartbeatAt) {
      const elapsedS = Math.round((Date.now() - startedAt) / 1000);
      console.log(
        `[wait-for-event] still waiting for "${eventName}" on ${addr} — ` +
          `${pollCount} polls so far, latest block ${currentBlock}, ${elapsedS}s elapsed`,
      );
      nextHeartbeatAt = Date.now() + HEARTBEAT_MS;
    }

    await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
  }

  // Summarize what did happen on this contract in the scanned range.
  let otherEventsSummary = "(diagnostic query failed)";
  try {
    const rawLogs = await provider.getLogs({
      address: addr,
      fromBlock: startBlock,
      toBlock: lastCheckedBlock,
    });
    if (rawLogs.length === 0) {
      otherEventsSummary = "none";
    } else {
      const nameCounts: Record<string, number> = {};
      for (const raw of rawLogs) {
        let name: string;
        try {
          name = contract.interface.parseLog({ topics: raw.topics as string[], data: raw.data })?.name ?? "(unknown)";
        } catch {
          name = "(unparseable)";
        }
        nameCounts[name] = (nameCounts[name] ?? 0) + 1;
      }
      otherEventsSummary = Object.entries(nameCounts)
        .map(([n, c]) => `${n}x${c}`)
        .join(", ");
    }
  } catch {
    // Keep main timeout as primary signal.
  }

  const infraHint = getLatestInfraFailureHint();
  const infraSection = infraHint
    ? `\n  latest infra hint: ${infraHint}`
    : "";

  const rangeStart = Math.min(startBlock, lastCheckedBlock);
  const rangeEnd = Math.max(startBlock, lastCheckedBlock);

  throw new Error(
    `Timed out after ${timeoutMs}ms waiting for event "${eventName}" on ${addr}\n` +
    `  scanned blocks ${rangeStart}-${rangeEnd} (${pollCount} polls, every ${pollIntervalMs}ms)\n` +
    `  other events on contract in range: ${otherEventsSummary}` +
      infraSection,
  );
}

/**
 * Surface the most relevant infra-side rejection when tests time out.
 * This is read-only and best-effort; failures here must never mask the timeout.
 */
function getLatestInfraFailureHint(): string | null {
  try {
    const roots = logRoots();

    const candidates = roots
      .flatMap((dir) =>
        readdirSync(dir)
          .filter((name) => name.endsWith(".log"))
          .map((name) => ({
            name,
            fullPath: path.join(dir, name),
            relativePath: path.relative(process.cwd(), path.join(dir, name)),
            mtimeMs: statSync(path.join(dir, name)).mtimeMs,
            priority:
              /clpr-evm-endpoint|tests\.log|root-container|swirlds/i.test(name)
                ? 3
                : /relay|hiero|besu/i.test(name)
                  ? 1
                  : 0,
          })),
      )
      .sort((a, b) => {
        if (b.priority !== a.priority) return b.priority - a.priority;
        return b.mtimeMs - a.mtimeMs;
      });

    // Keep the scan bounded and focused on the most recent activity.
    const recent = candidates.slice(0, 20);

    if (recent.length === 0) {
      return null;
    }

    const signalPatterns = [
      { r: /EvmBundlePreVerifier|bundle pre-verification reverted/i, w: 5 },
      { r: /submitBundle status=FAILED|submitBundle returned:FAILED/i, w: 5 },
      { r: /Execution reverted|revert(ed)? data/i, w: 4 },
      { r: /CLPR_VERIFIER|INSUFFICIENT_PAYER_BALANCE/i, w: 4 },
      { r: /ConnectException|StatusRuntimeException|io\.grpc|ClprSyncException/i, w: 3 },
      { r: /\bFAILED\b|\bERROR\b|\bWARN\b/i, w: 2 },
      { r: /exception|timeout|rejected|cannot|unable|refused/i, w: 2 },
    ];

    type Scored = { line: string; score: number; file: string };
    const scored: Scored[] = [];
    for (const file of recent) {
      const content = readFileSync(file.fullPath, "utf8");
      // Tail-focused scan: startup logs are noisy; failures are usually near the end.
      const lines = content.split("\n").slice(-450);
      for (let idx = lines.length - 1; idx >= 0; idx--) {
        const line = lines[idx]?.trim();
        if (!line) continue;
        let score = file.priority;
        for (const p of signalPatterns) {
          if (p.r.test(line)) {
            score += p.w;
          }
        }
        if (score >= 5) {
          scored.push({ line, score, file: file.relativePath });
        }
      }
    }

    scored.sort((a, b) => b.score - a.score);
    const hits: string[] = [];
    const seen = new Set<string>();
    for (const s of scored) {
      const normalized = s.line.replace(/\s+/g, " ").slice(0, 420);
      const key = `${s.file}:${normalized}`;
      if (seen.has(key)) continue;
      seen.add(key);
      hits.push(`${s.file}: ${normalized}`);
      if (hits.length >= 3) break;
    }

    if (hits.length === 0) {
      const newest = recent[0]!;
      return `no high-signal failure line found in recent logs (newest: ${newest.relativePath})`;
    }

    return hits.join(" || ");
  } catch {
    return null;
  }
}

/**
 * Waits for the `ResponseReceived` event emitted by a PingPong contract.
 *
 * @param pingPongContract - The PingPong contract instance
 * @param connectionId     - The connectionId to filter by
 * @param messageId        - Optional messageId to filter by (any message if omitted)
 * @param options          - Timeout / poll-interval configuration
 */
export async function waitForResponse(
  pingPongContract: ethers.Contract,
  connectionId: string,
  messageId?: string,
  options: WaitOptions = {},
): Promise<ethers.EventLog> {
  return waitForEvent(
    pingPongContract,
    "ResponseReceived",
    (log) => {
      const [logConnectionId, logMessageId] = log.args as unknown as [string, string, ...unknown[]];
      if (logConnectionId !== connectionId) return false;
      if (messageId !== undefined && logMessageId !== messageId) return false;
      return true;
    },
    options,
  );
}

/**
 * Waits for the `MessageReceived` event emitted by a PingPong contract.
 *
 * @param pingPongContract - The PingPong contract instance
 * @param connectionId     - The connectionId to filter by
 * @param options          - Timeout / poll-interval configuration
 */
export async function waitForMessageReceived(
  pingPongContract: ethers.Contract,
  connectionId: string,
  options: WaitOptions = {},
): Promise<ethers.EventLog> {
  return waitForEvent(
    pingPongContract,
    "MessageReceived",
    (log) => {
      const [logConnectionId] = log.args as unknown as [string, ...unknown[]];
      return logConnectionId === connectionId;
    },
    options,
  );
}

/**
 * Poll an arbitrary bigint counter (e.g. `getMessageCallCount()`,
 * `getConnectionStatus()`) until it reaches `target`, or the timeout is
 * reached. Used where there's no discrete on-chain event to filter on.
 *
 * Shares `waitForEvent`'s resilience: a heartbeat every ~15s so a stuck loop
 * isn't silent, and the same active infra-rejection watcher, so a hard
 * failure (e.g. CLPR_RUNNING_HASH_MISMATCH) is reported well before the full
 * timeout — after a short grace window rather than instantly, since a
 * concurrent wait's rejection can otherwise be misattributed to this one.
 */
export async function waitForCount(
  read: () => Promise<bigint>,
  target: bigint,
  timeoutMs: number,
  label: string,
  pollIntervalMs = 500,
): Promise<bigint> {
  const startedAt = Date.now();
  const deadline = startedAt + timeoutMs;
  const rejectionCursors = snapshotLogCursors();
  const checkForFatalRejection = createRejectionWatcher(rejectionCursors, pollIntervalMs, "[wait-for-count]");

  console.log(
    `[wait-for-count] waiting for ${label} >= ${target} ` +
      `(timeout ${Math.round(timeoutMs / 1000)}s, poll every ${pollIntervalMs}ms)`,
  );

  const HEARTBEAT_MS = 15_000;
  let nextHeartbeatAt = startedAt + HEARTBEAT_MS;
  let last = -1n;

  while (Date.now() < deadline) {
    last = await read();
    if (last >= target) {
      console.log(
        `[wait-for-count] ${label} reached ${last} (target ${target}) after ` +
          `${Math.round((Date.now() - startedAt) / 1000)}s`,
      );
      return last;
    }

    const rejection = checkForFatalRejection();
    if (rejection) {
      throw new Error(
        `Hard infra rejection confirmed while waiting for ${label} >= ${target} ` +
          `(last=${last}, ${Math.round((Date.now() - startedAt) / 1000)}s elapsed, ` +
          `grace window expired without ${label} reaching ${target}):\n` +
          `  ${rejection}\n` +
          `  This is a live log signal, not a polling timeout — the underlying operation failed ` +
          `and ${label} will never reach ${target}.`,
      );
    }

    if (Date.now() >= nextHeartbeatAt) {
      console.log(
        `[wait-for-count] still waiting for ${label} >= ${target} — last=${last}, ` +
          `${Math.round((Date.now() - startedAt) / 1000)}s elapsed`,
      );
      nextHeartbeatAt = Date.now() + HEARTBEAT_MS;
    }

    await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
  }

  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label} >= ${target} (last=${last})`);
}
