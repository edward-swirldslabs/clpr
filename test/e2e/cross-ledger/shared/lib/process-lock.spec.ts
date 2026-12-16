import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { withProcessLock } from "./process-lock.js";

function freshLockDir(): string {
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), "process-lock-")), "nested", "test.lock");
}

describe("withProcessLock", () => {
  it("runs holders one at a time", async () => {
    const lockDir = freshLockDir();
    let inside = 0;
    let maxInside = 0;
    const holder = () =>
      withProcessLock(lockDir, async () => {
        inside++;
        maxInside = Math.max(maxInside, inside);
        await new Promise((resolve) => setTimeout(resolve, 20));
        inside--;
      }, { retryMs: 5 });

    await Promise.all([holder(), holder(), holder()]);

    expect(maxInside).toBe(1);
    expect(fs.existsSync(lockDir)).toBe(false);
  });

  it("releases the lock when the holder throws", async () => {
    const lockDir = freshLockDir();

    await expect(withProcessLock(lockDir, async () => { throw new Error("boom"); })).rejects.toThrow("boom");

    expect(fs.existsSync(lockDir)).toBe(false);
  });

  it("times out on a lock that is never released", async () => {
    const lockDir = freshLockDir();
    fs.mkdirSync(lockDir, { recursive: true });

    await expect(withProcessLock(lockDir, async () => "never", { timeoutMs: 50, retryMs: 10 })).rejects.toThrow(/timed out/);
  });
});
