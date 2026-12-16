/**
 * retry.ts — small synchronous retry/poll helpers.
 *
 * The setup scripts drive yahcli via spawnSync (see lib/yahcli.ts) and fetch
 * StateProofs synchronously, so these helpers are sync too (no async plumbing
 * to thread through the call sites).
 */

/** Block the current thread for `ms` without spinning the CPU. */
export function sleepSync(ms: number): void {
  if (ms <= 0) return;
  // Atomics.wait on a throwaway SharedArrayBuffer is the standard way to sleep
  // synchronously in Node without a busy loop or spawning `sleep`.
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** Async sleep helper for polling loops in async setup/deploy scripts. */
export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Run `attempt` repeatedly until it returns without throwing or the deadline
 * passes. Re-thrown errors abort early when `shouldRetry` returns false.
 *
 * Used for cross-network CLPR proof verification: a Hiero-flavoured ledger's
 * config StateProof can be rejected by a *peer* verifier until the peer has the
 * TSS/WRAPS key material the proof binds (the recursive proof needs a few blocks
 * of settle time). Re-fetching a fresher proof and retrying covers that.
 */
export function retryUntilSuccess<T>(
  attempt: () => T,
  opts: {
    label: string;
    timeoutMs: number;
    intervalMs: number;
    /** Return false to stop retrying and rethrow immediately. Default: always retry. */
    shouldRetry?: (err: unknown) => boolean;
  },
): T {
  const deadline = Date.now() + opts.timeoutMs;
  let lastErr: unknown;
  let n = 0;
  for (; ;) {
    n++;
    try {
      return attempt();
    } catch (err) {
      lastErr = err;
      if (opts.shouldRetry && !opts.shouldRetry(err)) throw err;
      if (Date.now() >= deadline) break;
      const msg = err instanceof Error ? err.message.split("\n")[0] : String(err);
      const remaining = Math.max(0, Math.round((deadline - Date.now()) / 1000));
      console.log(
        `[retry ${opts.label}] attempt ${n} failed (${msg}); retrying in ` +
        `${Math.round(opts.intervalMs / 1000)}s (~${remaining}s left)…`,
      );
      sleepSync(opts.intervalMs);
    }
  }
  throw lastErr;
}
