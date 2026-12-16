import * as fs from "node:fs";
import * as os from "node:os";
import { describe, expect, it } from "vitest";

import { spawnCapture } from "./spawn-capture.js";

const node = process.execPath;

describe("spawnCapture", () => {
  it("captures stdout, stderr and the exit code", async () => {
    const result = await spawnCapture(node, ["-e", "process.stdout.write('out'); process.stderr.write('err'); process.exit(3)"]);

    expect(result).toEqual({ stdout: "out", stderr: "err", status: 3, error: null });
  });

  it("passes the working directory and environment through", async () => {
    const cwd = os.tmpdir();
    const result = await spawnCapture(node, ["-e", "process.stdout.write(process.cwd() + '|' + process.env.SPAWN_CAPTURE_PROBE)"], {
      cwd,
      env: { ...process.env, SPAWN_CAPTURE_PROBE: "seen" },
    });

    const [childCwd, probe] = result.stdout.split("|");
    expect(fs.realpathSync(childCwd)).toBe(fs.realpathSync(cwd));
    expect(probe).toBe("seen");
  });

  it("reports a command that can't start instead of rejecting", async () => {
    const result = await spawnCapture("/nonexistent/spawn-capture-probe", []);

    expect(result.status).toBeNull();
    expect(result.error?.message).toMatch(/ENOENT/);
  });

  it("lets two children run at the same time", async () => {
    const sleeper = ["-e", "setTimeout(() => {}, 400)"];
    const t0 = Date.now();

    await Promise.all([spawnCapture(node, sleeper), spawnCapture(node, sleeper)]);

    expect(Date.now() - t0).toBeLessThan(750);
  });
});
