/**
 * Plans as the test runtime reads them: the (case, binding) executions a run holds, grouped by binding.
 *
 * A plan comes from one of three places:
 *   - a plan file (E2E_PLAN=<path>), which the planner writes: the executions of one of its shards;
 *   - the local plan, when no plan file is given: every binding of every case on the scenario
 *     instances setup recorded as provisioned (shared/lib/state.ts), on networks a handle
 *     implementation can reach, with the cases' scheduling requirements held, as a PR plan holds them;
 *   - the enumeration (E2E_PLAN=enumerate): one placeholder binding per case, so that collecting a
 *     file's tests lists every case it registers, with no environment at all.
 */

import * as fs from "node:fs";
import { z } from "zod";
import { getNetworkDef } from "#catalog/networks.js";
import type { ProvisionedState } from "../state.js";
import { nodeFacts, type FactSet } from "./facts.js";
import { bindingWith, closeBuildsOn } from "./builds-on.js";
import { missingHandles } from "./handles.js";
import { toCapabilities } from "./instances.js";
import { signature } from "./inventory.js";
import { bindingKey, matchCase, type ScenarioCapabilities } from "./match.js";
import { withSchedule, type AreaFile, type TestCase } from "./parse.js";

/** Points a run at a plan file, or at the enumeration. */
export const PLAN_ENV = "E2E_PLAN";
/** The shard of a several-shard plan file a run takes. */
export const SHARD_ENV = "E2E_SHARD";
/** E2E_PLAN's value for the enumeration. */
export const ENUMERATE = "enumerate";

/**
 * Whether this run only lists the tests (E2E_PLAN=enumerate) and runs nothing. A `describe` gated on an
 * opt-in or on the environment leaves the gate open here, so that every test it registers is listed.
 */
export function enumerating(env: NodeJS.ProcessEnv = process.env): boolean {
  return env[PLAN_ENV] === ENUMERATE;
}

/** The network every role of a placeholder binding is bound to. */
export const PLACEHOLDER = "?";

const ExecutionSchema = z.strictObject({
  product: z.string().min(1),
  case: z.string().min(1),
  /** Role → network id. */
  roles: z.record(z.string(), z.string()),
  verdict: z.enum(["compatible", "probe"]),
  /** Why the planner chose it. */
  reason: z.string().optional(),
});

/** A connection of a scenario instance (catalog/topologies.ts, ConnectionSpec). */
const ConnectionSchema = z.strictObject({
  name: z.string().min(1),
  endpoints: z.tuple([z.string(), z.string()]),
  topology: z.string().min(1),
});

/** A scenario instance a shard wires (catalog/topologies.ts, ScenarioInstance). */
const InstanceSchema = z.strictObject({
  id: z.string().min(1),
  /** The template that produced it, or "curated". */
  template: z.string().min(1),
  networks: z.array(z.string()),
  connections: z.array(ConnectionSchema),
  /** Component → the networks of the instance it is installed on. */
  components: z.record(z.string(), z.array(z.string())),
});

/** A shard's stage-6 suites, by suite id, in run order. */
const SuitesSchema = z.strictObject({ gating: z.array(z.string()), nonGating: z.array(z.string()) });

const ShardSchema = z.strictObject({
  id: z.string().min(1),
  /** Why the profile runs it. */
  reason: z.string().optional(),
  networks: z.array(z.string()),
  /** Component → the networks the shard installs it on. */
  components: z.record(z.string(), z.array(z.string())).optional(),
  /** The scenario instances it wires. */
  instances: z.array(InstanceSchema).optional(),
  /** The presets whose networks and suites it runs: the run's presets for the primary and full shards, none for a network shard. */
  presets: z.array(z.string()).optional(),
  /**
   * The shard whose speed shards it is one of (catalog/profiles.ts, SpeedShard), the one that kept that
   * shard's id included: that shard passes only when each of them does.
   */
  speedOf: z.string().min(1).optional(),
  /** What stage 6 runs in it. */
  suites: SuitesSchema.optional(),
  executions: z.array(ExecutionSchema),
});

/** A case the profile asks for that runs in none of the plan's shards, and why. */
const UnrunnableSchema = z.strictObject({ product: z.string().min(1), case: z.string().min(1), reason: z.string() });

/** A focused value no shard of the plan provides: no e2e path exercises it (planner.ts, UnsatisfiableValue). */
const UnsatisfiableSchema = z.strictObject({ value: z.string().min(1), from: z.array(z.string().min(1)).min(1), reason: z.string().min(1) });

/** A plan file: what the planner writes, and what E2E_PLAN points a run at. */
export const PlanFileSchema = z
  .strictObject({
    version: z.literal(1),
    profile: z.string().min(1),
    /** The product it plans. */
    product: z.string().min(1).optional(),
    /** Why it holds no shard: the change under test affects nothing the product runs. */
    skipped: z.string().min(1).optional(),
    shards: z.array(ShardSchema),
    unrunnable: z.array(UnrunnableSchema).optional(),
    /** Set when the run has a focus (--focus, or a sibling's change): the values it focuses on that no shard provides. */
    unsatisfiable: z.array(UnsatisfiableSchema).optional(),
  })
  .refine((plan) => plan.shards.length > 0 || plan.skipped !== undefined, {
    message: "a plan holds a shard, or says why it is skipped",
    path: ["shards"],
  });

export type PlanFile = z.infer<typeof PlanFileSchema>;
export type PlanShard = z.infer<typeof ShardSchema>;
export type PlanInstance = z.infer<typeof InstanceSchema>;
export type PlanSuites = z.infer<typeof SuitesSchema>;
export type Execution = Omit<z.infer<typeof ExecutionSchema>, "reason">;

/** What the runtime asks of a plan. */
export interface ActivePlan {
  source: "file" | "local" | "enumerate";
  /** The plan's executions of the area's cases. */
  executions(area: AreaFile): Execution[];
  /** A network's facts, with the components the plan installs on it. */
  factsOf(network: string): FactSet;
}

/** A plan file, read and checked. */
export function readPlanFile(file: string): PlanFile {
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (e) {
    throw new Error(`[catalog] ${PLAN_ENV}=${file}: not a readable JSON plan file: ${(e as Error).message}`);
  }
  const parsed = PlanFileSchema.safeParse(raw);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join(".") || "(top level)"}: ${i.message}`);
    throw new Error(`[catalog] ${PLAN_ENV}=${file} is not a plan file:\n  ${issues.join("\n  ")}`);
  }
  return parsed.data;
}

/** The shard of `plan` (read from `file`) a run takes: the one `shard` names, or its only shard. */
export function planShard(plan: PlanFile, file: string, shard?: string): PlanShard {
  if (plan.skipped !== undefined) throw new Error(`[catalog] ${PLAN_ENV}=${file} runs nothing: ${plan.skipped}`);
  const ids = plan.shards.map((s) => s.id).join(", ");
  if (shard !== undefined) {
    const found = plan.shards.find((s) => s.id === shard);
    if (!found) throw new Error(`[catalog] ${PLAN_ENV}=${file} has no shard "${shard}" (${SHARD_ENV}); its shards: ${ids}`);
    return found;
  }
  if (plan.shards.length > 1) throw new Error(`[catalog] ${PLAN_ENV}=${file} has several shards (${ids}): set ${SHARD_ENV} to the one this run takes`);
  return plan.shards[0];
}

/** The shard of a plan file a run takes: the one `shard` names, or the file's only shard. */
export function readPlanShard(file: string, shard?: string): PlanShard {
  return planShard(readPlanFile(file), file, shard);
}

/** A plan file's shard as the runtime reads it. */
export function filePlan(shard: PlanShard): ActivePlan {
  return {
    source: "file",
    executions(area) {
      const ids = new Set(area.cases.map((c) => c.id));
      return shard.executions
        .filter((e) => e.product === area.product && ids.has(e.case))
        .map(({ product, case: id, roles, verdict }) => ({ product, case: id, roles, verdict }));
    },
    factsOf(network) {
      return nodeFacts(getNetworkDef(network));
    },
  };
}

/** What a set of scenarios provides, each network's facts merged across them. */
function mergedFacts(scenarios: readonly ScenarioCapabilities[]): (network: string) => FactSet {
  return (network) => {
    const held = scenarios.map((s) => s.networks[network]).filter((f): f is FactSet => f !== undefined);
    if (held.length === 0) return nodeFacts(getNetworkDef(network));
    return held[0];
  };
}

/** An execution's identity: the case and its binding. */
const executionKey = (e: Pick<Execution, "case" | "roles">) => `${e.case} ${bindingKey(e.roles)}`;

export { bindingKey };

/**
 * Every binding of every case of `area` on `scenarios` whose roles a handle implementation can
 * reach, once each, and one of each set of equivalent ones (equal signatures, inventory.ts): a binding
 * found in several scenarios counts once, and of equivalent bindings the first found is kept, each
 * compatible over probe. The cases' scheduling requirements (`schedule:`) hold, as they do on a PR plan,
 * so a local run on the networks a PR runs on runs what that PR runs. A case runs on each of its bindings
 * with the cases it builds on (`buildsOn`, builds-on.ts).
 */
export function localExecutions(area: AreaFile, scenarios: readonly ScenarioCapabilities[]): Execution[] {
  const found = new Map<string, Execution>();
  for (const c of area.cases) {
    /** Signature → the key of the execution kept for it. */
    const kept = new Map<string, string>();
    for (const s of scenarios) {
      for (const b of matchCase(withSchedule(c), s)) {
        if (missingHandles(c.roles, b.roles, (network) => s.networks[network]).length > 0) continue;
        const execution: Execution = { product: area.product, case: c.id, roles: b.roles, verdict: b.verdict };
        const key = executionKey(execution);
        const seen = found.get(key);
        if (seen) {
          if (execution.verdict === "compatible") seen.verdict = "compatible";
          continue;
        }
        const sig = signature(c, s, b);
        const equivalent = kept.get(sig);
        if (equivalent !== undefined) {
          if (execution.verdict !== "compatible" || found.get(equivalent)!.verdict === "compatible") continue;
          found.delete(equivalent);
        }
        kept.set(sig, key);
        found.set(key, execution);
      }
    }
  }
  const cases = new Map(area.cases.map((c) => [c.id, c]));
  return closeBuildsOn([...found.values()], {
    caseOf: (e) => cases.get(e.case)!,
    rolesOf: (e) => e.roles,
    caseIn: (_later, id) => cases.get(id),
    add(earlier, of) {
      let added: Execution | undefined;
      for (const s of scenarios) {
        const b = bindingWith(earlier, s, of.roles, { scheduling: true, probes: true });
        if (!b || added?.verdict === "compatible") continue;
        added = { product: area.product, case: earlier.id, roles: b.roles, verdict: b.verdict };
      }
      return added;
    },
  }).executions;
}

/** The local plan over the scenario instances setup provisioned. */
export function localPlan(scenarios: readonly ScenarioCapabilities[]): ActivePlan {
  return { source: "local", executions: (area) => localExecutions(area, scenarios), factsOf: mergedFacts(scenarios) };
}

/** What setup recorded as provisioned for `product`, as matching sees it. */
export function provisionedScenarios(record: ProvisionedState, product: string): ScenarioCapabilities[] {
  return Object.values(record.scenarios)
    .filter((s) => s.product === product)
    .map((s) => toCapabilities(s));
}

/** One placeholder binding per case of the area: its roles bound to PLACEHOLDER. */
export function enumeratePlan(): ActivePlan {
  return {
    source: "enumerate",
    executions: (area) =>
      area.cases.map((c) => ({
        product: area.product,
        case: c.id,
        roles: Object.fromEntries(Object.keys(c.roles).map((role) => [role, PLACEHOLDER])),
        verdict: "compatible" as const,
      })),
    factsOf: () => ({}),
  };
}

/** The executions of one binding. */
export interface BindingGroup {
  /** Role → network id, in the order the group's first case declares its roles. */
  roles: Record<string, string>;
  key: string;
  /** Each case planned on the binding, with its verdict. */
  cases: Map<string, Execution["verdict"]>;
}

/** The executions grouped by binding, in the order their bindings first appear. */
export function groupExecutions(area: AreaFile, executions: readonly Execution[]): BindingGroup[] {
  const cases = new Map<string, TestCase>(area.cases.map((c) => [c.id, c]));
  const groups = new Map<string, BindingGroup>();
  for (const e of executions) {
    const key = bindingKey(e.roles);
    let group = groups.get(key);
    if (!group) {
      const declared = Object.keys(cases.get(e.case)?.roles ?? {}).filter((role) => role in e.roles);
      const order = [...declared, ...Object.keys(e.roles).filter((role) => !declared.includes(role))];
      group = { roles: Object.fromEntries(order.map((role) => [role, e.roles[role]])), key, cases: new Map() };
      groups.set(key, group);
    }
    group.cases.set(e.case, group.cases.get(e.case) === "compatible" ? "compatible" : e.verdict);
  }
  return [...groups.values()];
}
