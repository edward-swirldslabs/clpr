import { describe, expect, it } from "vitest";

import { formatSchedule, scheduleSuites, suitePlacementProblems } from "./schedule.js";
import type { SuiteCatalog } from "./types.js";

const CATALOG: Pick<SuiteCatalog, "suiteFiles" | "testPhases" | "suitePlacement"> = {
  suiteFiles: {
    unit: "p/vitest.unit.config.ts",
    outage: "p/test/outage.test.ts",
    alpha: "p/test/alpha.test.ts",
    first: "p/test/first.test.ts",
    second: "p/test/second.test.ts",
    restart: "p/test/restart.test.ts",
  },
  testPhases: [
    { id: "unit", reason: "timing specs" },
    { id: "main", reason: "the bulk" },
    { id: "late", reason: "changes what main relies on" },
  ],
  suitePlacement: {
    unit: { phase: "unit", sender: "none" },
    outage: { phase: "late", track: "exclusive", sender: "deployer", reason: "scales the relay to 0" },
    alpha: { phase: "main" },
    first: { phase: "main", track: "pair", sender: "deployer", reason: "owner-gated calls on a shared connection" },
    second: { phase: "main", track: "pair", sender: "deployer", reason: "reads what first left" },
    restart: { phase: "late", track: "exclusive", sender: "deployer", reason: "restarts a network" },
  },
};
const FILES = CATALOG.suiteFiles;

describe("scheduleSuites", () => {
  it("groups files into tracks and tracks into phases: phases in declared order, files in planner order", () => {
    const files = [FILES.restart, FILES.first, FILES.unit, FILES.alpha, FILES.outage, FILES.second];

    expect(scheduleSuites(files, CATALOG)).toEqual({
      phases: [
        { id: "unit", tracks: [{ id: "unit", sender: "none", files: ["p/vitest.unit.config.ts"] }] },
        {
          id: "main",
          tracks: [
            { id: "pair", sender: "deployer", files: ["p/test/first.test.ts", "p/test/second.test.ts"] },
            { id: "alpha", sender: "own", files: ["p/test/alpha.test.ts"] },
          ],
        },
        {
          id: "late",
          tracks: [{ id: "exclusive", sender: "deployer", files: ["p/test/restart.test.ts", "p/test/outage.test.ts"] }],
        },
      ],
    });
  });

  it("schedules only the files it is given, and leaves out the phases they don't use", () => {
    expect(scheduleSuites([FILES.alpha], CATALOG)).toEqual({
      phases: [{ id: "main", tracks: [{ id: "alpha", sender: "own", files: ["p/test/alpha.test.ts"] }] }],
    });
  });

  it("refuses a file no suite maps to", () => {
    expect(() => scheduleSuites(["p/test/stray.test.ts"], CATALOG)).toThrow(/file "p\/test\/stray\.test\.ts": not in SUITE_FILES/);
  });

  it("refuses to schedule against a catalog that breaks a rule", () => {
    const { alpha: _undeclared, ...withoutAlpha } = CATALOG.suitePlacement;
    expect(() => scheduleSuites([FILES.unit], { ...CATALOG, suitePlacement: withoutAlpha })).toThrow(
      /suite "alpha": no placement declared/,
    );
  });
});

describe("suitePlacementProblems", () => {
  it("accepts a catalog where every suite has a valid placement", () => {
    expect(suitePlacementProblems(CATALOG)).toEqual([]);
  });

  it("lists every rule broken, one line each", () => {
    const { restart: _undeclared, ...placement } = CATALOG.suitePlacement;
    const broken: Pick<SuiteCatalog, "suiteFiles" | "testPhases" | "suitePlacement"> = {
      suiteFiles: CATALOG.suiteFiles,
      testPhases: [...CATALOG.testPhases, { id: "main", reason: "again" }, { id: "spare", reason: " " }],
      suitePlacement: {
        ...placement,
        alpha: { phase: "main", track: "solo" },
        second: { phase: "late", track: "pair", sender: "own", reason: "reads what first left" },
        ghost: { phase: "nowhere" },
      },
    };

    expect(suitePlacementProblems(broken)).toEqual([
      'phase "main": declared twice',
      'phase "spare": no reason',
      'suite "restart": no placement declared',
      'suite "alpha": track "solo" without a reason',
      'track "pair": suite "first" sends as "deployer", suite "second" as "own"',
      'track "pair": suite "first" is in phase "main", suite "second" in "late"',
      'suite "ghost": declares a placement but is not in SUITE_FILES',
      'suite "ghost": unknown phase "nowhere"',
    ]);
  });

  it("requires a reason for the shared deployer key", () => {
    expect(
      suitePlacementProblems({
        suiteFiles: { a: "a.test.ts" },
        testPhases: [{ id: "main", reason: "the bulk" }],
        suitePlacement: { a: { phase: "main", sender: "deployer" } },
      }),
    ).toEqual(['suite "a": sender "deployer" without a reason']);
  });
});

describe("formatSchedule", () => {
  it("prints each phase, then its tracks, in run order", () => {
    const text = formatSchedule({
      phases: [
        { id: "unit", tracks: [{ id: "unit", sender: "none", files: ["u.config.ts"] }] },
        {
          id: "main",
          tracks: [
            { id: "pair", sender: "deployer", files: ["x.test.ts", "y.test.ts"] },
            { id: "z", sender: "own", files: ["z.test.ts"] },
          ],
        },
      ],
    });

    expect(text).toBe(
      "phase unit\n" +
        "track unit none u.config.ts\n" +
        "phase main\n" +
        "track pair deployer x.test.ts y.test.ts\n" +
        "track z own z.test.ts\n",
    );
  });

  it("prints nothing for an empty schedule", () => {
    expect(formatSchedule({ phases: [] })).toBe("");
  });
});
