/**
 * Integration tests for generate-report.ts — specifically the two additions
 * from the report design:
 *
 *   1. Bug fix: triggered_by === "push" (not "pushed") routes to pushed/
 *   2. Sidecar: a .meta.json is written alongside every .md report
 *
 * Each test runs the script as a subprocess against a minimal fixture
 * E2E_RUN_DIR so we exercise the real I/O path, not a mocked version.
 * No live cluster or GitHub connection is required.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { summarizePlan, type Plan } from "#shared/catalog/planner.js";

// Repo root three levels up from shared/scripts/stable-automation/
const REPO_ROOT = path.resolve(__dirname, "../../..");
const SCRIPT = path.join(REPO_ROOT, ".github/scripts/generate-report.ts");

// A red report's sibling-drift section shells out to `gh`. With an
// authenticated gh on the host that means real API calls and artifact
// downloads, enough to blow the test timeout, so a failing stub stands in.
const GH_STUB_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "gr-test-gh-"));
fs.writeFileSync(path.join(GH_STUB_DIR, "gh"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
afterAll(() => fs.rmSync(GH_STUB_DIR, { recursive: true, force: true }));

const SHA = (n: string) => n.repeat(40).slice(0, 40); // reproducible fake 40-char SHA

function makeRunMeta(overrides: Partial<{
  triggered_by: string;
  source_repo: string;
  source_sha: string;
  shard: string;
  refs: Record<string, { ref: string; resolved_sha: string }>;
  run_started_at: string;
}>): object {
  return {
    triggered_by: overrides.triggered_by ?? "push",
    trigger_actor: "github-actions[bot]",
    run_id: "99000000001",
    run_url: "https://github.com/my-org/clpr-e2e/actions/runs/99000000001",
    run_started_at: overrides.run_started_at ?? "2026-07-10T06:00:00Z",
    duration_seconds: 300,
    ...(overrides.source_repo ? { source_repo: overrides.source_repo } : {}),
    ...(overrides.source_sha  ? { source_sha:  overrides.source_sha  } : {}),
    ...(overrides.shard       ? { shard:       overrides.shard       } : {}),
    refs: overrides.refs ?? {
      "clpr-evm-endpoint":    { ref: "main", resolved_sha: SHA("b") },
      "hiero-consensus-node": { ref: "main", resolved_sha: SHA("c") },
      "clpr-smart-contracts": { ref: "main", resolved_sha: SHA("d") },
      "clpr-e2e":             { ref: "main", resolved_sha: SHA("e") },
    },
    runner: { os: "linux", arch: "x64", cpus: 4, mem_gb: 16 },
  };
}

type Fixture = { runDir: string; projectDir: string };

function buildFixture(meta: object, setupExit = 0): Fixture {
  const runDir     = fs.mkdtempSync(path.join(os.tmpdir(), "gr-test-run-"));
  const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), "gr-test-proj-"));
  fs.writeFileSync(path.join(runDir, "run-meta.json"), JSON.stringify(meta, null, 2));
  fs.writeFileSync(path.join(runDir, "setup.status"), String(setupExit));
  fs.mkdirSync(path.join(runDir, "tests"), { recursive: true });
  return { runDir, projectDir };
}

function runScript(fixture: Fixture): { stdout: string; stderr: string; status: number | null } {
  const result = spawnSync("npx", ["tsx", SCRIPT], {
    env: {
      ...process.env,
      PATH: `${GH_STUB_DIR}${path.delimiter}${process.env.PATH ?? ""}`,
      PROJECT_DIR: fixture.projectDir,
      E2E_RUN_DIR: fixture.runDir,
      E2E_REPORT_TITLE: "Test Run",
    },
    cwd: REPO_ROOT,
    encoding: "utf8",
  });
  return { stdout: result.stdout ?? "", stderr: result.stderr ?? "", status: result.status };
}

function readSidecar(fixture: Fixture, category: string): Record<string, unknown> {
  const dir = path.join(fixture.projectDir, "clpr/reports", category);
  const files = fs.readdirSync(dir).filter((f) => f.endsWith(".meta.json"));
  expect(files).toHaveLength(1);
  return JSON.parse(fs.readFileSync(path.join(dir, files[0]), "utf8")) as Record<string, unknown>;
}

function readMarkdown(fixture: Fixture, category: string): string {
  const dir = path.join(fixture.projectDir, "clpr/reports", category);
  const files = fs.readdirSync(dir).filter((f) => f.endsWith(".md"));
  expect(files).toHaveLength(1);
  return fs.readFileSync(path.join(dir, files[0]), "utf8");
}

function cleanup(fixture: Fixture) {
  fs.rmSync(fixture.runDir,     { recursive: true, force: true });
  fs.rmSync(fixture.projectDir, { recursive: true, force: true });
}

// ─────────────────────────────────────────────────────────────────────────────

describe("generate-report.ts — reportCategory routing", () => {
  let fixture: Fixture;
  afterEach(() => cleanup(fixture));

  it('routes triggered_by="push" to pushed/ (bug fix: was checking "pushed")', () => {
    fixture = buildFixture(makeRunMeta({ triggered_by: "push" }));
    const { status } = runScript(fixture);
    expect(status).toBe(0);
    // sidecar must exist in pushed/
    const sidecar = readSidecar(fixture, "pushed");
    expect(sidecar.category).toBe("pushed");
    expect(sidecar.event).toBe("push");
    // must NOT exist in manual/ (was the bug — push events went to manual/)
    const manualDir = path.join(fixture.projectDir, "clpr/reports/manual");
    expect(fs.existsSync(manualDir)).toBe(false);
  });

  it('routes triggered_by="schedule" to scheduled/', () => {
    fixture = buildFixture(makeRunMeta({ triggered_by: "schedule" }));
    const { status } = runScript(fixture);
    expect(status).toBe(0);
    const sidecar = readSidecar(fixture, "scheduled");
    expect(sidecar.category).toBe("scheduled");
    expect(sidecar.event).toBe("schedule");
  });

  it('routes workflow_dispatch with source_repo+source_sha to triggered/', () => {
    fixture = buildFixture(makeRunMeta({
      triggered_by: "workflow_dispatch",
      source_repo: "hiero-ledger/hiero-consensus-node",
      source_sha:  SHA("f"),
    }));
    const { status } = runScript(fixture);
    expect(status).toBe(0);
    const sidecar = readSidecar(fixture, "triggered");
    expect(sidecar.category).toBe("triggered");
  });

  it('routes workflow_dispatch without source to manual/', () => {
    fixture = buildFixture(makeRunMeta({ triggered_by: "workflow_dispatch" }));
    const { status } = runScript(fixture);
    expect(status).toBe(0);
    const sidecar = readSidecar(fixture, "manual");
    expect(sidecar.category).toBe("manual");
    expect(sidecar.event).toBe("workflow_dispatch");
  });

  it('old bug regression: "pushed" (misspelling) is NOT treated as a push event — falls to manual', () => {
    // The pre-fix code checked `meta.triggered_by === "pushed"`.
    // The fix changes this to `=== "push"`. Verify that the literal string
    // "pushed" (which never appears in real events) falls through to manual.
    fixture = buildFixture(makeRunMeta({ triggered_by: "pushed" }));
    const { status } = runScript(fixture);
    expect(status).toBe(0);
    const sidecar = readSidecar(fixture, "manual");
    expect(sidecar.category).toBe("manual");
  });
});

// ─────────────────────────────────────────────────────────────────────────────

describe("generate-report.ts — .meta.json sidecar shape", () => {
  let fixture: Fixture;
  afterEach(() => cleanup(fixture));

  it("emits a .meta.json alongside the .md with the correct fields", () => {
    fixture = buildFixture(makeRunMeta({ triggered_by: "schedule" }));
    runScript(fixture);
    const sidecar = readSidecar(fixture, "scheduled");
    expect(sidecar).toMatchObject({
      workflow: "clpr",
      status:   "pass",
      event:    "schedule",
      category: "scheduled",
      run_id:   "99000000001",
      run_url:  "https://github.com/my-org/clpr-e2e/actions/runs/99000000001",
    });
    expect(typeof sidecar.refs).toBe("object");
  });

  it("sidecar.refs uses resolved_sha (full SHA), not branch-name ref", () => {
    fixture = buildFixture(makeRunMeta({
      triggered_by: "schedule",
      refs: {
        "clpr-evm-endpoint": { ref: "main", resolved_sha: SHA("b") },
        "clpr-e2e":          { ref: "main", resolved_sha: SHA("e") },
      },
    }));
    runScript(fixture);
    const sidecar = readSidecar(fixture, "scheduled");
    const refs = sidecar.refs as Record<string, string>;
    expect(refs["clpr-evm-endpoint"]).toBe(SHA("b"));
    expect(refs["clpr-evm-endpoint"]).not.toBe("main");
  });

  it('sets workflow="clpr" when only CLPR repos are in refs', () => {
    fixture = buildFixture(makeRunMeta({ triggered_by: "push" }));
    runScript(fixture);
    const sidecar = readSidecar(fixture, "pushed");
    expect(sidecar.workflow).toBe("clpr");
  });

  it('sets status="fail" when setup.status is non-zero', () => {
    fixture = buildFixture(makeRunMeta({ triggered_by: "schedule" }), /* setupExit= */ 1);
    runScript(fixture);
    const sidecar = readSidecar(fixture, "scheduled");
    expect(sidecar.status).toBe("fail");
  });

  it('sets status="fail" when a test suite exits non-zero (setup passes, test fails)', () => {
    // This exercises the second path through pickSummaryStatus: setup passes but
    // a gating suite's .exit file is non-zero → summary.icon = "❌" → status = "fail".
    // Previously only the setup-failure path was covered; a bug that made test-suite
    // failures produce status="pass" in the sidecar would have gone undetected.
    fixture = buildFixture(makeRunMeta({ triggered_by: "schedule" }), /* setupExit= */ 0);
    // Write a non-zero exit for the clpr:happy suite (colon → dash in filename)
    fs.writeFileSync(path.join(fixture.runDir, "tests", "clpr-happy.exit"), "1");
    runScript(fixture);
    const sidecar = readSidecar(fixture, "scheduled");
    expect(sidecar.status).toBe("fail");
  });

  it('sets status="pass" when setup passes but steps emit warnings (⚠️ is not a failure)', () => {
    // pickSummaryStatus returns icon="⚠️" when steps have warning_count > 0 with
    // no setup or test failures. The sidecar must still be "pass" because only "❌"
    // maps to "fail". A regression that treated ⚠️ as "fail" would block stable
    // promotion for runs that are actually green.
    fixture = buildFixture(makeRunMeta({ triggered_by: "schedule" }), /* setupExit= */ 0);
    const warningStep = {
      id: "1", name: "Deploy cluster", status: "passed",
      line_start: 1, line_end: 10,
      head_excerpt: [], tail_excerpt: [],
      warning_count: 1, warning_excerpts: ["flaky signal: pod restart detected"],
    };
    fs.writeFileSync(
      path.join(fixture.runDir, "steps.jsonl"),
      JSON.stringify(warningStep) + "\n",
    );
    runScript(fixture);
    const sidecar = readSidecar(fixture, "scheduled");
    expect(sidecar.status).toBe("pass");
  });

  it('sets status="pass" for a clean green run', () => {
    fixture = buildFixture(makeRunMeta({ triggered_by: "schedule" }), /* setupExit= */ 0);
    runScript(fixture);
    const sidecar = readSidecar(fixture, "scheduled");
    expect(sidecar.status).toBe("pass");
  });
});

// ─────────────────────────────────────────────────────────────────────────────

describe("generate-report.ts — sidecar refs completeness", () => {
  let fixture: Fixture;
  afterEach(() => cleanup(fixture));

  it("sidecar.refs contains every repo key from run-meta.json using resolved_sha", () => {
    // stable-sync.sh keys on refs["clpr-e2e"] to match runs.
    // If any key were dropped or its value used v.ref instead of v.resolved_sha,
    // the SHA-matching logic would silently fail. Verify all 4 CLPR refs are present.
    const customRefs = {
      "clpr-evm-endpoint":    { ref: "main", resolved_sha: SHA("b") },
      "hiero-consensus-node": { ref: "main", resolved_sha: SHA("c") },
      "clpr-smart-contracts": { ref: "main", resolved_sha: SHA("d") },
      "clpr-e2e":             { ref: "main", resolved_sha: SHA("e") },
    };
    fixture = buildFixture(makeRunMeta({ triggered_by: "schedule", refs: customRefs }));
    runScript(fixture);
    const sidecar = readSidecar(fixture, "scheduled");
    const refs = sidecar.refs as Record<string, string>;
    expect(refs["clpr-evm-endpoint"]).toBe(SHA("b"));
    expect(refs["hiero-consensus-node"]).toBe(SHA("c"));
    expect(refs["clpr-smart-contracts"]).toBe(SHA("d"));
    expect(refs["clpr-e2e"]).toBe(SHA("e"));
    expect(Object.keys(refs)).toHaveLength(4);
  });
});

// ─────────────────────────────────────────────────────────────────────────────

describe("generate-report.ts — filename consistency", () => {
  let fixture: Fixture;
  afterEach(() => cleanup(fixture));

  it(".md and .meta.json share the same base filename (YYYY-MM-DD-<run_id>)", () => {
    fixture = buildFixture(makeRunMeta({ triggered_by: "push", run_started_at: "2026-07-10T06:00:00Z" } as Parameters<typeof makeRunMeta>[0]));
    runScript(fixture);
    const dir = path.join(fixture.projectDir, "clpr/reports/pushed");
    const files = fs.readdirSync(dir).sort();
    expect(files).toHaveLength(2);
    expect(files[0]).toMatch(/^2026-07-10-99000000001\.md$/);
    expect(files[1]).toMatch(/^2026-07-10-99000000001\.meta\.json$/);
  });

  it("sidecar lands under the same category folder as the .md", () => {
    fixture = buildFixture(makeRunMeta({ triggered_by: "schedule" }));
    const { stdout } = runScript(fixture);
    // stdout is the path to the .md file
    const mdPath = stdout.trim();
    const sidecarPath = mdPath.replace(/\.md$/, ".meta.json");
    expect(fs.existsSync(sidecarPath)).toBe(true);
  });
});

// ─────────────────────────────────────────────────────────────────────────────

describe("generate-report.ts — test suite outcomes", () => {
  let fixture: Fixture;
  afterEach(() => cleanup(fixture));

  /** Record a suite as the test runners do: tests/<suite>.exit, plus the vitest JSON report if any. */
  function writeSuite(name: string, exit: number, report?: object) {
    fs.writeFileSync(path.join(fixture.runDir, "tests", `${name}.exit`), String(exit));
    if (report) fs.writeFileSync(path.join(fixture.runDir, "tests", `${name}.json`), JSON.stringify(report));
  }

  const passedReport = { numTotalTests: 2, numPassedTests: 2, numFailedTests: 0, numPendingTests: 0, testResults: [] };

  it("reports a suite that failed before writing a test report (a global setup) as failed", () => {
    fixture = buildFixture(makeRunMeta({ triggered_by: "schedule" }));
    writeSuite("relay", 0, passedReport);
    writeSuite("app-governance", 1);
    runScript(fixture);

    const md = readMarkdown(fixture, "scheduled");
    expect(md).toContain("❌ 1 test suite(s) failed");
    expect(md).toContain("| app-governance | ❌ failed | — | — | — | — |");
    expect(md).toContain("Exited 1 without a test report");
    expect(readSidecar(fixture, "scheduled").status).toBe("fail");
  });

  it("shows a suite whose every case was skipped as skipped, without failing the run", () => {
    fixture = buildFixture(makeRunMeta({ triggered_by: "schedule" }));
    writeSuite("relay", 0, passedReport);
    writeSuite("node-restart", 0, { numTotalTests: 2, numPassedTests: 0, numFailedTests: 0, numPendingTests: 2, testResults: [] });
    runScript(fixture);

    const md = readMarkdown(fixture, "scheduled");
    expect(md).toContain("| node-restart | ⊘ skipped | 2 | 0 | 0 | 2 |");
    expect(md).toContain("| relay | ✅ passed | 2 | 2 | 0 | 0 |");
    expect(md).toContain("✅ all green");
    expect(readSidecar(fixture, "scheduled").status).toBe("pass");
  });

  it("lists a suite the runner skipped on purpose as skipped, with its reason, without failing the run", () => {
    fixture = buildFixture(makeRunMeta({ triggered_by: "schedule" }));
    writeSuite("relay", 0, passedReport);
    fs.writeFileSync(path.join(fixture.runDir, "tests", "app-governance.skipped"), "fails until the upstream fix");
    runScript(fixture);

    const md = readMarkdown(fixture, "scheduled");
    expect(md).toContain("| app-governance | ⊘ skipped | — | — | — | — |");
    expect(md).toContain("`app-governance` was not run: fails until the upstream fix");
    expect(md).toContain("✅ all green");
    expect(readSidecar(fixture, "scheduled").status).toBe("pass");
  });

  it("fails the run when stage 6 exited non-zero outside its suites", () => {
    fixture = buildFixture(makeRunMeta({ triggered_by: "schedule" }));
    writeSuite("relay", 0, passedReport);
    fs.writeFileSync(path.join(fixture.runDir, "tests.status"), "1");
    runScript(fixture);

    expect(readMarkdown(fixture, "scheduled")).toContain("❌ stage 6 failed (exit 1) outside its test suites");
    expect(readSidecar(fixture, "scheduled").status).toBe("fail");
  });

  it("shows a failure outside any test case (an afterAll hook) in the failure details", () => {
    fixture = buildFixture(makeRunMeta({ triggered_by: "schedule" }));
    writeSuite("multihop", 1, {
      numTotalTests: 1, numPassedTests: 1, numFailedTests: 0, numPendingTests: 0,
      testResults: [{
        name: "clpr/test/multihop.test.ts",
        status: "failed",
        message: "Error: [yahcli restore-config] exited 1",
        assertionResults: [{ title: "MH1", status: "passed" }],
      }],
    });
    runScript(fixture);

    const md = readMarkdown(fixture, "scheduled");
    expect(md).toContain("| multihop | ❌ failed | 1 | 1 | 0 | 0 |");
    expect(md).toContain("outside any test case");
    expect(md).toContain("restore-config");
  });
});

// ─────────────────────────────────────────────────────────────────────────────

describe("generate-report.ts — suite routes", () => {
  let fixture: Fixture;
  afterEach(() => cleanup(fixture));

  /** A test as bindCases registers it, in vitest's JSON report. */
  const bound = (area: string, roles: string, id: string, status: string) => ({
    ancestorTitles: [`[${area}] {${roles}}`],
    title: `${id} — a case`,
    fullName: `[${area}] {${roles}} ${id} — a case`,
    status,
    ...(status === "failed" ? { failureMessages: ["boom"] } : {}),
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
  const writeSuite = (name: string, exit: number, body: object) => {
    fs.writeFileSync(path.join(fixture.runDir, "tests", `${name}.exit`), String(exit));
    fs.writeFileSync(path.join(fixture.runDir, "tests", `${name}.json`), JSON.stringify(body));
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
  const writeTouches = (touches: object[]) =>
    fs.writeFileSync(path.join(fixture.runDir, "tests", "network-touches.jsonl"), touches.map((t) => `${JSON.stringify(t)}\n`).join(""));

  const LEDGER_PEER = { ledger: "besu1", peer: "hiero1" };

  it("keeps what each test reached apart, even where tests share a route", () => {
    fixture = buildFixture(makeRunMeta({ triggered_by: "schedule" }));
    writeSuite("read-apis", 0, report([
      bound("clpr/read-apis", "ledger=besu1 peer=hiero1", "RA3", "passed"),
      bound("clpr/read-apis", "ledger=besu1 peer=hiero1", "RA4", "passed"),
      bound("clpr/read-apis", "ledger=besu1 peer=hiero1", "RA8", "passed"),
    ]));
    writeTouches([
      touch("clpr/read-apis", LEDGER_PEER, "RA3", "besu1"),
      touch("clpr/read-apis", LEDGER_PEER, "RA4", "besu1"),
      touch("clpr/read-apis", LEDGER_PEER, "RA4", "hiero1"),
      touch("clpr/read-apis", LEDGER_PEER, "RA8", "besu1"),
    ]);
    runScript(fixture);

    const md = readMarkdown(fixture, "scheduled");
    expect(md).toContain("Reached: what each test reached while it ran");
    expect(md).toContain("**By network**: the suites with a test that reached the network.");
    expect(md).toContain("**By combination**: the suites with a test that reached exactly these networks.");
    expect(md).toContain("The Tests column marks each failed (❌) and skipped (⊘) test.");
    expect(md).toContain("| besu1 | read-apis | — |");
    expect(md).toContain("| Network | ✅ Passed suites | ❌ Failed suites |");
    expect(md).toContain("A suite is under ✅ where all of its tests that reached the networks passed, and under ❌ where one of them failed.");
    expect(md).toContain("| hiero1 | read-apis | — |");
    expect(md).toContain("| besu1 + hiero1 | read-apis | — |");
    expect(md).toContain("| read-apis | ledger=besu1, peer=hiero1 | besu1 | RA3, RA8 | 2 passed | ✅ |");
    expect(md).toContain("| read-apis | ledger=besu1, peer=hiero1 | besu1, hiero1 | RA4 | 1 passed | ✅ |");
  });

  it("puts a suite under failed where a test that reached the networks failed, and says what each failed test reached", () => {
    fixture = buildFixture(makeRunMeta({ triggered_by: "schedule" }));
    writeSuite("pingpong", 1, report([
      bound("clpr/pingpong", "source=besu1 destination=eth1", "PP1", "passed"),
      bound("clpr/pingpong", "source=hiero1 destination=eth1", "PP1", "failed"),
      bound("clpr/pingpong", "source=hiero1 destination=eth1", "PP2", "passed"),
    ]));
    writeSuite("signer-rotation", 0, report([bound("clpr/signer-rotation", "source=eth1 destination=besu1", "SR1", "passed")]));
    writeTouches([
      touch("clpr/pingpong", { source: "besu1", destination: "eth1" }, "PP1", "besu1"),
      touch("clpr/pingpong", { source: "besu1", destination: "eth1" }, "PP1", "eth1"),
      touch("clpr/pingpong", { source: "hiero1", destination: "eth1" }, "PP1", "hiero1"),
      touch("clpr/pingpong", { source: "hiero1", destination: "eth1" }, "PP2", "hiero1"),
      touch("clpr/pingpong", { source: "hiero1", destination: "eth1" }, "PP2", "eth1"),
      touch("clpr/signer-rotation", { source: "eth1", destination: "besu1" }, "SR1", "besu1"),
      touch("clpr/signer-rotation", { source: "eth1", destination: "besu1" }, "SR1", "eth1"),
    ]);
    runScript(fixture);

    const md = readMarkdown(fixture, "scheduled");
    // PP1 on hiero1 → eth1 failed having reached hiero1 only: eth1's failed column doesn't name pingpong.
    expect(md).toContain("| eth1 | pingpong, signer-rotation | — |");
    expect(md).toContain("| hiero1 | — | pingpong |");
    expect(md).toContain("| eth1 + hiero1 | pingpong | — |");
    expect(md).toContain("| besu1 + eth1 | pingpong, signer-rotation | — |");
    expect(md).toContain("| pingpong | hiero1 → eth1 | hiero1 | ❌ PP1 | 1 failed | ❌ |");
    expect(md).toContain("Failed on 1 of 2 routes: hiero1 → eth1 (1 of its 2 tests failed). Passed on: besu1 → eth1.");
    expect(md).toContain("- ❌ `[clpr/pingpong] {source=hiero1 destination=eth1} PP1 — a case` (reached: hiero1)");
  });

  it("says a suite failed on every route when none passed", () => {
    fixture = buildFixture(makeRunMeta({ triggered_by: "schedule" }));
    writeSuite("pingpong", 1, report([
      bound("clpr/pingpong", "source=besu1 destination=hiero1", "PP1", "failed"),
      bound("clpr/pingpong", "source=hiero1 destination=besu1", "PP1", "failed"),
    ]));
    writeTouches([]);
    runScript(fixture);

    const md = readMarkdown(fixture, "scheduled");
    expect(md).toContain("Failed on every route: besu1 → hiero1 (1 of its 1 tests failed), hiero1 → besu1 (1 of its 1 tests failed).");
    expect(md).toContain("| none | — | pingpong |");
  });

  it("warns of the requests and yahcli commands that matched no network", () => {
    fixture = buildFixture(makeRunMeta({ triggered_by: "schedule" }));
    writeSuite("relay-outage", 0, report([bound("clpr/relay-outage", "source=besu1 destination=besu2", "RO1", "passed")]));
    writeTouches([
      touch("clpr/relay-outage", { source: "besu1", destination: "besu2" }, "RO1", "besu1"),
      touch("clpr/relay-outage", { source: "besu1", destination: "besu2" }, "RO1", "request:localhost:9999"),
      touch("clpr/relay-outage", { source: "besu1", destination: "besu2" }, "RO1", "yahcli:yahcli -n nowhere"),
    ]);
    runScript(fixture);

    const md = readMarkdown(fixture, "scheduled");
    expect(md).toContain("### ⚠️ Reached something no network claims");
    expect(md).toContain("| relay-outage | besu1 → besu2 | RO1 | `localhost:9999` |");
    expect(md).toContain("| relay-outage | besu1 → besu2 | RO1 | `yahcli -n nowhere` |");
  });

  it("leaves out the kubectl commands that reached no network", () => {
    fixture = buildFixture(makeRunMeta({ triggered_by: "schedule" }));
    writeSuite("relay-outage", 0, report([bound("clpr/relay-outage", "source=besu1 destination=besu2", "RO1", "passed")]));
    writeTouches([
      touch("clpr/relay-outage", { source: "besu1", destination: "besu2" }, "RO1", "besu1"),
      touch("clpr/relay-outage", { source: "besu1", destination: "besu2" }, "RO1", "kubectl:kubectl scale deployment/clpr-relay-besu --replicas=0"),
    ]);
    runScript(fixture);

    const md = readMarkdown(fixture, "scheduled");
    expect(md).not.toContain("no network claims");
    expect(md).not.toContain("kubectl scale");
  });

  it("counts skipped tests in no network table", () => {
    fixture = buildFixture(makeRunMeta({ triggered_by: "schedule" }));
    writeSuite("node-restart", 0, report([bound("clpr/node-restart", "host=besu4", "NR1", "skipped")]));
    writeSuite("pingpong", 0, report([bound("clpr/pingpong", "source=besu1 destination=besu2", "PP1", "passed")]));
    writeTouches([touch("clpr/pingpong", { source: "besu1", destination: "besu2" }, "PP1", "besu1")]);
    runScript(fixture);

    const md = readMarkdown(fixture, "scheduled");
    expect(md).not.toMatch(/^\| besu4 \|/m);
    expect(md).toContain("| node-restart | host=besu4 | — (skipped) | ⊘ NR1 | 1 skipped | ⊘ |");
  });

  it("falls back to each test's binding, and says so, for a run that recorded nothing", () => {
    fixture = buildFixture(makeRunMeta({ triggered_by: "schedule" }));
    writeSuite("signer-rotation", 0, report([bound("clpr/signer-rotation", "source=eth1 destination=besu1", "SR1", "passed")]));
    runScript(fixture);

    const md = readMarkdown(fixture, "scheduled");
    expect(md).toContain("This run didn't record what its tests reached, so these are the networks each test's roles were bound to");
    expect(md).toContain("| besu1 + eth1 | signer-rotation | — |");
    expect(md).toContain("| Suite | Route | Bound to | Tests | Result | Status |");
    expect(md).toContain("**By network**: the suites with a test bound to the network.");
    expect(md).toContain("| signer-rotation | eth1 → besu1 | besu1, eth1 | SR1 | 1 passed | ✅ |");
  });

  it("gives a suite with no bound tests its result, as not bound to networks", () => {
    fixture = buildFixture(makeRunMeta({ triggered_by: "schedule" }));
    writeSuite(
      "unit",
      0,
      report([
        { title: "adds", fullName: "adds", status: "passed" },
        { title: "subtracts", fullName: "subtracts", status: "passed" },
        { title: "divides", fullName: "divides", status: "pending" },
      ]),
    );
    runScript(fixture);

    expect(readMarkdown(fixture, "scheduled")).toContain("| unit | — | not bound to networks | — | 2 passed, 1 skipped | ✅ |");
  });

  it("marks a failed suite with no bound tests as failed", () => {
    fixture = buildFixture(makeRunMeta({ triggered_by: "schedule" }));
    writeSuite(
      "unit",
      1,
      report([
        { title: "adds", fullName: "adds", status: "passed" },
        { title: "subtracts", fullName: "subtracts", status: "failed" },
      ]),
    );
    runScript(fixture);

    expect(readMarkdown(fixture, "scheduled")).toContain("| unit | — | not bound to networks | — | 1 failed, 1 passed | ❌ |");
  });

  it("fails on a record with no test title, which an older harness wrote", () => {
    fixture = buildFixture(makeRunMeta({ triggered_by: "schedule" }));
    writeSuite("pingpong", 0, report([bound("clpr/pingpong", "source=besu1 destination=besu2", "PP1", "passed")]));
    writeTouches([{ area: "clpr/pingpong", roles: { source: "besu1", destination: "besu2" }, cases: "PP1", network: "besu1" }]);
    const { status, stderr } = runScript(fixture);

    expect(status).not.toBe(0);
    expect(stderr).toContain("a record with no test title");
  });
});

// ─────────────────────────────────────────────────────────────────────────────

describe("generate-report.ts — shards", () => {
  let fixture: Fixture;
  afterEach(() => cleanup(fixture));

  /** A green sidecar already on disk (scheduled, unless `category` says otherwise), which the drift section can pick as its baseline. */
  function writeBaseline(runId: string, shard?: string, category: "scheduled" | "pushed" = "scheduled") {
    const dir = path.join(fixture.projectDir, `clpr/reports/${category}`);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `2026-07-09-${runId}.meta.json`), JSON.stringify({
      workflow: "clpr",
      status: "pass",
      event: category === "scheduled" ? "schedule" : "push",
      category,
      lane: "main",
      ...(shard ? { shard } : {}),
      run_id: runId,
      run_url: `https://github.com/my-org/clpr-e2e/actions/runs/${runId}`,
      refs: { "clpr-e2e": SHA("e") },
    }));
  }

  it("a run without a shard writes no shard anywhere", () => {
    fixture = buildFixture(makeRunMeta({ triggered_by: "schedule" }));
    runScript(fixture);
    expect(readSidecar(fixture, "scheduled")).not.toHaveProperty("shard");
    const md = readMarkdown(fixture, "scheduled");
    expect(md).not.toContain("| Shard |");
    expect(md).toContain("e2e-logs-99000000001");
  });

  it("a named shard is in the sidecar, the run metadata and the logs artifact name", () => {
    fixture = buildFixture(makeRunMeta({ triggered_by: "schedule", shard: "eth" }));
    runScript(fixture);
    expect(readSidecar(fixture, "scheduled").shard).toBe("eth");
    const md = readMarkdown(fixture, "scheduled");
    expect(md).toContain("| Shard | `eth` |");
    expect(md).toContain("e2e-logs-eth-99000000001");
    expect(md).not.toContain("e2e-logs-99000000001");
  });

  it("a red shard's drift baseline is the same shard's last green run, not a newer unsharded one", () => {
    fixture = buildFixture(makeRunMeta({ triggered_by: "schedule", shard: "eth" }), /* setupExit= */ 1);
    writeBaseline("100", "eth");
    writeBaseline("200");
    runScript(fixture);
    const md = readMarkdown(fixture, "scheduled");
    expect(md).toContain("[#100](");
    expect(md).not.toContain("[#200](");
  });

  it("a red unsharded run's drift baseline skips a newer green shard", () => {
    fixture = buildFixture(makeRunMeta({ triggered_by: "push" }), /* setupExit= */ 1);
    writeBaseline("100", undefined, "pushed");
    writeBaseline("200", "eth");
    runScript(fixture);
    const md = readMarkdown(fixture, "pushed");
    expect(md).toContain("[#100](");
    expect(md).not.toContain("[#200](");
  });

  it("a red unsharded run's drift baseline skips a newer scheduled run, which predates the nightly primary", () => {
    fixture = buildFixture(makeRunMeta({ triggered_by: "push" }), /* setupExit= */ 1);
    writeBaseline("100", undefined, "pushed");
    writeBaseline("200");
    runScript(fixture);
    const md = readMarkdown(fixture, "pushed");
    expect(md).toContain("[#100](");
    expect(md).not.toContain("[#200](");
  });
});

describe("generate-report.ts — the plan", () => {
  let fixture: Fixture;
  afterEach(() => cleanup(fixture));

  const PLAN = {
    version: 1,
    profile: "pr",
    product: "clpr",
    shards: [{ id: "primary", networks: ["besu1", "hiero1"], executions: [{}, {}] }],
    unrunnable: [{ product: "clpr", case: "KB9", reason: "its test is skipped: it.skip" }],
  };
  const withPlan = (plan: object) => {
    fixture = buildFixture(makeRunMeta({ triggered_by: "pull_request" }));
    fs.mkdirSync(path.join(fixture.runDir, "plan"));
    fs.writeFileSync(path.join(fixture.runDir, "plan", "plan.json"), JSON.stringify(plan));
    expect(runScript(fixture).status).toBe(0);
    return readMarkdown(fixture, "manual");
  };
  /** What summarizePlan reads of a plan, for the same plan. */
  const asPlan = (plan: typeof PLAN & { skipped?: string }) =>
    ({ profile: { id: plan.profile }, product: plan.product, shards: plan.shards, unrunnable: plan.unrunnable, skipped: plan.skipped }) as unknown as Plan;

  it("summarizes the plan as the planner does, with its shards and what can't run anywhere", () => {
    const md = withPlan(PLAN);
    expect(md).toContain(`## Plan\n\n**${summarizePlan(asPlan(PLAN))}**`);
    expect(md).toContain("**pr (clpr): 1 shard · 2 executions · 1 can't run anywhere**");
    expect(md).toContain("This job runs shard `primary`.");
    expect(md).toContain("| `primary` | besu1, hiero1 | 2 |");
    expect(md).toContain("| KB9 | its test is skipped: it.skip |");
  });

  it("says why a plan with no shard has none", () => {
    const skipped = { ...PLAN, shards: [], unrunnable: [], skipped: "the diff doesn't affect clpr" };
    const md = withPlan(skipped);
    expect(md).toContain(`**${summarizePlan(asPlan(skipped))}**`);
    expect(md).toContain("**pr (clpr): 0 shards · 0 executions · 0 can't run anywhere — the diff doesn't affect clpr**");
    expect(md).not.toContain("| Shard | Networks | Executions |");
  });

  it("has no plan section without a plan", () => {
    fixture = buildFixture(makeRunMeta({ triggered_by: "pull_request" }));
    expect(runScript(fixture).status).toBe(0);
    expect(readMarkdown(fixture, "manual")).not.toContain("## Plan");
  });

  const SPLIT = {
    ...PLAN,
    shards: [
      { id: "primary", networks: ["besu1", "hiero1"], executions: [{}], speedOf: "primary" },
      { id: "primary-stress", networks: ["besu1", "hiero1"], executions: [], speedOf: "primary" },
      { id: "eth", networks: ["eth1", "hiero1"], executions: [{}] },
    ],
  };
  const sidecarWith = (plan: object, shard?: string) => {
    fixture = buildFixture(makeRunMeta({ triggered_by: "schedule", ...(shard ? { shard } : {}) }));
    fs.mkdirSync(path.join(fixture.runDir, "plan"));
    fs.writeFileSync(path.join(fixture.runDir, "plan", "plan.json"), JSON.stringify(plan));
    expect(runScript(fixture).status).toBe(0);
    return readSidecar(fixture, "scheduled");
  };

  it("names in a speed shard's sidecar every speed shard of the shard it was split off", () => {
    expect(sidecarWith(SPLIT).speed_shards).toEqual(["primary", "primary-stress"]);
    cleanup(fixture);
    expect(sidecarWith(SPLIT, "primary-stress").speed_shards).toEqual(["primary", "primary-stress"]);
  });

  it("names no speed shards for a shard that wasn't split", () => {
    expect(sidecarWith(SPLIT, "eth")).not.toHaveProperty("speed_shards");
    cleanup(fixture);
    expect(sidecarWith(PLAN)).not.toHaveProperty("speed_shards");
  });
});
