/**
 * summarize-shard-networks.ts, run as the aggregate job runs it: against each shard's logs artifact, downloaded
 * under one directory, with the plan's shard ids. No cluster or GitHub connection.
 */

import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const REPO_ROOT = path.resolve(__dirname, "../../..");
const SCRIPT = path.join(REPO_ROOT, ".github/scripts/summarize-shard-networks.ts");
const TSX = path.join(REPO_ROOT, "node_modules/.bin/tsx");
const RUN_ID = "4242";

/** A test as bindCases registers it, in vitest's JSON report. */
const bound = (area: string, roles: string, id: string, status: string) => ({
  ancestorTitles: [`[${area}] {${roles}}`],
  title: `${id} — a case`,
  fullName: `[${area}] {${roles}} ${id} — a case`,
  status,
});
const report = (assertionResults: Array<{ status: string; title?: string; fullName?: string }>) => {
  const failed = assertionResults.filter((a) => a.status === "failed").length;
  const passed = assertionResults.filter((a) => a.status === "passed").length;
  return {
    numTotalTests: assertionResults.length,
    numPassedTests: passed,
    numFailedTests: failed,
    numPendingTests: assertionResults.length - passed - failed,
    testResults: [{ name: "clpr/test/a.test.ts", status: failed ? "failed" : "passed", assertionResults }],
  };
};
/** What the test process records: `reached` is a network id, or `<via>:<what>` for what matched no network. */
const touch = (area: string, roles: Record<string, string>, id: string, reached: string) => ({
  area,
  roles,
  title: `${id} — a case`,
  ...(/^(request|yahcli|kubectl):/.test(reached)
    ? { via: reached.slice(0, reached.indexOf(":")), outside: reached.slice(reached.indexOf(":") + 1) }
    : { network: reached }),
});

describe("summarize-shard-networks.ts", () => {
  let logsDir = "";
  afterEach(() => fs.rmSync(logsDir, { recursive: true, force: true }));

  /** A shard's logs artifact, as download-artifact extracts it: `e2e-logs-[<shard>-]<run id>/`. */
  function shardArtifact(shard: string, setupStatus?: number): string {
    const dir = path.join(logsDir, `e2e-logs-${shard === "primary" ? "" : `${shard}-`}${RUN_ID}`);
    fs.mkdirSync(dir, { recursive: true });
    if (setupStatus !== undefined) fs.writeFileSync(path.join(dir, "setup.status"), String(setupStatus));
    return dir;
  }
  function writeSuite(artifact: string, name: string, exit: number, body: object): void {
    fs.mkdirSync(path.join(artifact, "tests"), { recursive: true });
    fs.writeFileSync(path.join(artifact, "tests", `${name}.exit`), String(exit));
    fs.writeFileSync(path.join(artifact, "tests", `${name}.json`), JSON.stringify(body));
  }
  function writeTouches(artifact: string, touches: object[]): void {
    fs.mkdirSync(path.join(artifact, "tests"), { recursive: true });
    fs.writeFileSync(path.join(artifact, "tests", "network-touches.jsonl"), touches.map((t) => `${JSON.stringify(t)}\n`).join(""));
  }
  function run(shards: string[], env: Record<string, string> = {}): { status: number | null; stderr: string; summary: string } {
    const summaryFile = path.join(logsDir, "summary.md");
    const result = spawnSync(TSX, [SCRIPT], {
      cwd: REPO_ROOT,
      encoding: "utf8",
      env: { ...process.env, SHARDS: JSON.stringify(shards), RUN_ID, LOGS_DIR: logsDir, GITHUB_STEP_SUMMARY: summaryFile, ...env },
    });
    return { status: result.status, stderr: result.stderr, summary: fs.existsSync(summaryFile) ? fs.readFileSync(summaryFile, "utf8") : "" };
  }
  const freshLogsDir = () => {
    logsDir = fs.mkdtempSync(path.join(os.tmpdir(), "shard-networks-"));
  };

  it("puts every shard's suites in one set of tables, a suite failed on a network where it failed in any shard", () => {
    freshLogsDir();
    const primary = shardArtifact("primary", 0);
    writeSuite(primary, "pingpong", 0, report([bound("clpr/pingpong", "source=besu1 destination=hiero1", "PP1", "passed")]));
    writeSuite(primary, "signer-rotation", 0, report([bound("clpr/signer-rotation", "source=besu3 destination=besu1", "SR1", "passed")]));
    writeTouches(primary, [
      touch("clpr/pingpong", { source: "besu1", destination: "hiero1" }, "PP1", "besu1"),
      touch("clpr/pingpong", { source: "besu1", destination: "hiero1" }, "PP1", "hiero1"),
      touch("clpr/signer-rotation", { source: "besu3", destination: "besu1" }, "SR1", "besu1"),
      touch("clpr/signer-rotation", { source: "besu3", destination: "besu1" }, "SR1", "besu3"),
    ]);
    const besu2 = shardArtifact("besu2", 1);
    writeSuite(besu2, "pingpong", 1, report([bound("clpr/pingpong", "source=besu2 destination=hiero1", "PP1", "failed")]));
    writeTouches(besu2, [
      touch("clpr/pingpong", { source: "besu2", destination: "hiero1" }, "PP1", "besu2"),
      touch("clpr/pingpong", { source: "besu2", destination: "hiero1" }, "PP1", "hiero1"),
    ]);

    const { status, stderr, summary } = run(["primary", "besu2"]);

    expect(stderr).toBe("");
    expect(status).toBe(0);
    expect(summary).toContain("### All shards together");
    expect(summary).toContain("#### Networks exercised");
    expect(summary).toContain("| besu1 | pingpong, signer-rotation | — |");
    expect(summary).toContain("| hiero1 | — | pingpong |");
    expect(summary).toContain("| besu2 | — | pingpong |");
    expect(summary).toContain("| besu1 + hiero1 | pingpong | — |");
    expect(summary).toContain("| besu2 + hiero1 | — | pingpong |");
    expect(summary).toContain("#### Suite routes");
    expect(summary).toContain("| Suite | Shard | Route | Reached | Tests | Result | Status |");
    expect(summary).toContain("| pingpong | `primary` | besu1 → hiero1 | besu1, hiero1 | PP1 | 1 passed | ✅ |");
    expect(summary).toContain("| pingpong | `besu2` | besu2 → hiero1 | besu2, hiero1 | ❌ PP1 | 1 failed | ❌ |");
    expect(summary).toContain("| signer-rotation | `primary` | besu3 → besu1 | besu1, besu3 | SR1 | 1 passed | ✅ |");
  });

  it("names each shard the tables leave out, and why", () => {
    freshLogsDir();
    const primary = shardArtifact("primary", 0);
    writeSuite(primary, "pingpong", 0, report([bound("clpr/pingpong", "source=besu1 destination=besu2", "PP1", "passed")]));
    writeTouches(primary, [touch("clpr/pingpong", { source: "besu1", destination: "besu2" }, "PP1", "besu1")]);
    shardArtifact("besu2", 1);
    shardArtifact("qbftrot");
    shardArtifact("idle", 0);

    const { status, summary } = run(["primary", "besu2", "qbftrot", "idle", "gone"]);

    expect(status).toBe(0);
    expect(summary).toContain(
      "Not in these tables: `besu2` (its setup failed, exit 1), `qbftrot` (it stopped before its setup ran), `idle` (its setup passed, and it ran no suite), `gone` (no logs artifact).",
    );
  });

  it("warns of what matched no network, by shard", () => {
    freshLogsDir();
    const primary = shardArtifact("primary", 0);
    writeSuite(primary, "pingpong", 0, report([bound("clpr/pingpong", "source=besu1 destination=besu2", "PP1", "passed")]));
    writeTouches(primary, [
      touch("clpr/pingpong", { source: "besu1", destination: "besu2" }, "PP1", "besu1"),
      touch("clpr/pingpong", { source: "besu1", destination: "besu2" }, "PP1", "request:localhost:9999"),
    ]);
    shardArtifact("besu2", 0);

    const { summary } = run(["primary", "besu2"]);

    expect(summary).toContain("##### ⚠️ Reached something no network claims");
    expect(summary).toContain("| Suite | Shard | Route | Test | Reached |");
    expect(summary).toContain("| pingpong | `primary` | besu1 → besu2 | PP1 | `localhost:9999` |");
  });

  it("adds a row per shard for a suite bound to no network", () => {
    freshLogsDir();
    writeSuite(shardArtifact("primary", 0), "unit", 0, report([{ title: "adds", fullName: "adds", status: "passed" }]));
    writeSuite(shardArtifact("besu2", 0), "unit", 0, report([{ title: "adds", fullName: "adds", status: "passed" }]));

    const { summary } = run(["primary", "besu2"]);

    expect(summary).toContain("| unit | `primary` | — | not bound to networks | — | 1 passed | ✅ |");
    expect(summary).toContain("| unit | `besu2` | — | not bound to networks | — | 1 passed | ✅ |");
    expect(summary).not.toContain("#### Networks exercised");
  });

  it("says so when no shard ran a suite", () => {
    freshLogsDir();
    shardArtifact("primary", 1);
    shardArtifact("besu2");

    const { status, summary } = run(["primary", "besu2"]);

    expect(status).toBe(0);
    expect(summary).toContain("No shard ran a suite: `primary` (its setup failed, exit 1), `besu2` (it stopped before its setup ran).");
    expect(summary).not.toContain("####");
  });

  it("writes nothing for a single shard, whose own summary has the tables", () => {
    freshLogsDir();
    const primary = shardArtifact("primary", 0);
    writeSuite(primary, "pingpong", 0, report([bound("clpr/pingpong", "source=besu1 destination=besu2", "PP1", "passed")]));

    const { status, summary } = run(["primary"]);

    expect(status).toBe(0);
    expect(summary).toBe("");
  });

  it("fails when one shard recorded what its tests reached and another didn't", () => {
    freshLogsDir();
    const primary = shardArtifact("primary", 0);
    writeSuite(primary, "pingpong", 0, report([bound("clpr/pingpong", "source=besu1 destination=besu2", "PP1", "passed")]));
    writeTouches(primary, [touch("clpr/pingpong", { source: "besu1", destination: "besu2" }, "PP1", "besu1")]);
    const besu2 = shardArtifact("besu2", 0);
    writeSuite(besu2, "pingpong", 0, report([bound("clpr/pingpong", "source=besu2 destination=hiero1", "PP1", "passed")]));

    const { status, stderr, summary } = run(["primary", "besu2"]);

    expect(status).not.toBe(0);
    expect(stderr).toContain("the shards disagree on what their record holds: primary recorded what their tests reached, besu2 didn't");
    expect(summary).toBe("");
  });

  it("fails without the shard ids", () => {
    freshLogsDir();
    const { status, stderr } = run([], { SHARDS: "" });

    expect(status).not.toBe(0);
    expect(stderr).toContain("SHARDS");
  });
});
