/**
 * Pure logic of the bg-cache action: the cache entries the workflow asks for and
 * which of them are saved after a green job. No @actions/* imports, so it is
 * unit-tested without the cache service (shared/test/bg-cache.spec.ts).
 */

/** The bg-task.sh task the restore runs as; the workflow joins it with `bg-task.sh wait caches`. */
export const BG_TASK_NAME = "caches";

export interface CacheEntry {
  name: string;
  paths: string[];
  key: string;
  restoreKeys: string[];
}

/** Entry name -> the key that was restored (exact or through a restore key), or null on a miss. */
export type RestoreResults = Record<string, string | null>;

/** Where the restore task records what it matched; inside bg-task.sh's directory for the task. */
export function restoreResultsPath(runDir: string): string {
  return `${runDir}/bg/${BG_TASK_NAME}/restored.json`;
}

const ENTRY_FIELDS = new Set(["name", "paths", "key", "restoreKeys"]);
const NAME_PATTERN = /^[A-Za-z0-9_-]+$/;

const isNonEmptyString = (value: unknown): value is string => typeof value === "string" && value !== "";
const isNonEmptyStringList = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every(isNonEmptyString);

function parseEntry(raw: unknown, index: number): CacheEntry {
  const where = `entry ${index}`;
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new Error(`bg-cache: ${where} is not an object`);
  }
  const fields = raw as Record<string, unknown>;
  for (const field of Object.keys(fields)) {
    if (!ENTRY_FIELDS.has(field)) throw new Error(`bg-cache: ${where} has an unknown field "${field}"`);
  }
  if (typeof fields.name !== "string" || !NAME_PATTERN.test(fields.name)) {
    throw new Error(`bg-cache: ${where} needs a name made of letters, digits, "-" and "_"`);
  }
  if (!isNonEmptyString(fields.key)) throw new Error(`bg-cache: ${where} (${fields.name}) needs a non-empty key`);
  if (!isNonEmptyStringList(fields.paths) || fields.paths.length === 0) {
    throw new Error(`bg-cache: ${where} (${fields.name}) needs a non-empty list of non-empty paths`);
  }
  const restoreKeys = fields.restoreKeys ?? [];
  if (!isNonEmptyStringList(restoreKeys)) {
    throw new Error(`bg-cache: ${where} (${fields.name}) has restoreKeys that are not non-empty strings`);
  }
  return { name: fields.name, paths: fields.paths, key: fields.key, restoreKeys };
}

export function parseEntries(raw: string): CacheEntry[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(`bg-cache: entries are not valid JSON: ${(error as Error).message}`);
  }
  if (!Array.isArray(parsed) || parsed.length === 0) {
    throw new Error("bg-cache: entries must be a non-empty JSON array");
  }
  const entries = parsed.map(parseEntry);
  const seen = new Set<string>();
  for (const { name } of entries) {
    if (seen.has(name)) throw new Error(`bg-cache: duplicate entry name ${name}`);
    seen.add(name);
  }
  return entries;
}

export function parseRestoreResults(raw: string): RestoreResults {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("bg-cache: restore results are not valid JSON");
  }
  const isResults =
    typeof parsed === "object" &&
    parsed !== null &&
    !Array.isArray(parsed) &&
    Object.values(parsed).every((matched) => matched === null || typeof matched === "string");
  if (!isResults) throw new Error("bg-cache: restore results must be an object of entry name -> key or null");
  return parsed as RestoreResults;
}

/**
 * The entries to save: a miss, or a hit through a restore key (its own key is
 * new). Like actions/cache, an exact hit is never saved again.
 */
export function entriesToSave(entries: CacheEntry[], results: RestoreResults): CacheEntry[] {
  return entries.filter((entry) => {
    if (!(entry.name in results)) throw new Error(`bg-cache: no restore result for ${entry.name}`);
    return results[entry.name] !== entry.key;
  });
}

export function describeRestore(entry: CacheEntry, matchedKey: string | null): string {
  if (matchedKey === null) return `${entry.name}: miss`;
  if (matchedKey === entry.key) return `${entry.name}: hit`;
  return `${entry.name}: restored from ${matchedKey}`;
}
