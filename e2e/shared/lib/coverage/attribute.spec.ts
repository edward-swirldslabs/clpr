import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { describe, expect, it } from "vitest";
import { AMBIGUOUS, Attributor, BETWEEN_FILES, readWindows } from "./attribute.js";

describe("Attributor", () => {
  const windows = [
    { file: "a", startMs: 10_000, endMs: 20_000, exit: 0 },
    { file: "b", startMs: 30_000, endMs: 40_000, exit: 1 },
    { file: "c", startMs: 35_000, endMs: 45_000, exit: 0 }, // a parallel track overlapping b
  ];
  const at = new Attributor(windows, 1_000);

  it("splits setup, tests and post around the windows, with tolerance", () => {
    expect(at.attribute(5_000)).toEqual({ phase: "setup" });
    expect(at.attribute(9_500)).toEqual({ phase: "tests", suite: "a" });
    expect(at.attribute(46_500)).toEqual({ phase: "post" });
    expect(at.attribute(undefined)).toEqual({ phase: "unknown" });
  });

  it("names the suite, or says why it cannot", () => {
    expect(at.attribute(15_000)).toEqual({ phase: "tests", suite: "a" });
    expect(at.attribute(25_000)).toEqual({ phase: "tests", suite: BETWEEN_FILES });
    expect(at.attribute(37_000)).toEqual({ phase: "tests", suite: AMBIGUOUS });
    // Inside c proper, only in b's tolerance band.
    expect(at.attribute(40_500)).toEqual({ phase: "tests", suite: "c" });
  });

  it("is phase-unknown without windows", () => {
    expect(new Attributor([]).attribute(1)).toEqual({ phase: "unknown" });
  });
});

describe("readWindows", () => {
  it("reads records in start order and skips a torn last line", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "windows-"));
    const file = path.join(dir, "windows.jsonl");
    fs.writeFileSync(
      file,
      '{"file":"b","start_ms":30,"end_ms":40,"exit":1}\n{"file":"a","start_ms":10,"end_ms":20,"exit":0}\n{"file":"c","start_',
    );
    expect(readWindows(file).map((w) => w.file)).toEqual(["a", "b"]);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
