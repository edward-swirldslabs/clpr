/**
 * The minimal planner: a run profile (catalog/profiles.ts) as a plan, the shards a run holds and the
 * (case, binding) executions in each. Every eligible case runs on every compatible binding of every
 * shard, bound as the binding runtime binds it (match.ts), on networks a handle implementation
 * reaches (handles.ts), each binding once per shard, and one of each set of equivalent bindings
 * (equal signatures, inventory.ts): in a shard after the first, one that no earlier shard runs, where
 * there is one. A network shard runs none that is equivalent to one an earlier shard runs: the primary
 * keeps everything. A probe slice holds only the cases tagged `probe`. Then each speed shard's phases are
 * split off every shard but a probe slice, with the executions of their suites.
 *
 * A plan depends on the catalog, the profile and the run's inputs, and on nothing else: not the date,
 * not costs, not timings. So two runs of a profile at one catalog commit plan the same.
 */

import { getEnvironment, servesProduct, type ExternalEnvironment } from "#catalog/environments.js";
import { NETWORKS } from "#catalog/networks.js";
import { IMPACT, type ImpactMap } from "#catalog/impact.js";
import { getNetworkDef } from "#catalog/networks.js";
import type { PresetDef } from "#catalog/presets.js";
import {
  groupOf,
  KNOWN_ISSUE_TAG,
  NIGHTLY_PRIMARY_SHARD,
  onePerKind,
  PRIMARY_SHARD,
  PROBE_TAG,
  probeShardId,
  reaches,
  SHARDING,
  type NetworkGroup,
  type ProductSharding,
  type RunProfile,
  type SpeedShard,
} from "#catalog/profiles.js";
import { catalogOrder, type Component, type CuratedId, type ScenarioInstance } from "#catalog/topologies.js";
import type { Product } from "../paths.js";
import { requiredComponents, requiredNetworks, runInstances, selectPresets, type RunWiring } from "../scenarios/resolve.js";
import type { ProductWiring } from "../scenarios/types.js";
import type { BindingScan } from "./bindings.js";
import { bindingWith, closeBuildsOn } from "./builds-on.js";
import { formatHandleGap, missingHandles } from "./handles.js";
import { parseCapability } from "./facts.js";
import { affects, focusOf, impactMapFor, provides, type PathImpact } from "./impact.js";
import { externalCapabilities, toCapabilities } from "./instances.js";
import { consumes, indexCatalog, signature, unprovided } from "./inventory.js";
import { matchCase, type Binding, type ScenarioCapabilities } from "./match.js";
import { hasSchedule, withSchedule, type AreaFile, type TestCase } from "./parse.js";
import { bindingKey, type PlanFile, type PlanSuites } from "./plan.js";
import { describeGap, presentValues, type UncoveredValue } from "./plan-check.js";
import type { TestTitle } from "./collect.js";

/** A suite as the planner reads it. */
export interface PlannerSuite {
  /** The files it runs, repo-relative: a test file, or the unit specs its config includes. */
  files: readonly string[];
  /** Its stage-6 phase (its SuitePlacement's). */
  phase?: string;
}

/** What the planner reads of a product. */
export interface PlannerProduct {
  product: Product;
  /** In declaration order. The default set is the primary shard. */
  presets: readonly PresetDef[];
  /** How the product wires direct pairs: an instance with a pair it can't wire is left out of every shard. */
  wiring?: ProductWiring;
  /** Suite id → what it runs, and where. */
  suites: Readonly<Record<string, PlannerSuite>>;
  /** How it groups networks into shards. Default: its entry in SHARDING. */
  sharding?: ProductSharding;
}

export interface PlannerInput {
  areas: readonly AreaFile[];
  titles: readonly TestTitle[];
  /** The binding rules of the e2e files, which say the files bound to the catalog. */
  bindings?: readonly BindingScan[];
  product: PlannerProduct;
  /** Which products a change's paths affect, and what they focus on. Default: the map of `inputs.repo` (impact.ts, impactMapFor). */
  impact?: ImpactMap;
}

/** What a run narrows its profile to. */
export interface PlanInputs {
  /**
   * Case selectors, any of which picks a case: an ID, a glob (`TH*`), `area:<area>` (that area and the
   * areas below it), or `tag:<tag>`. A case they pick runs whatever its tags and phase.
   */
  cases?: readonly string[];
  /** Role → network: only the cases with every one of these roles, on the bindings that bind each to its network. */
  bind?: Readonly<Record<string, string>>;
  /** The presets the primary shard runs instead of the default set: where a run happens, not how much it runs. */
  scenarios?: readonly string[];
  /**
   * The paths the change under test touches. Given, the plan holds no shard when none of them affects
   * the product (catalog/impact.ts): product scoping. Unknown (a list the run couldn't get), leave it out.
   */
  changed?: readonly string[];
  /**
   * The repo whose change is under test (catalog/impact.ts), when it is a sibling. Its PR plans the
   * profile for each product its map lists, whatever paths changed, and its changed paths add focus.
   * Default: this repo, whose paths only scope products.
   */
  repo?: string;
  /**
   * Capability values to focus on (`prover:qbft`, `proof:hiero`), beside those a sibling's
   * changed paths affect. Focus only adds: a value no shard provides adds the network shard of each network
   * at stage `pr` that does, and below `pr` the probe slice of the first that does, in catalog order. A
   * value nothing provides is unsatisfiable.
   */
  focus?: readonly string[];
  /**
   * The networks whose catalog entries the change under test adds or edits (impact.ts, editedNetworks).
   * Each that no shard holds gets a shard of its own, its probe slice: the cases tagged `probe`, on the
   * bindings that include it. It adds to the plan, so it doesn't narrow it.
   */
  edited?: readonly string[];
}

/** A scenario instance a shard wires, with what it provides. */
export interface PlannedInstance {
  instance: ScenarioInstance;
  capabilities: ScenarioCapabilities;
}

export interface PlannedExecution {
  case: TestCase;
  binding: Binding;
  /** The shard's instances it binds in. */
  in: PlannedInstance[];
  /** The files that carry its test. */
  files: string[];
  reason: string;
  /** It runs only because the profile lifts the case's scheduling requirements (`schedule:`). */
  lifted?: boolean;
}

export interface PlannedShard {
  id: string;
  /** Why the profile runs it. */
  reason: string;
  networks: string[];
  /** A network shard's group: it holds only the executions whose binding includes one of them. */
  group?: string[];
  /** A probe slice's tag: the shard holds only the cases that carry it. */
  slice?: string;
  /**
   * The shard it is a speed shard of, when phases were split off that shard: set on each part, the
   * one that keeps the shard's id included. The shard's result is all of theirs.
   */
  speedOf?: string;
  /**
   * The presets whose suites it runs: the run's presets for the primary; for the nightly primary, those
   * whose networks it holds; for a network shard, those naming a network of its group that no primary runs.
   */
  presets: PresetDef[];
  instances: PlannedInstance[];
  /** Instances left out because the product can't wire one of their pairs. */
  unwired: RunWiring["unwired"];
  executions: PlannedExecution[];
  /** What stage 6 runs in it, by suite id, in run order. */
  suites: PlanSuites;
}

/** What the plan runs on a network whose catalog entry the change adds or edits. */
export interface SliceNote {
  network: string;
  /** Its probe slice's shard, when the plan holds one. */
  shard?: string;
  note: string;
}

/** What focus did for one value, or for the change's broad paths (`value` "shared"). */
export interface FocusNote {
  value: string;
  /** The changed paths that name it, or `--focus`. */
  from: string[];
  /** The plan's shards that provide it. None: it is unsatisfiable. */
  shards: string[];
  note: string;
}

/**
 * A focused value no shard of the plan provides. The plan file records it, and the e2e aggregate job posts it as
 * "⚠ no e2e path" (.github/scripts/aggregate-shards.sh).
 */
export interface UnsatisfiableValue {
  value: string;
  /** The changed paths whose rules name it, or `--focus`. */
  from: string[];
  reason: string;
}

/** A case, and why the plan does what it does with it. */
export interface CaseNote {
  case: TestCase;
  reason: string;
}

export interface Plan {
  profile: RunProfile;
  product: Product;
  /** What the run narrowed the profile to. */
  inputs: PlanInputs;
  shards: PlannedShard[];
  /** The cases the profile asks for: the eligible ones, among those the inputs pick. */
  eligible: TestCase[];
  /** Implemented cases the profile leaves out, and why. */
  excluded: CaseNote[];
  /** Cases it asks for that run in no shard, and why. */
  unrunnable: CaseNote[];
  /** The executions whose test files aren't bound to the catalog yet, which bind their tests themselves when they run. */
  unbound: number;
  /** The product's suites, for reading a file's suite and phase. */
  suites: Readonly<Record<string, PlannerSuite>>;
  /** What each changed path affects, when the run gave its change (`inputs.changed`). */
  scope?: PathImpact[];
  /** Why the plan holds no shard: the change affects nothing the product runs. */
  skipped?: string;
  /** For each network whose catalog entry the change adds or edits (`inputs.edited`), what runs on it. */
  slices?: SliceNote[];
  /**
   * With a nightly primary (`shards.kinds`), the executions of the primary a pull request runs that no shard
   * of this plan runs, nor one equivalent to it (equal signatures). The plan-time check fails on any.
   */
  primaryGaps?: CaseNote[];
  /** What focus did, when the run has any (`inputs.focus`, or a sibling's changed paths). */
  focus?: FocusNote[];
  /** The focused values no shard provides. */
  unsatisfiable?: UnsatisfiableValue[];
  /**
   * The executions only a case's scheduling requirements (`schedule:`) keep out of the plan's shards, when its
   * profile applies them. The nightly lifts them, so these still count as scheduled.
   */
  heldBack?: PlannedExecution[];
}

/** Whether the inputs narrow the profile, so the plan holds less than it would. */
export const isNarrowed = (inputs: PlanInputs) =>
  (inputs.cases?.length ?? 0) > 0 || Object.keys(inputs.bind ?? {}).length > 0 || (inputs.scenarios?.length ?? 0) > 0;

const escape = (text: string) => text.replace(/[.+?^${}()|[\]\\]/g, "\\$&");

/** Whether a `--cases` selector picks `c`. */
export function picks(selector: string, c: TestCase): boolean {
  if (selector.startsWith("area:")) {
    const area = selector.slice("area:".length);
    return c.area === area || c.area.startsWith(`${area}/`);
  }
  if (selector.startsWith("tag:")) return c.tags.includes(selector.slice("tag:".length));
  if (selector.includes("*")) return new RegExp(`^${selector.split("*").map(escape).join(".*")}$`).test(c.id);
  return c.id === selector;
}

/** `role=network` pairs, in the order given, as `--bind` takes them (`,`) or a binding's label shows them (` `). */
const bindLabel = (bind: Readonly<Record<string, string>>, separator = ",") =>
  Object.entries(bind)
    .map(([role, network]) => `${role}=${network}`)
    .join(separator);

const list = (items: Iterable<string>) => [...items].join(", ");

function push<K, V>(map: Map<K, V[]>, key: K, value: V): void {
  const values = map.get(key);
  if (values) values.push(value);
  else map.set(key, [value]);
}

/** Why an implemented case has no file a suite runs. */
function noRunningTest(titles: readonly TestTitle[]): string {
  if (titles.length === 0) return "no test carries its ID";
  return `no suite runs its test: ${list(new Set(titles.map((t) => t.file)))}`;
}

/**
 * Whether binding `b` (key `key`) runs instead of the equivalent one a shard holds: compatible over probe,
 * then one no earlier shard runs over one an earlier shard runs, and otherwise the first found. So a later
 * shard spends its equivalent bindings on what the earlier ones don't run.
 */
function replaces(b: Binding, key: string, held: Binding, heldKey: string, ranEarlier: ReadonlySet<string>): boolean {
  if (b.verdict !== held.verdict) return b.verdict === "compatible";
  return ranEarlier.has(heldKey) && !ranEarlier.has(key);
}


/** The id of the shard a run against environment `id` plans. */
export const externalShardId = (id: string): string => `env-${id}`;

/**
 * The networks of `env` the test code can reach: those catalog/networks.ts knows, whose clients, key names and
 * fixtures it uses. A network it doesn't know is described but can't be bound, so the shard leaves it out.
 */
export function addressableNetworks(env: ExternalEnvironment): { networks: string[]; unknown: string[] } {
  const ids = Object.keys(env.networks);
  return { networks: ids.filter((id) => Object.hasOwn(NETWORKS, id)), unknown: ids.filter((id) => !Object.hasOwn(NETWORKS, id)) };
}

/** An external environment's one shard: its networks and connections as one instance, from its registry entry. */
function externalShard(env: ExternalEnvironment, product: Product): PlannedShard {
  const addressable = addressableNetworks(env);
  // A network in none of the product's roles binds none of its cases.
  const networks = addressable.networks.filter((id) => servesProduct(env.networks[id]!, product));
  const others = addressable.networks.filter((id) => !networks.includes(id));
  const unknown = addressable.unknown;
  const components: Partial<Record<Component, string[]>> = {};
  for (const id of networks) {
    for (const component of env.networks[id]!.supports ?? []) (components[component] ??= []).push(id);
  }
  const instance: ScenarioInstance = {
    id: `environment(${env.id})`,
    template: "external",
    product,
    networks,
    connections: env.connections
      .filter((c) => c.endpoints.every((e) => networks.includes(e)))
      .map(({ name, endpoints, topology }) => ({ name, endpoints, topology })),
    components,
    note: env.description,
  };
  const left =
    (unknown.length > 0 ? `; left out, as no test code addresses it: ${list(unknown)}` : "") +
    (others.length > 0 ? `; left out, as no ${product} case binds it: ${list(others)}` : "");
  return {
    id: externalShardId(env.id),
    reason: `environment ${env.id}, already deployed, with no setup: ${list(networks)}${left}`,
    networks,
    presets: [],
    instances: [{ instance, capabilities: externalCapabilities(env, networks) }],
    unwired: [],
    executions: [],
    suites: { gating: [], nonGating: [] },
  };
}

/** The plan `profile` makes for the product of `input`, narrowed by `inputs`. */
export function planProfile(profile: RunProfile, input: PlannerInput, inputs: PlanInputs = {}): Plan {
  const p = input.product;
  const sharding = p.sharding ?? SHARDING[p.product];
  const bind = inputs.bind ?? {};
  const env = profile.environment === undefined ? undefined : getEnvironment(profile.environment);
  // groupOf throws on a network the catalog doesn't know, naming it; an environment knows only its own.
  for (const network of Object.values(bind)) {
    if (!env) groupOf(sharding, network);
    else if (!Object.hasOwn(env.networks, network)) {
      throw new Error(`--bind: ${network} is not a network of environment ${env.id} (${list(Object.keys(env.networks))})`);
    }
  }

  // selectPresets throws on an id the product doesn't have, naming the ones it has.
  const selecting = (inputs.scenarios?.length ?? 0) > 0;
  const presets = selectPresets(p.presets, inputs.scenarios);
  const whose = selecting ? "the selected presets" : "the default presets";

  // ── Product scoping ──
  const map = input.impact ?? impactMapFor(inputs.repo);
  // A sibling's PR plans each product its map lists, whatever paths changed.
  const sibling = inputs.repo !== undefined && inputs.repo !== IMPACT.repo;
  let scope: PathImpact[] | undefined;
  let skipped: string | undefined;
  if (inputs.changed) {
    const impact = affects(map, inputs.changed, p.product);
    scope = impact.impact;
    if (!sibling && !impact.affected) skipped = `the diff doesn't affect ${p.product}`;
  }
  if (sibling && !map.products.includes(p.product)) skipped = `${map.repo}'s impact map doesn't list ${p.product}`;
  if (skipped !== undefined) {
    return { profile, product: p.product, inputs, shards: [], eligible: [], excluded: [], unrunnable: [], unbound: 0, suites: p.suites, scope, skipped };
  }
  for (const value of inputs.focus ?? []) if (!value.includes("*")) parseCapability(value);
  const focus = focusOf(sibling ? (scope ?? []) : [], p.product, inputs.focus);
  // A sibling's change whose paths the run couldn't get is unmapped, which is broad.
  if (sibling && !inputs.changed) focus.broad.push("(its changed paths, unknown)");
  const cases = input.areas.filter((a) => a.product === p.product).flatMap((a) => a.cases);
  // A value no case of the product depends on isn't the product's to exercise: focus adds nothing for it.
  const theirs = (value: string) => value.includes("*") || cases.some((c) => consumes(c, parseCapability(value)));
  const focusNotes = new Map<string, Omit<FocusNote, "shards">>();

  // ── Shards ──
  const shards: PlannedShard[] = [];
  const slices = new Map<string, SliceNote>();
  if (env) {
    // One shard: there is only one copy of the environment. No preset, network group, probe slice or speed split.
    shards.push(externalShard(env, p.product));
  } else {
    const components = requiredComponents(presets);
    const primaryNetworks = requiredNetworks(presets);
    const wire = (id: string, networks: string[], curated: CuratedId[]) =>
      runInstances([{ id, product: p.product, networks, components, curated }], { wiring: p.wiring });
    const shardOf = (id: string, reason: string, run: RunWiring, networks: string[], runs: PresetDef[], group?: string[]): PlannedShard => ({
      id,
      reason,
      networks,
      group,
      presets: runs,
      instances: run.instances.map((instance) => ({ instance, capabilities: toCapabilities(instance) })),
      unwired: run.unwired,
      executions: [],
      suites: { gating: [], nonGating: [] },
    });

    // The nightly primary (`shards.kinds`): one network of each kind, with the presets it holds every network of.
    const kinds = !selecting && profile.shards.kinds ? onePerKind(primaryNetworks, sharding.groups.filter((g) => reaches(g.stage, profile.shards.kinds!))) : undefined;
    const primaryPresets = kinds ? presets.filter((d) => d.networks.every((id) => kinds.networks.includes(id))) : presets;
    if (kinds) {
      const curated = [...new Set(primaryPresets.flatMap((d) => d.curated ?? []))];
      const joined = kinds.joined.length > 0 ? `, and ${list(kinds.joined.flatMap((g) => g.networks))} from the groups at stage ${profile.shards.kinds}` : "";
      const reason = `one network of each kind: ${list(kinds.networks)} (${whose}' first of each kind${joined}), with ${list(primaryPresets.map((d) => d.id))}`;
      shards.push(shardOf(NIGHTLY_PRIMARY_SHARD, reason, wire(NIGHTLY_PRIMARY_SHARD, kinds.networks, curated), kinds.networks, primaryPresets));
    } else {
      shards.push(shardOf(PRIMARY_SHARD, `${whose}: ${list(presets.map((d) => d.id))}`, runInstances(presets, { wiring: p.wiring }), primaryNetworks, presets));
    }

    // Its peers come from the primary's networks, so a network shard holds the same networks on every profile.
    const networkShard = (group: NetworkGroup, why: string): PlannedShard => {
      const peers = sharding.peers(group.networks, { networks: primaryNetworks, components });
      const networks = catalogOrder([...group.networks, ...peers]);
      const reason = `${why}: ${list(group.networks)}, with ${peers.length > 0 ? list(peers) : "no network"} from the primary`;
      // The presets that name one of its networks and that the primary doesn't run: their curated instances and suites.
      const runs = presets.filter((d) => !primaryPresets.includes(d) && d.networks.some((id) => group.networks.includes(id)));
      // An instance of the peers alone is the primary's: the shard runs nothing on it, so it doesn't wire it.
      const touches = (ids: readonly string[]) => ids.some((id) => group.networks.includes(id));
      const run = wire(group.id, networks, [...new Set(runs.flatMap((d) => d.curated ?? []))]);
      const own = { ...run, instances: run.instances.filter((i) => touches(i.networks)), unwired: run.unwired.filter((u) => touches(u.pair)) };
      return shardOf(group.id, reason, own, networks, runs, [...group.networks]);
    };

    const networkStage = profile.shards.network;
    if (networkStage) {
      for (const group of sharding.groups.filter((g) => reaches(g.stage, networkStage) && !kinds?.joined.includes(g))) {
        shards.push(networkShard(group, `network shard at stage ${group.stage}`));
      }
    }

    // A default preset's network the nightly primary leaves out (a second network of a kind): a network shard of its own.
    for (const network of kinds?.leftOut ?? []) {
      if (shards.some((s) => s.group?.includes(network))) continue;
      shards.push(networkShard(groupOf(sharding, network), "a default preset's network the nightly primary leaves out"));
    }

    for (const network of new Set(Object.values(bind))) {
      if (shards.some((s) => s.networks.includes(network))) continue;
      shards.push(networkShard(groupOf(sharding, network), `--bind names ${network}`));
    }

    /** Its group's probe slice: the shard that holds it already, or a new one. */
    const probeSlice = (group: NetworkGroup, why: string): PlannedShard => {
      const id = probeShardId(group.id);
      const existing = shards.find((s) => s.id === id);
      if (existing) return existing;
      const slice = { ...networkShard(group, why), id, slice: PROBE_TAG };
      shards.push(slice);
      return slice;
    };

    // A network the change adds or edits that no shard holds: its probe slice, in its group's network shard,
    // unless its stage is off.
    for (const network of new Set(inputs.edited ?? [])) {
      const holder = shards.find((s) => s.networks.includes(network));
      if (holder) {
        const note = holder.slice ? `its group's probe slice, shard ${holder.id}, runs on it` : `shard ${holder.id} runs every case on it already`;
        slices.set(network, { network, note });
        continue;
      }
      const group = groupOf(sharding, network);
      if (group.stage === "off") {
        slices.set(network, { network, note: "no probe slice: it is at stage off, which only a run that binds it with --bind reaches" });
        continue;
      }
      const why = `the change adds or edits ${network}'s catalog entry, so its probe slice runs (the cases tagged ${PROBE_TAG})`;
      slices.set(network, { network, shard: probeSlice(group, why).id, note: "" });
    }

    // ── Focus: only adds ──
    // The product's networks no shard holds, by group, in catalog order, at a stage a focus reaches: `pr` adds
    // the group's network shard, a stage below it the group's probe slice, and `off` nothing. A shared or
    // unmapped path adds every such group; a value, each at `pr` that provides it and the first below `pr`,
    // since one probe slice exercises it.
    const held = (network: string) => shards.some((s) => s.networks.includes(network));
    const outside = new Map<string, NetworkGroup>();
    for (const id of Object.keys(NETWORKS)) {
      const ours = (getNetworkDef(id).facts.role ?? []).some((role) => role.startsWith(`${p.product}/`));
      const group = groupOf(sharding, id);
      if (ours && !held(id) && group.stage !== "off") outside.set(group.id, group);
    }
    const reach = (group: NetworkGroup, why: string): PlannedShard => {
      if (group.stage !== "pr") return probeSlice(group, why);
      const existing = shards.find((s) => s.id === group.id);
      if (existing) return existing;
      const shard = networkShard(group, why);
      shards.push(shard);
      return shard;
    };

    if (focus.broad.length > 0) {
      const added = [...outside.values()].map((group) => reach(group, `focus: a shared or unmapped path, so every network at stage pr runs, and the probe slice of each below it`).id);
      const note = added.length > 0 ? `adds ${list(added)}` : "every network of the product is in a shard already";
      focusNotes.set("shared", { value: "shared", from: focus.broad, note });
    }
    for (const [value, from] of focus.values) {
      if (!theirs(value)) {
        focusNotes.set(value, { value, from, note: `no ${p.product} case depends on it` });
        continue;
      }
      if (shards.some((s) => provides(presentValues(s), value))) {
        focusNotes.set(value, { value, from, note: "" });
        continue;
      }
      const why = `focus: ${value}, which no other shard provides`;
      const providers = [...outside.values()].filter((group) => provides(presentValues(networkShard(group, why)), value));
      const below = providers.filter((group) => group.stage !== "pr");
      const added = providers.filter((group) => group.stage === "pr" || group === below[0]).map((group) => reach(group, why).id);
      const others = below.slice(1).flatMap((group) => group.networks);
      const also = others.length > 0 ? ` (${list(others)} ${others.length === 1 ? "provides" : "provide"} it too, below pr)` : "";
      const off = sharding.groups.filter((g) => g.stage === "off" && provides(presentValues(networkShard(g, why)), value)).flatMap((g) => g.networks);
      const none = off.length > 0 ? `only ${list(off)} provide it, at stage off` : `no network of ${p.product} provides it`;
      focusNotes.set(value, { value, from, note: added.length > 0 ? `adds ${list(added)}${also}` : none });
    }
  }

  // ── Cases ──
  const index = indexCatalog({ areas: [...input.areas], titles: [...input.titles] });
  const suitesOf = new Map<string, string[]>();
  for (const [suite, def] of Object.entries(p.suites)) for (const file of def.files) push(suitesOf, file, suite);
  for (const selector of inputs.cases ?? []) {
    if (!cases.some((c) => picks(selector, c))) throw new Error(`--cases: "${selector}" picks no case of ${p.product}`);
  }
  for (const role of Object.keys(bind)) {
    if (!cases.some((c) => Object.hasOwn(c.roles, role))) throw new Error(`--bind: no case of ${p.product} has a role "${role}"`);
  }

  const plan: Plan = { profile, product: p.product, inputs, shards, eligible: [], excluded: [], unrunnable: [], unbound: 0, suites: p.suites, scope, heldBack: [] };
  const everywhere = shards.flatMap((s) => s.instances.map((i) => i.capabilities));
  const { excludeTags, excludePhases, probes } = profile.eligible;
  const scheduling = profile.eligible.schedulingRequirements !== false;

  /** The tests that carry a case's ID, in the files a suite runs. */
  const running = (c: TestCase) => (index.titles.get(p.product)?.get(c.id) ?? []).filter((t) => suitesOf.has(t.file));
  const filesOf = (c: TestCase) => [...new Set(running(c).map((t) => t.file))];
  const probeNote = (b: Binding) => `probe, unknown ${list(b.unknown.map((u) => `${u.ref} on ${u.on}`))}: non-gating`;

  const picking = (inputs.cases?.length ?? 0) > 0;
  for (const c of cases) {
    const named = picking && inputs.cases!.some((selector) => picks(selector, c));
    if (picking && !named) continue;
    if (!Object.keys(bind).every((role) => Object.hasOwn(c.roles, role))) continue;
    if (c.status.lifecycle !== "implemented") {
      if (named) plan.unrunnable.push({ case: c, reason: `it is ${c.status.lifecycle}, not implemented` });
      continue;
    }
    const titled = index.titles.get(p.product)?.get(c.id) ?? [];
    const titles = running(c);
    const files = filesOf(c);
    if (!named) {
      const tag = c.tags.find((t) => excludeTags.includes(t));
      if (tag) {
        plan.excluded.push({ case: c, reason: `tag ${tag}` });
        continue;
      }
      // By every file that carries it, a skipped test's too: a phase the profile leaves out runs none of them.
      const phases = [...new Set(titles.flatMap((t) => suitesOf.get(t.file)!.map((suite) => p.suites[suite].phase)))];
      if (phases.length > 0 && phases.every((phase) => phase !== undefined && excludePhases.includes(phase))) {
        plan.excluded.push({ case: c, reason: `phase ${list(phases as string[])}` });
        continue;
      }
    }
    plan.eligible.push(c);
    if (files.length === 0) {
      plan.unrunnable.push({ case: c, reason: noRunningTest(titled) });
      continue;
    }

    const handleGaps = new Set<string>();
    const probeOnly = new Set<string>();
    let bindMissed = false;
    let count = 0;
    /** The binding keys of the case's executions in the shards planned so far. */
    const ranEarlier = new Set<string>();
    /** The signatures of those executions. */
    const ranSignatures = new Set<string>();
    for (const shard of shards) {
      if (shard.slice && !c.tags.includes(shard.slice)) continue;
      const found = new Map<string, PlannedExecution>();
      /** Signature → the binding key kept for it. */
      const kept = new Map<string, string>();
      /** The binding keys only the case's scheduling requirements rule out. */
      const lifted = new Set<string>();
      /** Those executions, one of each set of equivalent ones, which the plan holds back. */
      const held = new Map<string, PlannedExecution>();
      const heldSignatures = new Set<string>();
      for (const instance of shard.instances) {
        const fits = hasSchedule(c) ? new Set(matchCase(withSchedule(c), instance.capabilities).map((b) => bindingKey(b.roles))) : undefined;
        for (const b of matchCase(c, instance.capabilities)) {
          if (shard.group && !Object.values(b.roles).some((network) => shard.group!.includes(network))) continue;
          const gaps = missingHandles(c.roles, b.roles, (network) => instance.capabilities.networks[network]);
          if (gaps.length > 0) {
            gaps.forEach((g) => handleGaps.add(formatHandleGap(g)));
            continue;
          }
          if (b.verdict === "probe" && !probes) {
            b.unknown.forEach((u) => probeOnly.add(`${u.ref} on ${u.on}`));
            continue;
          }
          if (!Object.entries(bind).every(([role, network]) => b.roles[role] === network)) {
            bindMissed = true;
            continue;
          }
          const key = bindingKey(b.roles);
          if (fits && !fits.has(key)) {
            if (scheduling) {
              const sig = signature(c, instance.capabilities, b);
              if (held.has(key)) held.get(key)!.in.push(instance);
              else if (!heldSignatures.has(sig)) {
                heldSignatures.add(sig);
                held.set(key, { case: c, binding: b, in: [instance], files, reason: `held back to the nightly by its scheduling requirements, in shard ${shard.id}` });
              }
              continue;
            }
            lifted.add(key);
          }
          const seen = found.get(key);
          if (seen) {
            seen.in.push(instance);
            if (b.verdict === "compatible" && seen.binding.verdict !== "compatible") seen.binding = b;
            continue;
          }
          // Of equivalent bindings (equal signatures), one runs (`replaces`).
          const sig = signature(c, instance.capabilities, b);
          // A network shard drops what an earlier shard runs an equivalent of: its result can't differ there.
          if (shard.group && !shard.slice && ranSignatures.has(sig)) continue;
          const equivalent = kept.get(sig);
          if (equivalent !== undefined) {
            if (!replaces(b, key, found.get(equivalent)!.binding, equivalent, ranEarlier)) continue;
            found.delete(equivalent);
          }
          kept.set(sig, key);
          found.set(key, { case: c, binding: b, in: [instance], files, reason: "" });
        }
      }
      for (const e of found.values()) {
        const why = [`on ${list(e.in.map((i) => i.instance.id))}`];
        if (c.status.pin) why.push("pinned to a known defect: non-gating");
        if (e.binding.verdict === "probe") why.push(probeNote(e.binding));
        if (named) why.push("picked by --cases");
        if (lifted.has(bindingKey(e.binding.roles))) {
          e.lifted = true;
          why.push(`only because ${profile.id} lifts its scheduling requirements`);
        }
        e.reason = why.join("; ");
        shard.executions.push(e);
      }
      count += found.size;
      for (const key of found.keys()) ranEarlier.add(key);
      for (const sig of kept.keys()) ranSignatures.add(sig);
      plan.heldBack!.push(...held.values());
    }
    if (count > 0) continue;

    const missing = unprovided(c, everywhere);
    let reason = "no binding in the plan's shards";
    if (plan.heldBack!.some((e) => e.case === c)) reason = "its scheduling requirements hold back every binding; the nightly lifts them";
    else if (missing.length > 0) reason = `no shard provides ${list(missing)}`;
    else if (handleGaps.size > 0) reason = `no handle implementation fits: ${list(handleGaps)}`;
    else if (probeOnly.size > 0) reason = `only probe bindings, which ${profile.id} doesn't run: unknown ${list(probeOnly)}`;
    else if (bindMissed) reason = `no binding matches --bind ${bindLabel(bind)}`;
    plan.unrunnable.push({ case: c, reason });
  }

  // ── Cases that build on earlier ones (builds-on.ts) ──
  // Whatever kept an earlier case off a binding its later case runs on (equivalence, an exclusion, a narrowing), it
  // runs there too, in the same shard: the later case uses its state. A later case none of whose earlier cases
  // binds there can't run there.
  const areaCase = new Map(cases.map((c) => [`${c.area} ${c.id}`, c]));
  const dropped = new Set<TestCase>();
  for (const shard of shards) {
    const closed = closeBuildsOn(shard.executions, {
      caseOf: (e) => e.case,
      rolesOf: (e) => e.binding.roles,
      caseIn: (later, id) => areaCase.get(`${later.area} ${id}`),
      add(earlier, of) {
        const files = filesOf(earlier);
        if (earlier.status.lifecycle !== "implemented" || files.length === 0) return undefined;
        const found = shard.instances.flatMap((instance) => {
          const b = bindingWith(earlier, instance.capabilities, of.binding.roles, { scheduling, probes });
          return b ? [{ instance, b }] : [];
        });
        if (found.length === 0) return undefined;
        const binding = found.find((f) => f.b.verdict === "compatible")?.b ?? found[0].b;
        const why = [`on ${list(found.map((f) => f.instance.instance.id))}`, `${of.case.id} builds on it`];
        if (earlier.status.pin) why.push("pinned to a known defect: non-gating");
        if (binding.verdict === "probe") why.push(probeNote(binding));
        return { case: earlier, binding, in: found.map((f) => f.instance), files, reason: why.join("; ") };
      },
    });
    shard.executions = closed.executions;
    closed.dropped.forEach((e) => dropped.add(e.case));
  }
  const planned = new Set(shards.flatMap((s) => s.executions.map((e) => e.case)));
  // A case that runs only because a later one builds on it isn't left out, nor unrunnable.
  plan.excluded = plan.excluded.filter((n) => !planned.has(n.case));
  plan.unrunnable = plan.unrunnable.filter((n) => !planned.has(n.case));
  for (const c of dropped) {
    if (!planned.has(c)) plan.unrunnable.push({ case: c, reason: `none of the cases it builds on (${list(c.buildsOn!)}) binds where it does` });
  }

  const bound = new Set((input.bindings ?? []).filter((b) => b.migrated).map((b) => b.file));
  for (const shard of shards) shard.suites = shardSuites(shard, p, bound, suitesOf);
  // A probe slice that runs no suite would start a cluster for nothing: it is dropped, and its note says why.
  for (const note of slices.values()) {
    const slice = shards.find((s) => s.id === note.shard && s.slice);
    if (!slice) continue;
    const cases = [...new Set(slice.executions.map((e) => e.case.id))];
    const unboundOnly = (id: string) =>
      slice.executions.filter((e) => e.case.id === id).every((e) => e.files.every((file) => file.endsWith(".test.ts") && !bound.has(file)));
    if (slice.suites.gating.length + slice.suites.nonGating.length > 0) {
      const idle = cases.filter(unboundOnly);
      const idleNote = idle.length > 0 ? ` (${list(idle)} in test files not bound to the catalog yet, which a network shard doesn't run)` : "";
      note.note = `its probe slice runs in shard ${slice.id}: ${plural(slice.executions.length, "execution")} of ${list(cases)}${idleNote}`;
      continue;
    }
    if (slice.instances.length === 0) {
      const unwired = slice.unwired.map((u) => `${u.pair.join("↔")}: ${u.reason}`);
      note.note = `no probe slice: ${p.product} wires no instance with it${unwired.length > 0 ? ` (not wired: ${unwired.join("; ")})` : ""}`;
    } else if (cases.length === 0) {
      note.note = `no probe slice: no case tagged ${PROBE_TAG} binds on it`;
    } else {
      note.note = `no probe slice: its probe cases (${list(cases)}) are in test files not bound to the catalog yet, which a network shard doesn't run`;
    }
    delete note.shard;
  }
  const kept = shards.filter((s) => !s.slice || s.suites.gating.length + s.suites.nonGating.length > 0);
  plan.shards = splitBySpeed(kept, env ? [] : (sharding.speed ?? []), p.suites);
  if (inputs.edited) plan.slices = [...slices.values()];
  if (focusNotes.size > 0) {
    const providing = (value: string) => plan.shards.filter((s) => value === "shared" || provides(presentValues(s), value)).map((s) => s.id);
    plan.focus = [...focusNotes.values()].map((n) => ({ ...n, shards: providing(n.value) }));
    for (const n of plan.focus) if (n.note === "") n.note = `provided in ${list(n.shards)}, which run every case the profile asks for`;
    plan.unsatisfiable = plan.focus
      .filter((n) => n.value !== "shared" && n.shards.length === 0 && theirs(n.value))
      .map((n) => ({ value: n.value, from: n.from, reason: n.note.startsWith("adds ") ? `${n.note}, which runs no case` : n.note }));
  }
  plan.unbound = plan.shards
    .flatMap((s) => s.executions)
    .filter((e) => e.files.every((file) => file.endsWith(".test.ts") && !bound.has(file))).length;
  if (profile.shards.kinds && !env && !isNarrowed(inputs)) plan.primaryGaps = primaryGaps(plan, planProfile({ ...profile, shards: {} }, input, inputs));
  return plan;
}

/** The executions of `reference`'s primary that no shard of `plan` runs, nor one with an equal signature. */
function primaryGaps(plan: Plan, reference: Plan): CaseNote[] {
  const keys = (e: PlannedExecution) => [`${e.case.id} ${bindingKey(e.binding.roles)}`, `${e.case.id} ~ ${signature(e.case, e.in[0].capabilities, e.binding)}`];
  const ran = new Set(plan.shards.flatMap((s) => s.executions.flatMap(keys)));
  return reference.shards
    .filter((s) => s.id === PRIMARY_SHARD)
    .flatMap((s) => s.executions)
    .filter((e) => !keys(e).some((key) => ran.has(key)))
    .map((e) => ({ case: e.case, reason: `the primary of a pull request runs it on {${bindLabel(e.binding.roles, " ")}}, and no shard runs it or one equivalent to it` }));
}

/**
 * What stage 6 runs in a shard, by suite id. A bound test file (one that binds its tests with
 * `bindCases`) runs where the shard holds one of its cases, and gates when one of those executions does:
 * a compatible binding of a case that isn't pinned or a known issue. Every other suite (an unbound file binds its tests
 * itself, a vitest config runs its specs) runs through the shard's presets, gating as its preset does.
 * In the presets' order, then the product's.
 */
function shardSuites(shard: PlannedShard, p: PlannerProduct, bound: ReadonlySet<string>, suitesOf: ReadonlyMap<string, string[]>): PlanSuites {
  const gates = new Map<string, boolean>();
  const mark = (suite: string, gating: boolean) => gates.set(suite, gates.get(suite) === true || gating);
  for (const preset of shard.presets) {
    for (const suite of preset.suites ?? []) {
      const files = p.suites[suite]?.files ?? [];
      if (files.length > 0 && files.every((file) => bound.has(file))) continue;
      mark(suite, preset.gating !== false);
    }
  }
  for (const e of shard.executions) {
    const gating = e.binding.verdict === "compatible" && !e.case.status.pin && !e.case.tags.includes(KNOWN_ISSUE_TAG);
    for (const file of e.files.filter((f) => bound.has(f))) for (const suite of suitesOf.get(file) ?? []) mark(suite, gating);
  }
  const order = [...new Set([...[...shard.presets, ...p.presets].flatMap((preset) => preset.suites ?? []), ...Object.keys(p.suites)])];
  return { gating: order.filter((suite) => gates.get(suite) === true), nonGating: order.filter((suite) => gates.get(suite) === false) };
}

/**
 * `shard` split in two: the suites `takes` picks, with the executions their files carry, as `id`; and
 * the rest, which keeps the shard's id and every other execution.
 */
function splitOff(
  shard: PlannedShard,
  takes: (suite: string) => boolean,
  suites: Readonly<Record<string, PlannerSuite>>,
  id: string,
  reasons: { taken: string; rest: string },
): [PlannedShard, PlannedShard] {
  const of = (keep: (suite: string) => boolean) => ({ gating: shard.suites.gating.filter(keep), nonGating: shard.suites.nonGating.filter(keep) });
  const taken = of(takes);
  const files = new Set([...taken.gating, ...taken.nonGating].flatMap((suite) => suites[suite]?.files ?? []));
  const executions = (moved: boolean) =>
    shard.executions.flatMap((e) => {
      const mine = e.files.filter((file) => files.has(file) === moved);
      return mine.length > 0 ? [{ ...e, files: mine }] : [];
    });
  return [
    { ...shard, id, reason: reasons.taken, suites: taken, executions: executions(true) },
    { ...shard, reason: reasons.rest, suites: of((suite) => !takes(suite)), executions: executions(false) },
  ];
}

/**
 * Each shard but a probe slice, with each speed shard's phases split off it in turn (`<shard>-<id>`,
 * after the shard): the suites placed in them, and the executions their files carry. The rest keeps
 * the shard's id. A speed shard that would take none of what is left, or all of it, isn't split off.
 */
function splitBySpeed(shards: readonly PlannedShard[], speed: readonly SpeedShard[], suites: Readonly<Record<string, PlannerSuite>>): PlannedShard[] {
  return shards.flatMap((shard) => {
    if (shard.slice) return [shard];
    let rest = shard;
    const parts: PlannedShard[] = [];
    for (const s of speed) {
      const takes = (suite: string) => s.phases.includes(suites[suite]?.phase ?? "");
      const left = [...rest.suites.gating, ...rest.suites.nonGating];
      const taken = left.filter(takes).length;
      if (taken === 0 || taken === left.length) continue;
      const id = `${shard.id}-${s.id}`;
      const phases = `phase ${list(s.phases)}`;
      const [part, remaining] = splitOff(rest, takes, suites, id, {
        taken: `${shard.reason}; ${phases}, split off ${shard.id} for speed: ${s.reason}`,
        rest: `${rest.reason}; ${phases} runs in ${id}`,
      });
      parts.push(part);
      rest = remaining;
    }
    if (parts.length === 0) return [shard];
    return [rest, ...parts].map((part) => ({ ...part, speedOf: shard.id }));
  });
}

/** Component → the networks a shard installs it on, in catalog order. */
function shardComponents(shard: PlannedShard): Record<string, string[]> {
  const on = new Map<string, string[]>();
  for (const { instance } of shard.instances) {
    for (const [component, networks] of Object.entries(instance.components) as [Component, string[]][]) {
      for (const network of networks) push(on, component, network);
    }
  }
  return Object.fromEntries([...on].map(([component, networks]) => [component, catalogOrder(networks)]));
}

/** The plan as a plan file (plan.ts), what E2E_PLAN points a run at. */
export function toPlanFile(plan: Plan): PlanFile {
  return {
    version: 1,
    profile: plan.profile.id,
    product: plan.product,
    ...(plan.skipped !== undefined ? { skipped: plan.skipped } : {}),
    ...(plan.unsatisfiable !== undefined ? { unsatisfiable: plan.unsatisfiable } : {}),
    shards: plan.shards.map((shard) => {
      const components = shardComponents(shard);
      return {
        id: shard.id,
        reason: shard.reason,
        networks: shard.networks,
        ...(Object.keys(components).length > 0 ? { components } : {}),
        instances: shard.instances.map(({ instance: i }) => ({
          id: i.id,
          template: i.template,
          networks: [...i.networks],
          connections: i.connections.map((c) => ({ name: c.name, endpoints: [...c.endpoints] as [string, string], topology: c.topology })),
          components: Object.fromEntries(Object.entries(i.components).map(([component, on]) => [component, [...(on ?? [])]])),
        })),
        presets: shard.presets.map((preset) => preset.id),
        ...(shard.speedOf !== undefined ? { speedOf: shard.speedOf } : {}),
        suites: shard.suites,
        executions: shard.executions.map((e) => ({
          product: plan.product,
          case: e.case.id,
          roles: e.binding.roles,
          verdict: e.binding.verdict,
          reason: e.reason,
        })),
      };
    }),
    unrunnable: plan.unrunnable.map((u) => ({ product: plan.product, case: u.case.id, reason: u.reason })),
  };
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/**
 * One line: `<profile> (<product>): <n> shards · <n> executions · <n> can't run anywhere`, and ` — <why>`
 * when the plan is skipped. .github/scripts/generate-report.ts writes the same line from a plan file.
 */
export function summarizePlan(plan: Plan): string {
  const executions = plan.shards.reduce((n, s) => n + s.executions.length, 0);
  const line = `${plan.profile.id} (${plan.product}): ${plural(plan.shards.length, "shard")} · ${plural(executions, "execution")} · ${plan.unrunnable.length} can't run anywhere`;
  return plan.skipped === undefined ? line : `${line} — ${plan.skipped}`;
}

const SCOPE_SHOWN = 10;

/** What the change's paths affect, as lines: the paths that affect the product first, then the rest, by rule. */
function scopeLines(plan: Plan): string[] {
  if (!plan.scope) return [];
  const mine = plan.scope.filter((i) => i.products.includes(plan.product));
  const lines = [`scoped by the diff: ${plural(plan.scope.length, "changed path")}, ${mine.length} affecting ${plan.product}`];
  const byReason = new Map<string, string[]>();
  for (const i of [...mine, ...plan.scope.filter((x) => !mine.includes(x))]) {
    const affected = i.products.length > 0 ? i.products.join(", ") : "no product";
    push(byReason, `${i.rule?.reason ?? "no rule matches, so every product"} (${affected})`, i.path);
  }
  for (const [reason, paths] of byReason) {
    const shown = paths.slice(0, SCOPE_SHOWN);
    lines.push(`  ${reason}: ${list(shown)}${paths.length > shown.length ? `, and ${paths.length - shown.length} more` : ""}`);
  }
  return lines;
}

/** What focus added and why, then each value it can't reach. */
function focusLines(plan: Plan): string[] {
  const from = (paths: readonly string[]) => list(paths.slice(0, 3)) + (paths.length > 3 ? `, and ${paths.length - 3} more` : "");
  return [
    ...(plan.focus ?? []).map((f) => `focus ${f.value} (from ${from(f.from)}): ${f.note}`),
    ...(plan.unsatisfiable ?? []).map((u) => `no e2e path exercises ${u.value}: ${u.reason}`),
  ];
}

const suiteList = (suites: PlanSuites) =>
  [suites.gating.length > 0 ? `gating ${list(suites.gating)}` : "", suites.nonGating.length > 0 ? `non-gating ${list(suites.nonGating)}` : ""]
    .filter(Boolean)
    .join("; ") || "—";

/** The plan for a terminal: its shards and what it leaves out, and with `explain`, every execution and why. */
export function renderPlan(plan: Plan, { explain = false }: { explain?: boolean } = {}): string {
  const executions = plan.shards.reduce((n, s) => n + s.executions.length, 0);
  const { excludeTags, excludePhases, probes } = plan.profile.eligible;
  const leftOut = [...excludeTags.map((t) => `tagged ${t}`), ...excludePhases.map((p) => `in phase ${p}`)];
  const out = [summarizePlan(plan), `  ${plan.profile.description}`, ...scopeLines(plan).map((line) => `  ${line}`)];
  if (plan.skipped !== undefined) return `${out.join("\n")}\n`;
  out.push(
    `  runs implemented cases${leftOut.length > 0 ? `, except those ${leftOut.join(" or ")}` : ""}; probes ${probes ? "run non-gating" : "don't run"}; pinned cases run non-gating`,
  );
  if (isNarrowed(plan.inputs)) {
    const by = [plan.inputs.cases?.length ? `--cases ${plan.inputs.cases.join(",")}` : "", Object.keys(plan.inputs.bind ?? {}).length ? `--bind ${bindLabel(plan.inputs.bind!)}` : ""];
    out.push(`  narrowed by ${by.filter(Boolean).join(" ")}`);
  }
  const lifted = plan.shards.reduce((n, s) => n + s.executions.filter((e) => e.lifted).length, 0);
  if (lifted > 0) out.push(`  ${plan.profile.id} lifts the cases' scheduling requirements, which adds ${plural(lifted, "execution")}`);
  const held = plan.heldBack ?? [];
  if (held.length > 0) out.push(`  the cases' scheduling requirements hold back ${plural(held.length, "execution")}, which the nightly lifts`);
  if (plan.unbound > 0) {
    out.push(`  ${plan.unbound} of the ${executions} executions are in test files not bound to the catalog yet, which bind their tests themselves when they run`);
  }
  for (const s of plan.slices ?? []) out.push(`  the change edits ${s.network}'s catalog entry: ${s.note}`);
  out.push(...focusLines(plan).map((line) => `  ${line}`));

  const suitesOf = new Map<string, string[]>();
  for (const [suite, def] of Object.entries(plan.suites)) for (const file of def.files) push(suitesOf, file, suite);
  for (const shard of plan.shards) {
    const components = Object.entries(shardComponents(shard)).map(([c, on]) => `${c} on ${list(on)}`);
    const pinned = shard.executions.filter((e) => e.case.status.pin).length;
    const probing = shard.executions.filter((e) => e.binding.verdict === "probe").length;
    out.push("", `shard ${shard.id}: ${shard.reason}`);
    out.push(`  networks    ${list(shard.networks) || "—"}`);
    out.push(`  instances   ${list(shard.instances.map((i) => i.instance.id)) || "—"}`);
    out.push(`  components  ${components.join("; ") || "—"}`);
    out.push(`  presets     ${list(shard.presets.map((preset) => preset.id)) || "—"}`);
    out.push(`  suites      ${suiteList(shard.suites)}`);
    for (const u of shard.unwired) out.push(`  not wired   ${u.instance}: ${u.pair.join("↔")}: ${u.reason}`);
    out.push(`  executions  ${shard.executions.length} (${plural(pinned, "pinned", "pinned")}, ${plural(probing, "probe")})`);
    if (!explain) continue;
    const byFile = new Map<string, PlannedExecution[]>();
    for (const e of shard.executions) for (const file of e.files) push(byFile, file, e);
    for (const [file, planned] of byFile) {
      const where = (suitesOf.get(file) ?? []).map((suite) => `suite ${suite}, phase ${plan.suites[suite].phase ?? "—"}`);
      out.push("", `    ${file} (${where.join("; ")})`);
      for (const e of planned) out.push(`      ${e.case.id}  {${bindLabel(e.binding.roles, " ")}}  ${e.reason}`);
    }
  }

  if (explain && held.length > 0) {
    out.push("", `held back by scheduling requirements (${held.length}):`);
    for (const e of held) out.push(`  ${e.case.id}  {${bindLabel(e.binding.roles, " ")}}  ${e.reason}`);
  }
  if (plan.excluded.length > 0) {
    const byReason = new Map<string, string[]>();
    for (const x of plan.excluded) push(byReason, x.reason, x.case.id);
    out.push("", `left out by the profile (${plan.excluded.length}):`);
    for (const [reason, ids] of byReason) out.push(`  ${reason}: ${list(ids)}`);
  }
  out.push("", `can't run anywhere (${plan.unrunnable.length})${plan.unrunnable.length > 0 ? ":" : ""}`);
  for (const u of plan.unrunnable) out.push(`  ${u.case.id}  ${u.reason}`);
  return `${out.join("\n")}\n`;
}

const cell = (text: string) => text.replace(/\|/g, "\\|");

/** The plan as markdown, for a CI job summary: the summary line, the scope, the shards, what can't run, and the plan-time check. */
export function renderPlanMarkdown(plan: Plan, gaps: readonly UncoveredValue[] | undefined): string {
  const out = [`### Plan: ${summarizePlan(plan)}`, "", plan.profile.description];
  const scope = scopeLines(plan);
  if (scope.length > 0) out.push("", `${scope[0]}:`, "", ...scope.slice(1).map((line) => `- ${line.trim()}`));
  if (plan.skipped !== undefined) {
    out.push("", `No shard: ${plan.skipped}, so this run starts no cluster.`);
    return `${out.join("\n")}\n`;
  }
  if ((plan.slices ?? []).length > 0) {
    out.push("", "Networks whose catalog entries the change adds or edits:", "", ...plan.slices!.map((s) => `- ${s.network}: ${s.note}`));
  }
  const focus = focusLines(plan);
  if (focus.length > 0) out.push("", "Focus:", "", ...focus.map((line) => `- ${line}`));
  out.push("", "| Shard | Networks | Instances | Suites | Executions |", "|---|---|---|---|---|");
  for (const shard of plan.shards) {
    // Code spans: an id like `star[besu1](besu2,hiero1)` would render as a link.
    const instances = shard.instances.map((i) => `\`${i.instance.id}\``);
    const speed = shard.speedOf !== undefined && shard.speedOf !== shard.id ? ` (speed shard of \`${shard.speedOf}\`)` : "";
    out.push(`| \`${shard.id}\`${speed} | ${list(shard.networks)} | ${cell(list(instances)) || "—"} | ${cell(suiteList(shard.suites))} | ${shard.executions.length} |`);
  }
  if (plan.unrunnable.length > 0) {
    out.push("", `<details><summary>Can't run anywhere (${plan.unrunnable.length})</summary>`, "", "| Case | Why |", "|---|---|");
    for (const u of plan.unrunnable) out.push(`| ${u.case.id} | ${cell(u.reason)} |`);
    out.push("", "</details>");
  }
  const dropped = plan.primaryGaps ?? [];
  if (gaps === undefined) out.push("", "Plan-time check: skipped, the inputs narrow the plan.");
  else if (gaps.length + dropped.length === 0) out.push("", "Plan-time check: passed.");
  if (gaps !== undefined && gaps.length > 0) {
    out.push("", `Plan-time check: ${plural(gaps.length, "capability value")} in the plan's shards with no planned execution:`, "", ...gaps.map((gap) => `- ${describeGap(gap)}`));
  }
  if (gaps !== undefined && dropped.length > 0) {
    out.push("", `Plan-time check: the plan drops ${plural(dropped.length, "execution")} of the pull request's primary:`, "", ...dropped.map((g) => `- ${g.case.id}: ${g.reason}`));
  }
  return `${out.join("\n")}\n`;
}
