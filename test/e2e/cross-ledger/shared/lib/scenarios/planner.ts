/**
 * The planner: the bridge between the TypeScript preset/topology/network catalogs and
 * the shell stage orchestrators. A product exposes a short CLI entry point
 * (clpr/scripts/plan.ts) that hands its catalog to
 * `runPlanner`; the shell calls `npx tsx <product>/scripts/plan.ts <cmd> …` to
 * ask "which networks?", "how do I create besu2?", "which pairs and channels?",
 * "which suites?", "which of them run in parallel?", or to print a dry-run plan.
 * Keeping this logic in TS means it is unit-testable and the shell stays a thin
 * executor.
 *
 * The run is the presets `--scenarios` names (the default set without it), or, with E2E_PLAN naming a
 * plan file, the shard of it E2E_SHARD names (shared/lib/catalog/plan.ts): its networks, components,
 * instances, presets and suites, as the profile planner wrote them. The shell asks the same questions
 * either way.
 */

import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { PROFILES } from "#catalog/profiles.js";
import type { ScenarioInstance } from "#catalog/topologies.js";
import { ENUMERATE, PLAN_ENV, planShard, readPlanFile, SHARD_ENV, type PlanFile, type PlanShard } from "../catalog/plan.js";
import { mergeProvisioned } from "../state.js";
import { getNetworkDef } from "./networks.js";
import { provisionedRecord, requiredComponents, requiredNetworks, resolveSuitePaths, runInstances, selectPresets, wiredPairs } from "./resolve.js";
import { formatSchedule, scheduleSuites } from "./schedule.js";
import type { PresetDef, SuiteCatalog } from "./types.js";

// Suite paths are repo-relative. Resolve them against the repo root rather than
// the caller's cwd, so the existence check doesn't depend on where plan.ts runs.
const REPO_ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const suitePathExists = (file: string) => existsSync(resolve(REPO_ROOT, file));

type StartAt = "networks" | "components" | "deploy" | "init" | "connections" | "tests";
const STAGES: StartAt[] = ["networks", "components", "deploy", "init", "connections", "tests"];

interface Flags {
  scenarios?: string[];
  networks?: string[];
  startAt: StartAt;
  skipNetworks: boolean;
  skipComponents: boolean;
  stateFile?: string;
  /** Phases a run with no plan file runs although the `pr` profile leaves them out (`--include-phases`). */
  includePhases?: string[];
}

function camelToKebab(s: string): string {
  return s.replace(/([a-z0-9])([A-Z])/g, "$1-$2").toLowerCase();
}

function csv(value: string | undefined): string[] | undefined {
  if (!value) return undefined;
  const items = value.split(/[,\s]+/).filter(Boolean);
  return items.length ? items : undefined;
}

function parseFlags(argv: string[]): Flags {
  const f: Flags = { startAt: "networks", skipNetworks: false, skipComponents: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--scenarios" || a === "--only-scenarios") f.scenarios = csv(argv[++i]);
    else if (a === "--networks" || a === "--only") f.networks = csv(argv[++i]);
    else if (a === "--start-at") f.startAt = argv[++i] as StartAt;
    else if (a === "--skip-networks") f.skipNetworks = true;
    else if (a === "--skip-components") f.skipComponents = true;
    else if (a === "--state-file") f.stateFile = argv[++i];
    else if (a === "--include-phases") f.includePhases = csv(argv[++i]);
  }
  if (!STAGES.includes(f.startAt)) {
    throw new Error(`--start-at must be one of ${STAGES.join("|")} (got "${f.startAt}")`);
  }
  return f;
}

/** Kebab-flag string for a network's create-network script, e.g. "--release-name besu --chain-id 31337". */
export function createFlags(networkId: string): string {
  const def = getNetworkDef(networkId);
  return Object.entries(def.create.args)
    .map(([k, v]) => `--${camelToKebab(k)} ${v}`)
    .join(" ");
}

/**
 * The presets with the suites a run with no plan file leaves out removed: a run with no plan file runs what a pull
 * request would, so a suite placed in a phase the `pr` profile leaves out runs only when `includePhases` names that
 * phase. A plan file holds what its own profile includes.
 */
export function localPresets(presets: readonly PresetDef[], product: SuiteCatalog, includePhases: readonly string[] = []): PresetDef[] {
  const phases = new Set(product.testPhases.map((phase) => phase.id));
  for (const phase of includePhases) {
    if (!phases.has(phase)) throw new Error(`--include-phases: ${product.product} has no phase "${phase}" (it has ${[...phases].join(", ")})`);
  }
  const leftOut = new Set(PROFILES.pr.eligible.excludePhases.filter((phase) => !includePhases.includes(phase)));
  return presets.map((preset) => ({
    ...preset,
    suites: preset.suites?.filter((id) => !leftOut.has(product.suitePlacement[id]?.phase ?? "")),
  }));
}

function printPlan(product: SuiteCatalog, f: Flags): void {
  const scenarios = selectPresets(product.presets, f.scenarios);
  const networks = f.networks ?? requiredNetworks(scenarios);
  const run = runInstances(scenarios, { networks: f.networks, wiring: product.wiring });
  const startIdx = STAGES.indexOf(f.startAt);
  const runs = (stage: StartAt) =>
    STAGES.indexOf(stage) >= startIdx &&
    !(stage === "networks" && f.skipNetworks) &&
    !(stage === "components" && f.skipComponents);

  const lines: string[] = [];
  lines.push(`Product scenarios : ${scenarios.map((s) => s.id).join(", ") || "(none)"}`);
  lines.push(`Networks          : ${networks.join(", ") || "(none)"}`);
  lines.push(`Wiring            : ${run.instances.map((i) => i.id).join(", ") || "(none)"}`);
  for (const u of run.unwired) lines.push(`Not wired         : ${u.instance}: ${u.pair.join("↔")}: ${u.reason}`);
  lines.push(`Start at          : ${f.startAt}`);
  lines.push("Stages:");
  lines.push(`  1 networks    ${runs("networks") ? "RUN" : "skip"}${f.skipNetworks ? " (assert reachable)" : ""}`);
  lines.push(`  2 components  ${runs("components") ? "RUN" : "skip"}${f.skipComponents ? " (assume built)" : ""}`);
  for (const stage of ["deploy", "init", "connections", "tests"] as StartAt[]) {
    lines.push(`  ${STAGES.indexOf(stage) + 1} ${stage.padEnd(11)} ${runs(stage) ? "RUN (per scenario)" : "skip"}`);
  }
  const { gating, nonGating } = resolveSuitePaths(localPresets(scenarios, product, f.includePhases), product.suiteFiles, suitePathExists);
  lines.push("Suites (stage 6):");
  lines.push(`  gating      : ${gating.join(", ") || "(none)"}`);
  lines.push(`  non-gating  : ${nonGating.join(", ") || "(none)"}`);
  process.stdout.write(lines.join("\n") + "\n");
}

/** The shard of a plan file a run takes, and what the subcommands read of it. */
interface PlannedRun {
  file: string;
  plan: PlanFile;
  shard: PlanShard;
}

/** The plan file E2E_PLAN names, and the shard E2E_SHARD picks (or its only shard); none without one. */
function plannedRun(env: NodeJS.ProcessEnv): PlannedRun | undefined {
  const file = env[PLAN_ENV];
  if (!file || file === ENUMERATE) return undefined;
  const plan = readPlanFile(file);
  return { file, plan, shard: planShard(plan, file, env[SHARD_ENV] || undefined) };
}

const sameSet = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((x) => b.includes(x));

/**
 * Refuse a plan for another product, and a selection that disagrees with the plan's: --networks, or
 * --scenarios naming other presets than the shard's. CI passes --scenarios whenever the run selects
 * presets, and plans with the same ones, so those agree.
 */
function checkPlannedRun(run: PlannedRun, product: SuiteCatalog, f: Flags): void {
  if (run.plan.product !== undefined && run.plan.product !== product.product) {
    throw new Error(`${PLAN_ENV}=${run.file} plans ${run.plan.product}, not ${product.product}`);
  }
  if (f.networks) throw new Error(`--networks and ${PLAN_ENV} both select the run's networks: use one`);
  if (f.includePhases) throw new Error(`--include-phases and ${PLAN_ENV} both decide which phases run: the plan file holds what its profile includes`);
  if (f.scenarios && !sameSet(f.scenarios, run.shard.presets ?? [])) {
    throw new Error(
      `--scenarios ${f.scenarios.join(",")} and ${PLAN_ENV} select different runs: shard "${run.shard.id}" of ${run.file} runs ` +
        `${(run.shard.presets ?? []).join(",") || "no preset"}. Use one, or plan with the same --scenarios`,
    );
  }
}

/** A field of the shard, which a plan file from an older planner lacks. */
function field<K extends "instances" | "presets" | "suites">(run: PlannedRun, key: K): NonNullable<PlanShard[K]> {
  const value = run.shard[key];
  if (value === undefined) throw new Error(`${PLAN_ENV}=${run.file}: shard "${run.shard.id}" has no ${key}. Plan it again with this planner`);
  return value as NonNullable<PlanShard[K]>;
}

/** The shard's scenario instances, as the wiring and the state store take them. */
function shardInstances(run: PlannedRun, product: SuiteCatalog): ScenarioInstance[] {
  return field(run, "instances").map((i) => ({ ...i, product: product.product, connections: i.connections as ScenarioInstance["connections"] }));
}

/** The shard's suites as vitest targets, gating and non-gating, checked as the presets' are. */
function shardSuitePaths(run: PlannedRun, product: SuiteCatalog): { gating: string[]; nonGating: string[] } {
  const suites = field(run, "suites");
  const id = `${PLAN_ENV} shard ${run.shard.id}`;
  const as = (ids: string[], gating: boolean): PresetDef => ({ id, product: product.product, networks: [], suites: ids, gating });
  return resolveSuitePaths([as(suites.gating, true), as(suites.nonGating, false)], product.suiteFiles, suitePathExists);
}

function printPlannedRun(run: PlannedRun, product: SuiteCatalog, f: Flags): void {
  const { gating, nonGating } = shardSuitePaths(run, product);
  const startIdx = STAGES.indexOf(f.startAt);
  const lines = [
    `Plan              : ${run.file}, profile ${run.plan.profile}, shard ${run.shard.id}${run.shard.reason ? ` (${run.shard.reason})` : ""}`,
    `Product scenarios : ${field(run, "presets").join(", ") || "(none)"}`,
    `Networks          : ${run.shard.networks.join(", ") || "(none)"}`,
    `Wiring            : ${field(run, "instances").map((i) => i.id).join(", ") || "(none)"}`,
    `Start at          : ${f.startAt}`,
    "Stages:",
    ...STAGES.map((stage, i) => {
      const skipped = (stage === "networks" && f.skipNetworks) || (stage === "components" && f.skipComponents);
      return `  ${i + 1} ${stage.padEnd(11)} ${i >= startIdx && !skipped ? "RUN" : "skip"}`;
    }),
    "Suites (stage 6):",
    `  gating      : ${gating.join(", ") || "(none)"}`,
    `  non-gating  : ${nonGating.join(", ") || "(none)"}`,
  ];
  process.stdout.write(lines.join("\n") + "\n");
}

/** Answer a subcommand from the plan's shard; false for a subcommand that doesn't depend on the run. */
function runPlanned(run: PlannedRun, product: SuiteCatalog, cmd: string | undefined, rest: string[], f: Flags): boolean {
  const lines = (items: readonly string[]) => process.stdout.write(items.join("\n") + (items.length ? "\n" : ""));
  switch (cmd) {
    case "networks":
      lines(run.shard.networks);
      return true;
    case "components":
      lines(Object.keys(run.shard.components ?? {}));
      return true;
    case "wiring": {
      const pairs = wiredPairs(shardInstances(run, product), product.wiring, run.shard.networks);
      lines([
        ...(product.wiring?.describe(pairs, run.shard.networks) ?? []),
        ...(product.networkWiring?.(run.shard.networks, Object.keys(run.shard.components ?? {})) ?? []),
      ]);
      return true;
    }
    case "scenario-ids":
      lines(field(run, "presets"));
      return true;
    case "suites": {
      const { gating, nonGating } = shardSuitePaths(run, product);
      lines(rest.includes("--non-gating") ? nonGating : gating);
      return true;
    }
    case "print-plan":
      printPlannedRun(run, product, f);
      return true;
    case "record-provisioned": {
      if (!f.stateFile) throw new Error("record-provisioned needs --state-file <file>");
      const record = provisionedRecord({ instances: shardInstances(run, product), unwired: [], pairs: [] });
      mergeProvisioned(f.stateFile, record);
      process.stdout.write(`Recorded as provisioned: ${Object.keys(record).join(", ") || "(none)"}\n`);
      return true;
    }
    default:
      return false;
  }
}

/**
 * Run one planner subcommand. Output goes to stdout, one item per line where
 * the shell consumes a list.
 */
export function runPlanner(product: SuiteCatalog, argv: string[], env: NodeJS.ProcessEnv = process.env): void {
  const { presets: catalog, suiteFiles } = product;
  const [cmd, ...rest] = argv;
  const f = parseFlags(rest);
  if (!["create-script", "create-flags", "schedule"].includes(cmd ?? "")) {
    const run = plannedRun(env);
    if (run) {
      checkPlannedRun(run, product, f);
      if (runPlanned(run, product, cmd, rest, f)) return;
    }
  }
  const scenarios = () => selectPresets(catalog, f.scenarios);
  const run = () => runInstances(scenarios(), { networks: f.networks, wiring: product.wiring });

  switch (cmd) {
    case "networks": {
      const networks = f.networks ?? requiredNetworks(scenarios());
      process.stdout.write(networks.join("\n") + (networks.length ? "\n" : ""));
      return;
    }
    case "create-script": {
      process.stdout.write(getNetworkDef(rest[0]).create.script + "\n");
      return;
    }
    case "create-flags": {
      process.stdout.write(createFlags(rest[0]) + "\n");
      return;
    }
    case "components": {
      // Optional stage-3 extras the presets declare. The deploy stage gates optional work on
      // this so a run only builds what its presets declare (none for the CLPR presets).
      const components = requiredComponents(scenarios());
      process.stdout.write(components.join("\n") + (components.length ? "\n" : ""));
      return;
    }
    case "wiring": {
      // The pairs the run wires on the wiring primitives and the channels its instances name, in
      // the product's own line format (stages 3–5 and the relay scripts read them).
      const r = run();
      const networks = f.networks ?? requiredNetworks(scenarios());
      const lines = [
        ...(product.wiring?.describe(r.pairs, networks) ?? []),
        ...(product.networkWiring?.(networks, requiredComponents(scenarios())) ?? []),
      ];
      process.stdout.write(lines.join("\n") + (lines.length ? "\n" : ""));
      return;
    }
    case "scenario-ids": {
      const ids = scenarios().map((s) => s.id);
      process.stdout.write(ids.join("\n") + (ids.length ? "\n" : ""));
      return;
    }
    case "suites": {
      // Throws (→ plan.ts exits 1) on any suite id that doesn't resolve to a real
      // file, so the runners never get a list that quietly omits one.
      const { gating, nonGating } = resolveSuitePaths(localPresets(scenarios(), product, f.includePhases), suiteFiles, suitePathExists);
      const files = rest.includes("--non-gating") ? nonGating : gating;
      process.stdout.write(files.join("\n") + (files.length ? "\n" : ""));
      return;
    }
    case "schedule": {
      // The given vitest targets (the runner's gating list, in planner order) as phases of concurrent
      // tracks; throws on any file without a declared placement.
      process.stdout.write(formatSchedule(scheduleSuites(rest, product)));
      return;
    }
    case "print-plan": {
      printPlan(product, f);
      return;
    }
    case "record-provisioned": {
      // The scenario instances a setup run provisions, kept in the state store: the test runtime
      // binds cases to them when no plan is given (shared/lib/catalog/runtime.ts).
      if (!f.stateFile) throw new Error("record-provisioned needs --state-file <file>");
      const record = provisionedRecord(run());
      mergeProvisioned(f.stateFile, record);
      process.stdout.write(`Recorded as provisioned: ${Object.keys(record).join(", ") || "(none)"}\n`);
      return;
    }
    default:
      throw new Error(
        `Unknown planner command "${cmd ?? ""}". ` +
          `Use: networks | components | wiring | create-script <id> | create-flags <id> | scenario-ids | suites [--non-gating] [--include-phases <phases>] | schedule <file>... | print-plan | record-provisioned --state-file <file>`,
      );
  }
}
