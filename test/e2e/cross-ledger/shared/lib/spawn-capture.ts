/**
 * spawnSync's captured result, without blocking the event loop: independent child processes (and
 * other async work) can overlap.
 */

import { spawn } from "node:child_process";

/** The fields of spawnSync's result that callers read. */
export interface CapturedProcess {
  stdout: string;
  stderr: string;
  /** Exit code; null when the process couldn't start or was killed by a signal. */
  status: number | null;
  /** Set when the process couldn't start (e.g. a missing executable). */
  error: Error | null;
}

/** Run `command` to completion and capture its output. Never rejects: a spawn failure lands in `error`. */
export function spawnCapture(
  command: string,
  args: readonly string[],
  options: { cwd?: string; env?: NodeJS.ProcessEnv } = {},
): Promise<CapturedProcess> {
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    const child = spawn(command, args, { cwd: options.cwd, env: options.env });
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
    child.on("error", (error) => resolve({ stdout, stderr, status: null, error }));
    child.on("close", (status) => resolve({ stdout, stderr, status, error: null }));
  });
}
