import { describe, expect, it } from "vitest";
import { failureOf, listedTitles } from "./collect.js";

const ROOT = "/repo";
const at = (name: string, line?: number) => ({ name, file: `${ROOT}/clpr/test/a.test.ts`, ...(line ? { location: { line, column: 3 } } : {}) });

describe("listedTitles", () => {
  it("reads each test's IDs past the binding label, with the file and line it is registered at", () => {
    expect(listedTitles([at("[clpr/a] {host=? assets=?} > HV3 — zero > one", 41)], ROOT)).toEqual([
      { file: "clpr/test/a.test.ts", line: 41, ids: ["HV3"], kind: "e2e" },
    ]);
  });

  it("reads the IDs from the first part that starts with them, past nested suites", () => {
    const [nested, joined, none] = listedTitles(
      [at("[clpr/a] {source=?} > The RELAY — coverage > R3+R4 — smallest unit"), at("TH1+TF1 — x"), at("[clpr/a] {source=?} > plain title")],
      ROOT,
    );
    expect([nested.ids, joined.ids, none.ids]).toEqual([["R3", "R4"], ["TH1", "TF1"], []]);
    expect(nested.line).toBe(0);
  });

  it("refuses output that isn't a list", () => {
    expect(() => listedTitles({ name: "x" }, ROOT)).toThrow(/not a list of tests/);
  });
});

describe("failureOf", () => {
  it("is vitest's first error, with where in the test file it was raised", () => {
    const output = [
      "\x1b[31mError: [catalog] HV9 is not a case of clpr/a\x1b[39m",
      " ❯ shared/lib/catalog/runtime.ts:176:21",
      "    174|     const cases = …",
      " ❯ clpr/test/a.test.ts:62:5",
      " Test Files  1 failed (1)",
    ].join("\n");
    expect(failureOf(output)).toBe("Error: [catalog] HV9 is not a case of clpr/a (clpr/test/a.test.ts:62:5)");
  });

  it("is the output's last lines when vitest reported no error", () => {
    expect(failureOf("one\n\ntwo\n")).toBe("one\ntwo");
  });
});
