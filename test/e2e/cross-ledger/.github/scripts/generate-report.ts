#!/usr/bin/env -S npx tsx
/**
 * Assembles the e2e-report markdown from $E2E_RUN_DIR.
 *
 * Inputs read:
 *   $E2E_RUN_DIR/setup.status        overall setup exit code
 *   $E2E_RUN_DIR/steps.jsonl         per-step records from run-setup.sh
 *   $E2E_RUN_DIR/tests/<suite>.json  vitest JSON reporter output per suite
 *   $E2E_RUN_DIR/tests/<suite>.exit  exit code of `vitest run` per suite
 *     (where <suite> has its `:` namespace separators rewritten to `-`,
 *      e.g. suite `clpr:happy` → file `clpr-happy.json`)
 *   $E2E_RUN_DIR/diagnostics/        cluster diagnostics (referenced as artifact)
 *   $E2E_RUN_DIR/run-meta.json       metadata captured by the workflow
 *   $E2E_RUN_DIR/plan/plan.json      the run's plan (the workflow's `plan` job), when there is one
 *
 * Output: writes a markdown file to docs/e2e-reports/<category>/<filename>.md,
 * where <filename> is derived from the run timestamp + GitHub run ID and
 * <category> — one of "manual", "triggered", "scheduled", "pushed"
 * — is derived from run-meta.json's triggered_by/source_repo/source_sha
 * (see reportCategory below).
 *
 * The output is designed to render correctly on GitHub PR view AND in
 * plain-text terminal review (no HTML tags, no JS-only widgets).
 */

import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  boundTest,
  isKnownIssueSuite,
  loadSuites,
  networksText,
  readShardTests,
  renderNetworksExercised,
  renderSuiteRoutes,
  routeFailureSummary,
  statusIcon,
  suiteNamesIn,
  suiteStatus,
  type TestReach,
  type TestResult,
} from "./report-networks.js";

const PROJECT_DIR = process.env.PROJECT_DIR ?? path.resolve(__dirname, "../..");
const E2E_RUN_DIR = process.env.E2E_RUN_DIR ?? path.join(PROJECT_DIR, ".e2e-run");
// Per-product report tree (clpr/reports), set by the workflow.
const REPORTS_DIR = process.env.E2E_REPORT_DIR
  ? path.resolve(process.env.E2E_REPORT_DIR)
  : path.join(PROJECT_DIR, "clpr/reports");
// Only runs whose refs represent trunk make honest baselines: a
// "triggered" run pins the calling repo to a PR-branch SHA and a "manual" run
// can override anything, so comparing against either attributes unmerged or
// arbitrary commits.
const BASELINE_CATEGORIES = new Set(["scheduled", "pushed"]);

// Sidecars are published as run artifacts named
// e2e-meta-<workflow>[-<shard>]-<lane>-<category>-<status>-<run_id>. Every
// field this baseline search filters on except the refs is in the name, so the
// listing alone picks the winner and only that one artifact is downloaded. The
// lane has no dashes, so whatever precedes it is the shard.
const META_ARTIFACT_RE =
  /^e2e-meta-(?:clpr)-(?:([a-z0-9-]+)-)?([A-Za-z0-9]+)-(manual|triggered|scheduled|pushed)-(pass|fail)-(\d+)$/;

// Pages of 100 artifacts to scan. A few days of runs is plenty for a baseline;
// walking the whole repository on every report would not be.
const META_ARTIFACT_PAGES = 3;

type StepRecord = {
  id: string;
  name: string;
  status: "passed" | "failed";
  line_start: number;
  line_end: number;
  head_excerpt: string[];
  tail_excerpt: string[];
  warning_count: number;
  warning_excerpts: string[];
};

type RunMeta = {
  triggered_by: string;
  trigger_actor: string;
  run_id: string;
  run_url: string;
  artifact_id?: string;
  run_started_at: string;
  duration_seconds: number;
  source_repo?: string;
  source_sha?: string;
  // The run's lane. The workflow sets none, which is treated as "main"
  // throughout (see reportLane).
  lane?: string;
  // The job's shard of the plan, when it isn't the primary. Absent for the
  // primary, which keeps the names of the product's single job (see reportShard).
  shard?: string;
  // `repository` (owner/name) is absent from runs recorded before it was added.
  refs: Record<string, { ref: string; resolved_sha: string; repository?: string }>;
  runner: { os: string; arch: string; cpus: number; mem_gb: number };
};

// Mirrors the workflow's "Open report PR" step gating: a report PR is only
// opened for pushed, scheduled, and workflow_dispatch events. workflow_dispatch
// splits into "triggered" (dispatched from another repo, identified by
// source_repo/source_sha being set) vs "manual" (a human ran it via the
// Actions UI/CLI).
function reportCategory(meta: RunMeta): "manual" | "triggered" | "scheduled" | "pushed" {
  if (meta.triggered_by === "schedule") return "scheduled";
  if (meta.triggered_by === "push") return "pushed";
  if (meta.triggered_by === "workflow_dispatch" && meta.source_repo && meta.source_sha) return "triggered";
  return "manual";
}

// The lane a report belongs to, defaulting to "main". Only a non-main lane gets
// a path segment: main-lane reports live at <product>/reports/<category>/.
function reportLane(meta: RunMeta): string {
  const lane = (meta.lane ?? "").trim();
  return lane === "" ? "main" : lane;
}

// The job's shard, "" for the primary (the product's single job, as runs before
// shards were). A named shard's sidecar and artifacts carry it, and its drift
// baseline is the same shard's last green run.
function reportShard(meta: RunMeta): string {
  return (meta.shard ?? "").trim();
}

function readJsonl<T>(file: string): T[] {
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, "utf8")
    .split("\n")
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l) as T);
}

function readJson<T>(file: string, fallback: T): T {
  if (!fs.existsSync(file)) return fallback;
  return JSON.parse(fs.readFileSync(file, "utf8")) as T;
}

/** A plan file, as far as the report reads it (shared/lib/catalog/plan.ts defines it). */
interface PlanFile {
  profile: string;
  product?: string;
  skipped?: string;
  shards: Array<{ id: string; networks: string[]; executions: unknown[]; speedOf?: string }>;
  unrunnable?: Array<{ case: string; reason: string }>;
}

/**
 * The plan's one line, as summarizePlan (shared/lib/catalog/planner.ts) writes it: this script reads
 * only node builtins, since it travels to lanes whose harness may lack the planner.
 */
function summarizePlanFile(plan: PlanFile): string {
  const count = (n: number, one: string) => `${n} ${n === 1 ? one : `${one}s`}`;
  const executions = plan.shards.reduce((sum, s) => sum + s.executions.length, 0);
  const line = `${plan.profile} (${plan.product ?? "?"}): ${count(plan.shards.length, "shard")} · ${count(executions, "execution")} · ${(plan.unrunnable ?? []).length} can't run anywhere`;
  return plan.skipped ? `${line} — ${plan.skipped}` : line;
}

function fenced(content: string[], lang = ""): string {
  if (!content.length) return "_(no output)_";
  return ["```" + lang, ...content, "```"].join("\n");
}

function trunc(s: string, max = 220): string {
  return s.length > max ? s.slice(0, max) + "…" : s;
}

// A suite with no JSON report (it stopped before its tests, e.g. in a global setup) has no counts.
function suiteRow(name: string, exit: number, r: TestResult): string {
  const status = suiteStatus(exit, r);
  const n = (v: number | undefined) => (v === undefined ? "—" : String(v));
  return `| ${name} | ${statusIcon(status)} ${status} | ${n(r.numTotalTests)} | ${n(r.numPassedTests)} | ${n(r.numFailedTests)} | ${n(r.numPendingTests)} |`;
}

function renderSuiteFailure(lines: string[], name: string, exit: number, r: TestResult, reach: TestReach): void {
  lines.push(`### \`${name}\` failures`);
  lines.push("");
  if (!r.testResults?.length) {
    lines.push(`Exited ${exit} without a test report: it stopped before running its tests (e.g. in a global setup). See the job log.`);
    lines.push("");
    return;
  }
  const routeSummary = routeFailureSummary(r);
  if (routeSummary) {
    lines.push(routeSummary);
    lines.push("");
  }
  for (const f of r.testResults) {
    const failedCases = (f.assertionResults ?? []).filter((a) => a.status === "failed");
    const fileError = f.status === "failed" && f.message ? f.message : "";
    if (failedCases.length === 0 && !fileError) continue;
    lines.push(`**${f.name}**`);
    lines.push("");
    if (fileError) {
      lines.push("- ❌ outside any test case (a hook, setup or import):");
      lines.push("");
      lines.push(fenced([trunc(fileError, 800)]));
      lines.push("");
    }
    for (const a of failedCases) {
      const test = boundTest(a);
      lines.push(`- ❌ \`${a.fullName ?? a.title}\`${test ? ` (${reach.label}: ${networksText(reach.networksOf(test))})` : ""}`);
      if (a.failureMessages?.length) {
        lines.push("");
        lines.push(fenced(a.failureMessages.map((m) => trunc(m, 800))));
        lines.push("");
      }
    }
  }
}

function pickSummaryStatus(
  steps: StepRecord[],
  setupExit: number,
  testExits: Record<string, number>,
  testsExit: number | undefined,
): { icon: string; label: string } {
  if (setupExit !== 0) {
    const failedStep = steps.find((s) => s.status === "failed");
    return { icon: "❌", label: `setup failed at Step ${failedStep?.id ?? "?"}` };
  }
  const failedSuites = Object.entries(testExits).filter(([, c]) => c !== 0);
  if (failedSuites.length) {
    return { icon: "❌", label: `${failedSuites.length} test suite(s) failed` };
  }
  if (testsExit !== undefined && testsExit !== 0) {
    return { icon: "❌", label: `stage 6 failed (exit ${testsExit}) outside its test suites` };
  }
  const hasWarnings = steps.some((s) => s.warning_count > 0);
  if (hasWarnings) {
    return { icon: "⚠️", label: "passed with warnings — review flaky signals" };
  }
  return { icon: "✅", label: "all green" };
}

// ── Read inputs ───────────────────────────────────────────────────────────

const setupExit = parseInt(
  fs.existsSync(path.join(E2E_RUN_DIR, "setup.status"))
    ? fs.readFileSync(path.join(E2E_RUN_DIR, "setup.status"), "utf8").trim()
    : "1",
  10,
);
const steps = readJsonl<StepRecord>(path.join(E2E_RUN_DIR, "steps.jsonl"));
const meta = readJson<RunMeta>(path.join(E2E_RUN_DIR, "run-meta.json"), {
  triggered_by: "unknown",
  trigger_actor: "unknown",
  run_id: "local",
  run_url: "",
  run_started_at: new Date().toISOString(),
  duration_seconds: 0,
  refs: {},
  runner: { os: process.platform, arch: process.arch, cpus: 0, mem_gb: 0 },
});
const shard = reportShard(meta);
// The run's logs artifact (e2e-report-reusable.yml's "Upload artifacts").
const logsArtifact = `e2e-logs-${shard ? `${shard}-` : ""}${meta.run_id}`;

const testsDir = path.join(E2E_RUN_DIR, "tests");

// Stage 6's own exit code (shared/scripts/lib/test-results.sh), absent when stage 6 didn't run.
const testsExit = fs.existsSync(path.join(E2E_RUN_DIR, "tests.status"))
  ? parseInt(fs.readFileSync(path.join(E2E_RUN_DIR, "tests.status"), "utf8").trim(), 10)
  : undefined;

// A suite the runner skipped on purpose has no .exit, only <name>.skipped holding the reason
// (record_skipped_suite). Non-gating suites (`known-issue-*`) are reported apart and excluded from the verdict.
const skippedSuiteReasons: Record<string, string> = {};
if (fs.existsSync(testsDir)) {
  for (const file of fs.readdirSync(testsDir).filter((f) => f.endsWith(".skipped")).sort()) {
    skippedSuiteReasons[file.replace(/\.skipped$/, "")] = fs.readFileSync(path.join(testsDir, file), "utf8").trim();
  }
}
const knownIssueSuites = suiteNamesIn(testsDir).filter(isKnownIssueSuite);

const shardTests = readShardTests(testsDir);
const { suites, results: testResults, exits: testExits, reach: testReach } = shardTests;
const { results: kiResults, exits: kiExits } = loadSuites(testsDir, knownIssueSuites);

const plan = readJson<PlanFile | null>(path.join(E2E_RUN_DIR, "plan", "plan.json"), null);

const summary = pickSummaryStatus(steps, setupExit, testExits, testsExit);
const startedAtLocal = new Date(meta.run_started_at).toISOString().replace("T", " ").slice(0, 16) + " UTC";

// ── Render markdown ───────────────────────────────────────────────────────

const lines: string[] = [];
const reportTitle = process.env.E2E_REPORT_TITLE?.trim() || "Generic Run";
lines.push(`# ${reportTitle} — ${startedAtLocal} ${summary.icon} ${summary.label}`);
lines.push("");
lines.push("Automatically generated report.");
lines.push("");

// Run metadata
lines.push("## Run metadata");
lines.push("");
lines.push("| Field | Value |");
lines.push("|---|---|");
lines.push(`| Started | ${startedAtLocal} |`);
lines.push(`| Duration | ${formatDuration(meta.duration_seconds)} |`);
lines.push(`| Triggered by | \`${meta.triggered_by}\` (${meta.trigger_actor}) |`);
lines.push(`| Workflow run and logs | ${meta.run_url ? `[#${meta.run_id}](${meta.run_url})` : meta.run_id} |`);
if (shard) lines.push(`| Shard | \`${shard}\` |`);
lines.push("");
lines.push("**Repo refs**");
lines.push("");
lines.push("| Repo | Ref | SHA |");
lines.push("|---|---|---|");
for (const [repo, info] of Object.entries(meta.refs)) {
  lines.push(`| \`${repo}\` | \`${info.ref}\` | \`${info.resolved_sha}\` |`);
}
lines.push("");

// On failures, attribute: which sibling commits landed since the last green.
if (summary.icon === "❌") {
  renderSiblingDrift(lines, reportLane(meta), shard);
}

// The plan the run was made from, and the shard this job is.
if (plan) {
  lines.push("## Plan");
  lines.push("");
  lines.push(`**${summarizePlanFile(plan)}**`);
  lines.push("");
  lines.push(`This job runs shard \`${shard || "primary"}\`.`);
  lines.push("");
  if (plan.shards.length > 0) {
    lines.push("| Shard | Networks | Executions |");
    lines.push("|---|---|:---:|");
    for (const s of plan.shards) lines.push(`| \`${s.id}\` | ${s.networks.join(", ") || "—"} | ${s.executions.length} |`);
    lines.push("");
  }
  const unrunnable = plan.unrunnable ?? [];
  if (unrunnable.length > 0) {
    lines.push(`**Can't run anywhere (${unrunnable.length})**`);
    lines.push("");
    lines.push("| Case | Why |");
    lines.push("|---|---|");
    for (const u of unrunnable) lines.push(`| ${u.case} | ${trunc(u.reason).replace(/\|/g, "\\|")} |`);
    lines.push("");
  }
}

// Test suite results
lines.push("## Test suites");
lines.push("");
lines.push("| Suite | Status | Total | Passed | Failed | Pending |");
lines.push("|---|:---:|:---:|:---:|:---:|:---:|");
if (suites.length === 0 && Object.keys(skippedSuiteReasons).length === 0) {
  lines.push("| — | — | — | — | — | — |");
}
for (const name of suites) {
  lines.push(suiteRow(name, testExits[name], testResults[name]));
}
for (const name of Object.keys(skippedSuiteReasons)) {
  lines.push(`| ${name} | ${statusIcon("skipped")} skipped | — | — | — | — |`);
}
lines.push("");
for (const [name, reason] of Object.entries(skippedSuiteReasons)) {
  lines.push(`\`${name}\` was not run: ${reason}`);
  lines.push("");
}
renderNetworksExercised(lines, { title: "Networks exercised", level: 2 }, [shardTests]);
renderSuiteRoutes(lines, { title: "Suite routes", level: 2 }, [shardTests]);
// Per-suite failure details
for (const name of suites) {
  if (testExits[name] !== 0) renderSuiteFailure(lines, name, testExits[name], testResults[name], testReach);
}

// Known-issue suites (non-gating) — reported but excluded from the verdict above.
lines.push("## Known-issue suites (non-gating)");
lines.push("");
lines.push(
  "These track upstream/cross-repo bugs and are **expected to fail** until the fix lands; " +
    "they do **not** affect the pass/fail verdict above.",
);
lines.push("");
lines.push("| Suite | Status | Total | Passed | Failed | Pending |");
lines.push("|---|---|---|---|---|---|");
if (knownIssueSuites.length === 0) {
  lines.push("| — | — | — | — | — | — |");
}
for (const name of knownIssueSuites) {
  lines.push(suiteRow(name, kiExits[name], kiResults[name]));
}
lines.push("");

// Setup steps table
lines.push("## Setup steps");
lines.push("");
if (steps.length === 0) {
  lines.push("_No step markers parsed from `setup.log` — likely failed before reaching Step 0._");
} else {
  lines.push("| # | Step | Status | Warning lines |");
  lines.push("|:---:|---|:---:|:---:|");
  for (const s of steps) {
    const status = s.status === "passed" && s.warning_count > 0 ? "flaky" : s.status;
    lines.push(`| ${s.id} | ${s.name || "(unnamed)"} | ${statusIcon(status as never)} | ${s.warning_count} |`);
  }
  lines.push("");
}
// Failure deep-dive
const failedStep = steps.find((s) => s.status === "failed");
if (failedStep) {
  lines.push(`## ❌ Failure deep-dive — Step ${failedStep.id}: ${failedStep.name}`);
  lines.push("");
  lines.push(`Step lines ${failedStep.line_start}-${failedStep.line_end} in [\`setup.log\`](../../../${logsArtifact}/setup.log).`);
  lines.push("");
  lines.push("**Tail of step output (last 60 lines):**");
  lines.push("");
  lines.push(fenced(failedStep.tail_excerpt));
  lines.push("");
  if (failedStep.warning_excerpts.length) {
    lines.push("**Warning/error lines extracted:**");
    lines.push("");
    lines.push(fenced(failedStep.warning_excerpts));
    lines.push("");
  }
}
// Flaky signals in passing steps
const flakySteps = steps.filter((s) => s.status === "passed" && s.warning_count > 0);
if (flakySteps.length) {
  lines.push("## ⚠️ Flaky signals in passing steps");
  lines.push("");
  lines.push("These steps exited 0 but emitted error-like log lines worth reviewing:");
  lines.push("");
  for (const s of flakySteps) {
    lines.push(`### Step ${s.id}: ${s.name} — ${s.warning_count} warning line(s)`);
    lines.push("");
    lines.push(fenced(s.warning_excerpts.slice(0, 10)));
    lines.push("");
  }
}

// Artifacts pointer
lines.push("## Artifacts");
lines.push("");
const artifactName = logsArtifact;
// artifact_id is deep-linkable but never set in practice: this report is
// generated before the upload step runs, so the id does not exist yet. The
// run URL is the honest fallback; the branch stays for a caller that can
// supply one out of band.
const artifactUrl = meta.run_url
  ? meta.artifact_id
    ? `${meta.run_url}/artifacts/${meta.artifact_id}`
    : meta.run_url
  : null;
const artifactLink = artifactUrl ? `[${artifactName}](${artifactUrl})` : `\`${artifactName}\``;
lines.push(`Download ${artifactLink} from the workflow run's **Artifacts** section (retained 15 days).`);
lines.push("");
lines.push("| Contents | Path inside ZIP |");
lines.push("|---|---|");
lines.push("| Setup log | `setup.log` |");
lines.push("| Per-pod logs + describes (incl. relay) | `diagnostics/pods/` |");
lines.push("| network-node1-0 per-container logs | `diagnostics/pods/network-node1-0/` |");
lines.push("| Consensus node output (swirlds.log, hgcaa.log) | `diagnostics/consensus/` |");
lines.push("| Vitest JSON reports | `tests/` |");

// Cluster state at failure
const diagDir = path.join(E2E_RUN_DIR, "diagnostics");
if (fs.existsSync(diagDir)) {
  lines.push("## Main logs");
  lines.push("");
  // Tail consensus app logs if we have them
  const swirldsLog = path.join(diagDir, "consensus", "swirlds.log");
  if (fs.existsSync(swirldsLog)) {
    const swirlds = fs.readFileSync(swirldsLog, "utf8").split("\n").slice(-200);
    lines.push("**`network-node1` swirlds.log (last 200 lines):**");
    lines.push("");
    lines.push(fenced(swirlds));
    lines.push("");
  }
  const hgcaaLog = path.join(diagDir, "consensus", "hgcaa.log");
  if (fs.existsSync(hgcaaLog)) {
    const hgcaa = fs.readFileSync(hgcaaLog, "utf8").split("\n").slice(-200);
    lines.push("**`network-node1` hgcaa.log (last 200 lines):**");
    lines.push("");
    lines.push(fenced(hgcaa));
    lines.push("");
  }
  const relayLog = path.join(diagDir, "pods", "relay.log");
  if (fs.existsSync(relayLog)) {
    const relay = fs.readFileSync(relayLog, "utf8").split("\n").slice(-200);
    lines.push("**EVM endpoint relay log (last 200 lines):**");
    lines.push("");
    lines.push(fenced(relay));
    lines.push("");
  }
  lines.push("## Cluster state");
  lines.push("");
  const podsFile = path.join(diagDir, "all.txt");
  if (fs.existsSync(podsFile)) {
    const podsTxt = fs.readFileSync(podsFile, "utf8").split("\n").slice(0, 80);
    lines.push("**`kubectl get all -A` (truncated):**");
    lines.push("");
    lines.push(fenced(podsTxt));
    lines.push("");
  }
}

// ── Write files ───────────────────────────────────────────────────────────

const category = reportCategory(meta);
const lane = reportLane(meta);
const outDir = lane === "main"
  ? path.join(REPORTS_DIR, category)
  : path.join(REPORTS_DIR, lane, category);
fs.mkdirSync(outDir, { recursive: true });
const dateStr = new Date(meta.run_started_at).toISOString().slice(0, 10);
const filename = `${dateStr}-${meta.run_id}`;
const outPath = path.join(outDir, `${filename}.md`);
fs.writeFileSync(outPath, lines.join("\n"));
console.log(outPath);

// Write a machine-readable sidecar: the drift section of later reports reads it
// to find the last green run.
// The speed shards the job's shard is one of (the plan's speedOf), its own included: the shard they
// were split off passes only when each of them does.
const ownShard = plan?.shards.find((s) => s.id === (shard || "primary"));
const speedShards = ownShard?.speedOf ? plan!.shards.filter((s) => s.speedOf === ownShard.speedOf).map((s) => s.id) : [];
const metaSidecar = {
  workflow: "clpr",
  status: summary.icon === "❌" ? "fail" : "pass",
  event: meta.triggered_by,
  category,
  lane,
  ...(shard ? { shard } : {}),
  ...(speedShards.length > 0 ? { speed_shards: speedShards } : {}),
  ...(meta.source_repo ? { source_repo: meta.source_repo } : {}),
  run_id: meta.run_id,
  run_url: meta.run_url,
  refs: Object.fromEntries(Object.entries(meta.refs).map(([k, v]) => [k, v.resolved_sha])),
};
fs.writeFileSync(path.join(outDir, `${filename}.meta.json`), JSON.stringify(metaSidecar, null, 2) + "\n");

function formatDuration(seconds: number): string {
  if (!seconds || seconds < 1) return "—";
  const m = Math.floor(seconds / 60);
  const s = Math.round(seconds % 60);
  return m > 0 ? `${m}m ${s}s` : `${s}s`;
}

// ── Sibling drift since the last green run ────────────────────────────────
//
// When a run fails, list the commits that landed in every sibling repo (and
// this one) between the newest PASSING run of the same lane (and shard) and
// this run, with links and authors — so a red report immediately answers "what
// changed and who do we ping". Two sources feed the baseline: any meta sidecars
// already in the local checkout, and the e2e-meta-* run artifacts, which
// are the real source. Candidates load
// lazily, so only the winning sidecar is ever downloaded. All failures here are
// soft: the report must never fail to generate because attribution could not.

type MetaSidecar = {
  workflow: string;
  status: string;
  category?: string;
  lane?: string;
  shard?: string;
  source_repo?: string;
  run_id: string;
  run_url: string;
  refs: Record<string, string>;
};


// Run ids are numeric and globally increasing, so a zero-padded run id orders
// both sources consistently — a sidecar in the local checkout and the same run's
// artifact interleave correctly, and dedupe to one candidate.
function runIdSortKey(runId: string): string {
  return runId.padStart(20, "0");
}

function sidecarSortKey(p: string): string {
  // Filenames are <yyyy-mm-dd>-<run_id>.meta.json.
  const base = path.basename(p, ".meta.json");
  const m = base.match(/^\d{4}-\d{2}-\d{2}-(\d+)$/);
  return m ? runIdSortKey(m[1]) : base;
}

function ghRepo(): string {
  return process.env.GITHUB_REPOSITORY ?? "";
}

function listMetaArtifacts(lane: string, shard: string): Array<{ name: string; runId: string }> {
  const repo = ghRepo();
  const found: Array<{ name: string; runId: string }> = [];
  if (!repo) return found;
  for (let page = 1; page <= META_ARTIFACT_PAGES; page++) {
    let raw: string;
    try {
      raw = execFileSync(
        "gh",
        [
          "api",
          `repos/${repo}/actions/artifacts?per_page=100&page=${page}`,
          "-q",
          ".artifacts[] | select(.expired == false) | .name",
        ],
        { cwd: PROJECT_DIR, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
      );
    } catch {
      // Soft, like every other source here: a missing baseline costs the drift
      // section, it must never fail the report.
      break;
    }
    const names = raw.split("\n").filter(Boolean);
    for (const name of names) {
      const m = name.match(META_ARTIFACT_RE);
      if (!m) continue;
      if ((m[1] ?? "") !== shard || m[2] !== lane) continue;
      found.push({ name, runId: m[5] });
    }
    if (names.length < 100) break;
  }
  return found;
}

function downloadMetaArtifact(name: string, runId: string): MetaSidecar | null {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "e2e-meta-"));
  try {
    // --repo explicitly: `gh run download` otherwise resolves the repo from the
    // cwd's git remote, which fails whenever PROJECT_DIR is not a checkout (the
    // spec fixtures, for one) and degrades this section to "no baseline".
    execFileSync("gh", ["run", "download", runId, "--repo", ghRepo(), "-n", name, "-D", dir], {
      cwd: PROJECT_DIR,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    const file = fs.readdirSync(dir).find((f) => f.endsWith(".meta.json"));
    if (!file) return null;
    return JSON.parse(fs.readFileSync(path.join(dir, file), "utf8")) as MetaSidecar;
  } catch {
    return null;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function findLastGreenSidecar(
  lane: string,
  shard: string,
): { sidecar: MetaSidecar; trusted: boolean; green: boolean } | null {
  const laneDir = (root: string) => (lane === "main" ? root : path.join(root, lane));
  const candidates: Array<{ key: string; load: () => MetaSidecar | null }> = [];

  const localRoot = laneDir(REPORTS_DIR);
  if (fs.existsSync(localRoot)) {
    for (const category of fs.readdirSync(localRoot)) {
      const dir = path.join(localRoot, category);
      if (!fs.statSync(dir).isDirectory()) continue;
      for (const f of fs.readdirSync(dir)) {
        if (!f.endsWith(".meta.json")) continue;
        const p = path.join(dir, f);
        candidates.push({ key: sidecarSortKey(p), load: () => readJson<MetaSidecar | null>(p, null) });
      }
    }
  }

  for (const { name, runId } of listMetaArtifacts(lane, shard)) {
    candidates.push({ key: runIdSortKey(runId), load: () => downloadMetaArtifact(name, runId) });
  }

  candidates.sort((a, b) => (a.key < b.key ? 1 : -1));
  const seen = new Set<string>();
  let newestTriggered: MetaSidecar | null = null;
  let newestAnyStatus: MetaSidecar | null = null;
  for (const c of candidates) {
    if (seen.has(c.key)) continue;
    seen.add(c.key);
    try {
      const sidecar = c.load();
      if (!sidecar) continue;
      if ((sidecar.lane ?? "main") !== lane) continue;
      // Each shard runs its own networks and suites, so only its own runs compare.
      if ((sidecar.shard ?? "") !== shard) continue;
      // The primary is the pull request's shape. The nightly runs its own primary under a shard name of its
      // own, so a scheduled run of the primary predates it: only pushes and the rest compare.
      if (!shard && sidecar.category === "scheduled") continue;
      // Last-resort tier for lanes with no green history (e.g. a lane that
      // has been red since it was cut): the previous run of ANY status still
      // answers "what changed since last time".
      if (!newestAnyStatus) newestAnyStatus = sidecar;
      if (sidecar.status !== "pass") continue;
      if (BASELINE_CATEGORIES.has(sidecar.category ?? "")) return { sidecar, trusted: true, green: true };
      // Triggered/manual greens are second-choice baselines: one repo may be
      // pinned to a PR ref. Remember the newest as the fallback.
      if (!newestTriggered) newestTriggered = sidecar;
    } catch {
      continue;
    }
  }
  if (newestTriggered) return { sidecar: newestTriggered, trusted: false, green: true };
  if (newestAnyStatus) return { sidecar: newestAnyStatus, trusted: false, green: false };
  return null;
}

type CompareResult = {
  status: string;
  aheadBy: number;
  behindBy: number;
  commits: Array<{ sha: string; url: string; title: string; author: string }>;
};

function compareCommits(repository: string, oldSha: string, newSha: string): CompareResult | null {
  try {
    const raw = execFileSync(
      "gh",
      ["api", `repos/${repository}/compare/${oldSha}...${newSha}`],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 16 * 1024 * 1024 },
    );
    const parsed = JSON.parse(raw) as {
      status?: string;
      ahead_by?: number;
      behind_by?: number;
      commits?: Array<{
        sha: string;
        html_url: string;
        commit: { message: string; author?: { name?: string } };
        author?: { login?: string } | null;
      }>;
    };
    return {
      status: parsed.status ?? "unknown",
      aheadBy: parsed.ahead_by ?? parsed.commits?.length ?? 0,
      behindBy: parsed.behind_by ?? 0,
      commits: (parsed.commits ?? []).map((c) => ({
        sha: c.sha.slice(0, 7),
        url: c.html_url,
        title: trunc(c.commit.message.split("\n")[0], 100),
        author: c.author?.login ? `@${c.author.login}` : (c.commit.author?.name ?? "unknown"),
      })),
    };
  } catch {
    return null;
  }
}

function renderSiblingDrift(out: string[], lane: string, shard: string): void {
  const DRIFT_COMMIT_CAP = 15;
  out.push("## 🔎 Sibling changes since the last green run");
  out.push("");
  const found = findLastGreenSidecar(lane, shard);
  const scope = shard ? `this lane and shard (\`${shard}\`)` : "this lane";
  const baseline = found?.sidecar;
  if (!found || !baseline) {
    out.push(`_No prior run recorded for ${scope} — no baseline to compare against._`);
    out.push("");
    return;
  }
  const baselineLink = baseline.run_url ? `[#${baseline.run_id}](${baseline.run_url})` : `#${baseline.run_id}`;
  const drifted: string[] = [];
  for (const [repo, info] of Object.entries(meta.refs)) {
    const oldSha = baseline.refs[repo];
    const newSha = info.resolved_sha;
    if (!oldSha) {
      drifted.push(`### \`${repo}\` — no baseline ref (new sibling since the last green run)`);
      drifted.push("");
      continue;
    }
    if (oldSha === newSha) continue;
    // Sibling refs carry their repository; the harness's own entry is this repository.
    const repository = info.repository ?? ghRepo();
    const compareUrl = `https://github.com/${repository}/compare/${oldSha}...${newSha}`;
    const result = compareCommits(repository, oldSha, newSha);
    if (!result) {
      drifted.push(`### \`${repo}\` — refs differ ([compare](${compareUrl}))`);
      drifted.push("");
      drifted.push(`_Commit listing unavailable (API/auth) — inspect the compare link._`);
      drifted.push("");
      continue;
    }
    if (result.status === "behind") {
      drifted.push(
        `### \`${repo}\` — this run used a ref ${result.behindBy} commit(s) BEHIND the last green ` +
          `([compare](${compareUrl}))`,
      );
      drifted.push("");
      drifted.push("_Older code than the baseline — an override/pin, not new commits._");
      drifted.push("");
      continue;
    }
    const divergedNote = result.status === "diverged"
      ? ` — diverged, also ${result.behindBy} commit(s) behind the baseline`
      : "";
    drifted.push(
      `### \`${repo}\` — ${result.aheadBy} new commit(s)${divergedNote} ([compare](${compareUrl}))`,
    );
    drifted.push("");
    for (const c of result.commits.slice(-DRIFT_COMMIT_CAP)) {
      drifted.push(`- [\`${c.sha}\`](${c.url}) ${c.title} — ${c.author}`);
    }
    if (result.aheadBy > DRIFT_COMMIT_CAP) {
      drifted.push(`- _…and ${result.aheadBy - DRIFT_COMMIT_CAP} more — see the compare link._`);
    }
    drifted.push("");
  }
  if (drifted.length === 0) {
    out.push(
      `No repo refs changed since the last green run (${baselineLink}) — ` +
        "suspect environment or flakiness, not new commits.",
    );
    out.push("");
    return;
  }
  out.push(
    `Baseline: the ${found.green ? "last green" : "previous"} ${baseline.workflow} run of ${scope}, ${baselineLink}. ` +
      "Commits below landed after it and are the first suspects for the failure — " +
      "check them and loop in their authors.",
  );
  if (!found.green) {
    out.push("");
    out.push(
      `_Note: ${scope} has no green run on record — the baseline is the previous ` +
        "(itself failing) run, so the commits below are what changed since then; " +
        "the fault may predate them._",
    );
  } else if (!found.trusted) {
    const pinned = baseline.source_repo
      ? `its \`${baseline.source_repo}\` ref may be a PR branch, not trunk`
      : "one sibling's ref may be a PR branch, not trunk";
    out.push("");
    out.push(`_Note: the baseline is a sibling-triggered run — ${pinned}; interpret that repo's listing with care._`);
  }
  out.push("");
  out.push(...drifted);
}
