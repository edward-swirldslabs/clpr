/**
 * Saves, concurrently, every entry whose own key was not an exact hit. Runs only
 * after a green job (`post-if: success()`), like actions/cache.
 */

import * as fs from "node:fs";
import * as cache from "@actions/cache";
import * as core from "@actions/core";
import { entriesToSave, parseEntries, parseRestoreResults, type CacheEntry } from "./entries.js";

/** Like actions/cache: another job already saving the key is info, other save failures are warnings. */
async function saveEntry(entry: CacheEntry): Promise<void> {
  try {
    await cache.saveCache(entry.paths, entry.key);
    core.info(`[bg-cache] ${entry.name}: saved as ${entry.key}`);
  } catch (error) {
    if (error instanceof cache.ValidationError) throw error;
    if (error instanceof cache.ReserveCacheError) {
      core.info(`[bg-cache] ${entry.name}: ${(error as Error).message}`);
      return;
    }
    core.warning(`bg-cache: saving ${entry.name} failed: ${(error as Error).message}`);
  }
}

async function main(): Promise<void> {
  const entries = parseEntries(core.getState("entries"));
  const resultsPath = core.getState("resultsPath");
  if (!fs.existsSync(resultsPath)) {
    throw new Error(
      `bg-cache: no restore results at ${resultsPath}; "bg-task.sh wait caches" must run before the job ends`,
    );
  }
  const results = parseRestoreResults(fs.readFileSync(resultsPath, "utf8"));

  const toSave = entriesToSave(entries, results);
  for (const entry of entries) {
    if (!toSave.includes(entry)) core.info(`[bg-cache] ${entry.name}: exact hit, not saved`);
  }
  await Promise.all(toSave.map(saveEntry));
}

main().catch((error) => core.setFailed(error as Error));
