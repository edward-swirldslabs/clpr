/**
 * Starts the cache restore as the background task `caches` (see
 * .github/scripts/bg-task.sh) and returns at once. The cache service
 * credentials reach only this action's processes, which is why the restore runs
 * here and not in a `run:` step.
 */

import { spawnSync } from "node:child_process";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import * as core from "@actions/core";
import { BG_TASK_NAME, parseEntries, restoreResultsPath } from "./entries.js";

function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`bg-cache: ${name} must be set`);
  return value;
}

function main(): void {
  const entries = parseEntries(core.getInput("entries", { required: true }));
  const resultsPath = restoreResultsPath(requireEnv("E2E_RUN_DIR"));

  core.saveState("entries", JSON.stringify(entries));
  core.saveState("resultsPath", resultsPath);

  const distDir = path.dirname(fileURLToPath(import.meta.url));
  const bgTask = path.resolve(distDir, "../../../scripts/bg-task.sh");
  const restoreScript = path.join(distDir, "restore.mjs");
  const started = spawnSync("bash", [bgTask, "start", BG_TASK_NAME, "--", process.execPath, restoreScript], {
    env: { ...process.env, BG_CACHE_ENTRIES: JSON.stringify(entries), BG_CACHE_RESULTS_PATH: resultsPath },
    stdio: "inherit",
  });
  if (started.status !== 0) throw new Error(`bg-cache: bg-task.sh start exited with ${started.status}`);
}

try {
  main();
} catch (error) {
  core.setFailed(error as Error);
}
