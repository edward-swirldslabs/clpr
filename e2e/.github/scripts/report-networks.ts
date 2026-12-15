/**
 * The networks each suite's tests exercised, for a shard's report (generate-report.ts) and for the whole run
 * across its shards (summarize-shard-networks.ts): the "Networks exercised" and "Suite routes" sections.
 *
 * Reads a shard's tests dir: <suite>.json (vitest's JSON reporter), <suite>.exit and network-touches.jsonl
 * (shared/lib/network-touches.ts). Only node builtins: this file travels to lanes whose harness may lack the rest.
 */

import * as fs from "node:fs";
import * as path from "node:path";

export type TestResult = {
  // vitest JSON reporter shape (subset). We tolerate older/newer reporter shapes.
  numTotalTests?: number;
  numPassedTests?: number;
  numFailedTests?: number;
  numPendingTests?: number;
  testResults?: Array<{
    name: string;
    status?: string;
    // A file-level failure (a hook, a global setup, an import error), outside any test case.
    message?: string;
    assertionResults?: Array<{
      title: string;
      fullName?: string;
      status: string;
      failureMessages?: string[];
      duration?: number;
      ancestorTitles?: string[];
    }>;
  }>;
};

type Assertion = NonNullable<NonNullable<TestResult["testResults"]>[number]["assertionResults"]>[number];

export function statusIcon(s: "passed" | "failed" | "skipped" | "flaky"): string {
  return { passed: "✅", failed: "❌", skipped: "⊘", flaky: "⚠️" }[s];
}

// A suite whose every case was skipped (opt-in, or its scenario not provisioned) ran nothing: that is
// not a pass. The exit code alone decides a failure, since a failing hook leaves its cases skipped.
export function suiteStatus(exit: number, r: TestResult): "passed" | "failed" | "skipped" {
  if (exit !== 0) return "failed";
  const ran = (r.numPassedTests ?? 0) + (r.numFailedTests ?? 0);
  return (r.numTotalTests ?? 0) > 0 && ran === 0 ? "skipped" : "passed";
}

// ── A shard's suites ──────────────────────────────────────────────────────

/** Non-gating suites, reported apart and left out of the verdict. */
export const isKnownIssueSuite = (name: string) => name.startsWith("known-issue-");

/**
 * The suites a tests dir holds: one <suite>.exit each, written by the product's test runner (run-clpr-tests.sh,
 * through run_reported). A test file is named after its basename without .test.ts (pingpong.exit); the unit
 * specs are `unit`.
 */
export function suiteNamesIn(testsDir: string): string[] {
  return fs.existsSync(testsDir)
    ? fs.readdirSync(testsDir).filter((f) => f.endsWith(".exit")).map((f) => f.replace(/\.exit$/, "")).sort()
    : [];
}

function readJson<T>(file: string, fallback: T): T {
  if (!fs.existsSync(file)) return fallback;
  return JSON.parse(fs.readFileSync(file, "utf8")) as T;
}

/** Each suite's exit code and JSON report: a suite with no report (it stopped before its tests) gets `{}`. */
export function loadSuites(testsDir: string, names: string[]): { results: Record<string, TestResult>; exits: Record<string, number> } {
  const results: Record<string, TestResult> = {};
  const exits: Record<string, number> = {};
  for (const name of names) {
    exits[name] = parseInt(fs.readFileSync(path.join(testsDir, `${name}.exit`), "utf8").trim(), 10);
    results[name] = readJson<TestResult>(path.join(testsDir, `${name}.json`), {});
  }
  return { results, exits };
}

/** One shard's gating suites and what their tests reached. */
export interface ShardTests {
  /** The shard's id; none in a shard's own report, which shows no Shard column. */
  shard?: string;
  suites: string[];
  results: Record<string, TestResult>;
  exits: Record<string, number>;
  reach: TestReach;
}

/** The gating suites of the tests dir `testsDir`, and what their tests reached. */
export function readShardTests(testsDir: string, shard?: string): ShardTests {
  const suites = suiteNamesIn(testsDir).filter((n) => !isKnownIssueSuite(n));
  return { shard, suites, ...loadSuites(testsDir, suites), reach: readTestReach(testsDir) };
}

// ── What each test reached ────────────────────────────────────────────────

/** A test registered by bindCases (shared/lib/catalog/runtime.ts): its area, its binding and its title. */
export interface BoundTest {
  area: string;
  roles: Record<string, string>;
  title: string;
  /** Its case IDs: the title up to " — ". */
  ids: string;
  status: "passed" | "failed" | "skipped";
}

// bindCases' describe: `[<area>] {<role>=<network> …}`. A test outside one (a spec) is bound to no network.
const BINDING_DESCRIBE = /^\[([^\]]+)\] \{([^}]*)\}$/;

export function boundTest(a: Assertion): BoundTest | undefined {
  const m = BINDING_DESCRIBE.exec(a.ancestorTitles?.[0] ?? "");
  if (!m) return undefined;
  const roles = Object.fromEntries(m[2].trim().split(/\s+/).filter(Boolean).map((kv) => {
    const i = kv.indexOf("=");
    return [kv.slice(0, i), kv.slice(i + 1)];
  }));
  const status = a.status === "passed" ? "passed" : a.status === "failed" ? "failed" : "skipped";
  return { area: m[1], roles, title: a.title, ids: a.title.split(" — ")[0], status };
}

export function boundTests(r: TestResult): BoundTest[] {
  return (r.testResults ?? []).flatMap((f) => (f.assertionResults ?? []).map(boundTest)).filter((t): t is BoundTest => t !== undefined);
}

export function rolesKey(roles: Record<string, string>): string {
  return Object.keys(roles).sort().map((k) => `${k}=${roles[k]}`).join(" ");
}

/** `besu1 → hiero1` for a source/destination binding, `closer=besu1, peer=hiero1` otherwise. */
export function routeLabel(roles: Record<string, string>): string {
  const keys = Object.keys(roles).sort();
  if (keys.length === 2 && keys[0] === "destination" && keys[1] === "source") {
    return `${roles.source} → ${roles.destination}`;
  }
  return keys.map((k) => `${k}=${roles[k]}`).join(", ") || "—";
}

export function networksText(networks: readonly string[]): string {
  return networks.join(", ") || "none";
}

/** Where each test's networks come from: what it reached, recorded while it ran, or else its binding. */
export interface TestReach {
  /** Column and line label: "reached" or "bound to". */
  label: "reached" | "bound to";
  /** The report's sentence on where the networks come from. */
  source: string;
  networksOf(test: BoundTest): string[];
  /** The requests and yahcli commands of the test that matched no network: the networks may miss what they reached. */
  unmatchedOf(test: BoundTest): string[];
}

const testKey = (t: { area: string; roles: Record<string, string>; title: string }) => `${t.area}|${rolesKey(t.roles)}|${t.title}`;

// The test process records what each test reached (shared/lib/network-touches.ts), and creates the file as soon as
// it loads. A run from a harness without that record has no file: its tests' networks are then the ones their roles
// were bound to, and the report says so.
export function readTestReach(testsDir: string): TestReach {
  const file = path.join(testsDir, "network-touches.jsonl");
  if (!fs.existsSync(file)) {
    return {
      label: "bound to",
      source: "This run didn't record what its tests reached, so these are the networks each test's roles were bound to: a test may have called fewer networks, or others.",
      networksOf: (t) => [...new Set(Object.values(t.roles))].sort(),
      unmatchedOf: () => [],
    };
  }
  const networks = new Map<string, Set<string>>();
  const unmatched = new Map<string, Set<string>>();
  for (const line of fs.readFileSync(file, "utf8").split("\n").filter(Boolean)) {
    const t = JSON.parse(line) as { area: string; roles: Record<string, string>; title?: string; network?: string; outside?: string; via?: string };
    if (!t.title) throw new Error(`network-touches.jsonl: a record with no test title (${line}): it comes from an older harness than this report`);
    const key = testKey({ area: t.area, roles: t.roles, title: t.title });
    const add = (into: Map<string, Set<string>>, value: string) => into.set(key, (into.get(key) ?? new Set()).add(value));
    if (t.network !== undefined) add(networks, t.network);
    // kubectl on a relay or the cluster reaches no network, and the record keeps it; the summary leaves it out.
    else if (t.via !== "kubectl") add(unmatched, t.outside!);
  }
  return {
    label: "reached",
    source:
      "Reached: what each test reached while it ran, recorded by the test process: every HTTP and gRPC request it made, " +
      "from any code it loaded, matched to a network by endpoint; every yahcli and kubectl command it ran, matched by yahcli's " +
      "network or the pods and services kubectl named. " +
      "Traffic relays make on their own is not a test's.",
    networksOf: (t) => [...(networks.get(testKey(t)) ?? [])].sort(),
    unmatchedOf: (t) => [...(unmatched.get(testKey(t)) ?? [])].sort(),
  };
}

/**
 * The one reach the shards' tests share: every shard with a test that ran recorded what it reached, or none did.
 * Shards check out the same harness, so a mix means a broken record, and the report refuses it.
 */
function sharedReach(shards: readonly ShardTests[]): TestReach | undefined {
  const ran = shards.filter((s) => s.suites.some((name) => boundTests(s.results[name]).some((t) => t.status !== "skipped")));
  const labels = new Set(ran.map((s) => s.reach.label));
  if (labels.size > 1) {
    const which = (label: string) => ran.filter((s) => s.reach.label === label).map((s) => s.shard ?? "?").join(", ");
    throw new Error(`the shards disagree on what their record holds: ${which("reached")} recorded what their tests reached, ${which("bound to")} didn't`);
  }
  return ran[0]?.reach;
}

/** A section's heading: its title, and its markdown level (2 for `##`). */
export interface Heading {
  title: string;
  level: number;
}

const headingLine = (h: Heading, below = 0) => `${"#".repeat(h.level + below)} ${h.title}`;

// ── Networks exercised ────────────────────────────────────────────────────

/** Per key, the suites with a test under it that failed, and those whose tests under it all passed. */
type SuitesByKey = Map<string, { passed: Set<string>; failed: Set<string> }>;

function addSuite(index: SuitesByKey, key: string, suite: string, status: "passed" | "failed"): void {
  const entry = index.get(key) ?? { passed: new Set<string>(), failed: new Set<string>() };
  entry[status].add(suite);
  index.set(key, entry);
}

function renderSuitesByKey(lines: string[], header: string, index: SuitesByKey): void {
  lines.push(`| ${header} | ✅ Passed suites | ❌ Failed suites |`);
  lines.push("|---|---|---|");
  for (const key of [...index.keys()].sort()) {
    const { passed, failed } = index.get(key)!;
    const list = (suites: Iterable<string>) => [...suites].sort().join(", ") || "—";
    lines.push(`| ${key} | ${list([...passed].filter((s) => !failed.has(s)))} | ${list(failed)} |`);
  }
  lines.push("");
}

/**
 * The suites indexed by each network their tests reached, and by each set of networks one test reached, over every
 * shard: a suite that ran in several shards is under ❌ for a network where one of its tests failed in any of them.
 * Nothing when no bound test ran.
 */
export function renderNetworksExercised(lines: string[], heading: Heading, shards: readonly ShardTests[]): void {
  const reach = sharedReach(shards);
  if (!reach) return;
  const byNetwork: SuitesByKey = new Map();
  const byCombination: SuitesByKey = new Map();
  for (const shard of shards) {
    for (const name of shard.suites) {
      for (const test of boundTests(shard.results[name])) {
        if (test.status === "skipped") continue;
        const networks = shard.reach.networksOf(test);
        for (const n of networks) addSuite(byNetwork, n, name, test.status);
        addSuite(byCombination, networks.join(" + ") || "none", name, test.status);
      }
    }
  }
  lines.push(headingLine(heading));
  lines.push("");
  lines.push(reach.source);
  lines.push("");
  const relation = reach.label === "reached" ? "that reached" : "bound to";
  lines.push(`A suite is under ✅ where all of its tests ${relation} the networks passed, and under ❌ where one of them failed. Skipped tests ran nothing and count nowhere.`);
  lines.push("");
  lines.push(`**By network**: the suites with a test ${relation} the network.`);
  lines.push("");
  renderSuitesByKey(lines, "Network", byNetwork);
  lines.push(`**By combination**: the suites with a test ${relation} exactly these networks.`);
  lines.push("");
  renderSuitesByKey(lines, "Networks", byCombination);
}

// ── Suite routes ──────────────────────────────────────────────────────────

/** `2 failed, 5 passed`: the counts that aren't zero. */
function resultText(counts: { failed: number; passed: number; skipped: number }): string {
  return (["failed", "passed", "skipped"] as const)
    .filter((s) => counts[s] > 0)
    .map((s) => `${counts[s]} ${s}`)
    .join(", ");
}

const escapeCell = (text: string) => text.replace(/\|/g, "\\|");

/**
 * One row per suite, shard, route and set of networks its tests there reached: which tests, and how they did.
 * The Shard column only when the shards have ids (the run across its shards). Nothing when no suite ran.
 */
export function renderSuiteRoutes(lines: string[], heading: Heading, shards: readonly ShardTests[]): void {
  const suiteNames = [...new Set(shards.flatMap((s) => s.suites))].sort();
  if (suiteNames.length === 0) return;
  const withShard = shards.some((s) => s.shard !== undefined);
  const shardCell = (s: ShardTests) => (withShard ? ` \`${s.shard}\` |` : "");
  const reachedHeader = (sharedReach(shards) ?? shards[0].reach).label === "bound to" ? "Bound to" : "Reached";
  lines.push(headingLine(heading));
  lines.push("");
  lines.push("A route is a binding of a test's roles to networks; each test runs once per route. The Tests column marks each failed (❌) and skipped (⊘) test.");
  lines.push("");
  lines.push(`| Suite |${withShard ? " Shard |" : ""} Route | ${reachedHeader} | Tests | Result | Status |`);
  lines.push(`|---|${withShard ? "---|" : ""}---|---|---|---|:---:|`);
  const unmatchedRows: string[] = [];
  for (const name of suiteNames) {
    for (const shard of shards.filter((s) => s.suites.includes(name))) {
      const r = shard.results[name];
      const tests = boundTests(r);
      if (tests.length === 0) {
        const passed = r.numPassedTests ?? 0;
        const failed = r.numFailedTests ?? 0;
        const result = r.numTotalTests === undefined ? "no test report" : resultText({ failed, passed, skipped: (r.numTotalTests ?? 0) - passed - failed });
        lines.push(`| ${name} |${shardCell(shard)} — | not bound to networks | — | ${result} | ${statusIcon(suiteStatus(shard.exits[name], r))} |`);
        continue;
      }
      const rows = new Map<string, { route: string; networks: string; tests: BoundTest[] }>();
      for (const t of tests) {
        const networks = t.status === "skipped" ? "— (skipped)" : networksText(shard.reach.networksOf(t));
        const key = `${rolesKey(t.roles)}|${networks}`;
        const row = rows.get(key) ?? { route: routeLabel(t.roles), networks, tests: [] };
        row.tests.push(t);
        rows.set(key, row);
        for (const o of shard.reach.unmatchedOf(t)) unmatchedRows.push(`| ${name} |${shardCell(shard)} ${routeLabel(t.roles)} | ${t.ids} | \`${escapeCell(o)}\` |`);
      }
      for (const row of rows.values()) {
        const count = (s: BoundTest["status"]) => row.tests.filter((t) => t.status === s).length;
        const result = resultText({ failed: count("failed"), passed: count("passed"), skipped: count("skipped") });
        const status = count("failed") > 0 ? "failed" : count("passed") > 0 ? "passed" : "skipped";
        const testIds = row.tests.map((t) => (t.status === "passed" ? t.ids : `${statusIcon(t.status)} ${t.ids}`)).join(", ");
        lines.push(`| ${name} |${shardCell(shard)} ${row.route} | ${row.networks} | ${testIds} | ${result} | ${statusIcon(status)} |`);
      }
    }
  }
  lines.push("");
  if (unmatchedRows.length > 0) {
    lines.push(headingLine({ title: "⚠️ Reached something no network claims", level: heading.level }, 1));
    lines.push("");
    lines.push(
      "These requests and yahcli commands matched no catalog network's endpoint: if one of them is a network's, the tables above miss it. " +
        "Map it to its network in `shared/lib/network-endpoints.ts`.",
    );
    lines.push("");
    lines.push(`| Suite |${withShard ? " Shard |" : ""} Route | Test | Reached |`);
    lines.push(`|---|${withShard ? "---|" : ""}---|---|---|`);
    lines.push(...unmatchedRows);
    lines.push("");
  }
}

/** One line for a failed suite: the routes it failed on and the ones it passed on. */
export function routeFailureSummary(r: TestResult): string | undefined {
  const byRoute = new Map<string, BoundTest[]>();
  for (const t of boundTests(r)) byRoute.set(rolesKey(t.roles), [...(byRoute.get(rolesKey(t.roles)) ?? []), t]);
  const routes = [...byRoute.values()];
  const failed = routes.filter((tests) => tests.some((t) => t.status === "failed"));
  if (failed.length === 0) return undefined;
  const failedText = failed
    .map((tests) => `${routeLabel(tests[0].roles)} (${tests.filter((t) => t.status === "failed").length} of its ${tests.length} tests failed)`)
    .join(", ");
  const passed = routes.filter((tests) => !failed.includes(tests) && tests.some((t) => t.status === "passed"));
  const scope = failed.length === routes.length ? "every route" : `${failed.length} of ${routes.length} routes`;
  const passedText = passed.length > 0 ? ` Passed on: ${passed.map((tests) => routeLabel(tests[0].roles)).join(", ")}.` : "";
  return `Failed on ${scope}: ${failedText}.${passedText}`;
}
