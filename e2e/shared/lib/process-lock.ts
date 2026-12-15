import * as fs from "node:fs";
import * as path from "node:path";

/**
 * Run `fn` while holding a lock shared by every process on this machine: a `mkdir` lock
 * directory, the same atomic primitive the state store uses (shared/lib/state.ts), but waiting
 * asynchronously so the caller's event loop keeps running.
 */
export async function withProcessLock<T>(
  lockDir: string,
  fn: () => Promise<T>,
  opts: { timeoutMs?: number; retryMs?: number } = {},
): Promise<T> {
  const timeoutMs = opts.timeoutMs ?? 300_000;
  const retryMs = opts.retryMs ?? 200;
  const deadline = Date.now() + timeoutMs;
  fs.mkdirSync(path.dirname(lockDir), { recursive: true });
  for (;;) {
    try {
      fs.mkdirSync(lockDir);
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      if (Date.now() >= deadline) {
        throw new Error(`timed out after ${timeoutMs}ms waiting for lock ${lockDir} (stale? remove it if no test is running)`);
      }
      await new Promise((resolve) => setTimeout(resolve, retryMs));
    }
  }
  try {
    return await fn();
  } finally {
    fs.rmdirSync(lockDir);
  }
}
