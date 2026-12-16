/**
 * The background task: restores every entry concurrently and writes which key
 * each one matched, for the post step to decide what to save.
 */

import * as fs from "node:fs";
import * as cache from "@actions/cache";
import * as core from "@actions/core";
import { describeRestore, parseEntries, type CacheEntry, type RestoreResults } from "./entries.js";

function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`bg-cache: ${name} must be set`);
  return value;
}

/** Like actions/cache, a failed restore is a warning and counts as a miss; a bad request is an error. */
async function restoreEntry(entry: CacheEntry): Promise<string | null> {
  const startedAt = Date.now();
  let matchedKey: string | null = null;
  try {
    matchedKey = (await cache.restoreCache(entry.paths, entry.key, entry.restoreKeys)) ?? null;
  } catch (error) {
    if (error instanceof cache.ValidationError) throw error;
    core.warning(`bg-cache: restoring ${entry.name} failed: ${(error as Error).message}`);
  }
  core.info(`[bg-cache] ${describeRestore(entry, matchedKey)} (${Math.round((Date.now() - startedAt) / 1000)}s)`);
  return matchedKey;
}

async function main(): Promise<void> {
  const entries = parseEntries(requireEnv("BG_CACHE_ENTRIES"));
  const resultsPath = requireEnv("BG_CACHE_RESULTS_PATH");

  const matchedKeys = await Promise.all(entries.map(restoreEntry));
  const results: RestoreResults = Object.fromEntries(entries.map((entry, i) => [entry.name, matchedKeys[i]]));
  fs.writeFileSync(resultsPath, JSON.stringify(results));
}

main().catch((error) => core.setFailed(error as Error));
