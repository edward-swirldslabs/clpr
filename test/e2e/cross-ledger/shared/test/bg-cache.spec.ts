/**
 * Pure logic of the bg-cache action (.github/actions/bg-cache): which cache
 * entries the workflow asks for, and which of them are saved after a green job.
 * The @actions/cache calls themselves can only be verified in CI.
 */

import { describe, expect, it } from "vitest";
import {
  BG_TASK_NAME,
  describeRestore,
  entriesToSave,
  parseEntries,
  parseRestoreResults,
  restoreResultsPath,
  type CacheEntry,
} from "../../.github/actions/bg-cache/src/entries.js";

const deps: CacheEntry = {
  name: "gradle-deps",
  paths: ["~/.gradle/caches", "!~/.gradle/caches/build-cache-1", "~/.gradle/wrapper"],
  key: "Linux-gradle-deps-9.5.1-none-aaa-none",
  restoreKeys: ["Linux-gradle-deps-9.5.1-none-", "Linux-gradle-deps-"],
};
const forge: CacheEntry = {
  name: "forge-smart-contracts",
  paths: ["clpr-smart-contracts/cache", "clpr-smart-contracts/out"],
  key: "Linux-forge-cache-bbb",
  restoreKeys: [],
};

describe("parseEntries", () => {
  it("parses a list of entries", () => {
    expect(parseEntries(JSON.stringify([deps, forge]))).toEqual([deps, forge]);
  });

  it("defaults restoreKeys to an empty list", () => {
    const { restoreKeys: _omitted, ...withoutRestoreKeys } = forge;
    expect(parseEntries(JSON.stringify([withoutRestoreKeys]))).toEqual([forge]);
  });

  it("rejects input that is not JSON", () => {
    expect(() => parseEntries("not json")).toThrow(/not valid JSON/);
  });

  it("rejects anything but a non-empty list", () => {
    expect(() => parseEntries("{}")).toThrow(/non-empty JSON array/);
    expect(() => parseEntries("[]")).toThrow(/non-empty JSON array/);
  });

  it("rejects an entry without a name, key or paths", () => {
    expect(() => parseEntries(JSON.stringify([{ ...forge, name: "" }]))).toThrow(/name/);
    expect(() => parseEntries(JSON.stringify([{ ...forge, key: "" }]))).toThrow(/key/);
    expect(() => parseEntries(JSON.stringify([{ ...forge, paths: [] }]))).toThrow(/paths/);
  });

  it("rejects a path or restore key that is not a non-empty string", () => {
    expect(() => parseEntries(JSON.stringify([{ ...forge, paths: [""] }]))).toThrow(/paths/);
    expect(() => parseEntries(JSON.stringify([{ ...forge, restoreKeys: [1] }]))).toThrow(/restoreKeys/);
  });

  it("rejects duplicate names, which would collide in the results file", () => {
    expect(() => parseEntries(JSON.stringify([forge, forge]))).toThrow(/duplicate.*forge-smart-contracts/);
  });

  it("rejects a name that is not a plain slug", () => {
    expect(() => parseEntries(JSON.stringify([{ ...forge, name: "a b" }]))).toThrow(/name/);
  });

  it("rejects fields it does not know, so a typo is not silently ignored", () => {
    expect(() => parseEntries(JSON.stringify([{ ...forge, restorekeys: [] }]))).toThrow(/unknown field.*restorekeys/);
  });
});

describe("entriesToSave", () => {
  it("saves a miss", () => {
    expect(entriesToSave([deps], { "gradle-deps": null })).toEqual([deps]);
  });

  it("saves an entry restored through a restore key, since its key is new", () => {
    expect(entriesToSave([deps], { "gradle-deps": "Linux-gradle-deps-9.5.1-none-old-none" })).toEqual([deps]);
  });

  it("does not save an exact hit", () => {
    expect(entriesToSave([deps], { "gradle-deps": deps.key })).toEqual([]);
  });

  it("decides per entry", () => {
    expect(entriesToSave([deps, forge], { "gradle-deps": deps.key, "forge-smart-contracts": null })).toEqual([forge]);
  });

  it("fails when an entry has no restore result", () => {
    expect(() => entriesToSave([deps, forge], { "gradle-deps": deps.key })).toThrow(
      /no restore result for forge-smart-contracts/,
    );
  });
});

describe("parseRestoreResults", () => {
  it("parses the results file", () => {
    expect(parseRestoreResults('{"a":"key-a","b":null}')).toEqual({ a: "key-a", b: null });
  });

  it("rejects a file that is not an object of key-or-null", () => {
    expect(() => parseRestoreResults("[]")).toThrow(/restore results/);
    expect(() => parseRestoreResults('{"a":1}')).toThrow(/restore results/);
    expect(() => parseRestoreResults("nope")).toThrow(/restore results/);
  });
});

describe("describeRestore", () => {
  it("tells an exact hit, a restore-key hit and a miss apart", () => {
    expect(describeRestore(deps, deps.key)).toBe("gradle-deps: hit");
    expect(describeRestore(deps, "Linux-gradle-deps-old")).toBe("gradle-deps: restored from Linux-gradle-deps-old");
    expect(describeRestore(deps, null)).toBe("gradle-deps: miss");
  });
});

describe("restoreResultsPath", () => {
  it("lives in the directory bg-task.sh keeps for the task", () => {
    expect(restoreResultsPath("/run")).toBe(`/run/bg/${BG_TASK_NAME}/restored.json`);
  });
});
