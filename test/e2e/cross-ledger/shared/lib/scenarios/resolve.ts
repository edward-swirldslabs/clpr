/**
 * Pure helpers over a product's presets: pick the selected presets, compute the networks and
 * components they need, the scenario instances the run wires on them, and the suites to run.
 *
 * These are the functions the stage orchestrators and test runners call so the preset catalog
 * stays the single source of truth (no hand-maintained lists).
 */

import { PRESETS } from "#catalog/presets.js";
import { expandTopologies, type ScenarioInstance } from "#catalog/topologies.js";
import type { ProvisionedScenario } from "../state.js";
import { resolveNetworks } from "./networks.js";
import type { ExtraComponent, PresetDef, ProductWiring, WiredPair } from "./types.js";

/**
 * Select presets from a catalog. With no `selection`, returns the default set (every preset whose
 * `enabledByDefault` is not false). With a selection, returns exactly those ids (including
 * otherwise-disabled ones), in catalog order.
 */
export function selectPresets(catalog: readonly PresetDef[], selection?: readonly string[]): PresetDef[] {
  if (!selection || selection.length === 0) {
    return catalog.filter((s) => s.enabledByDefault !== false);
  }
  const wanted = new Set(selection);
  const chosen = catalog.filter((s) => wanted.has(s.id));
  const missing = [...wanted].filter((id) => !catalog.some((s) => s.id === id));
  if (missing.length > 0) {
    const available = catalog.map((s) => `  ${s.id}`).sort().join("\n");
    const hints = otherProductHints(catalog, missing);
    throw new Error(`Unknown scenario id(s): ${missing.join(", ")}\n\n${hints}Available presets:\n${available}`);
  }
  return chosen;
}

/**
 * One line per id that is another product's preset: each product's workflow only knows its own
 * presets, so dispatching one with the other product's id is the likely mistake.
 */
function otherProductHints(catalog: readonly PresetDef[], missing: readonly string[]): string {
  const product = catalog[0]?.product;
  const allPresets: Record<string, { product: string }> = PRESETS;
  const lines = missing.flatMap((id) => {
    const owner = allPresets[id]?.product;
    if (!owner || owner === product) return [];
    return [`${id} is a preset of ${owner}, not ${product}: run it with e2e-report-${owner}.yml or npm run ${owner}:*`];
  });
  return lines.length > 0 ? `${lines.join("\n")}\n\n` : "";
}

/** Networks needed by the given presets (catalog order, de-duplicated). */
export function requiredNetworks(presets: readonly PresetDef[]): string[] {
  return resolveNetworks(presets.map((s) => [...s.networks]));
}

/**
 * Optional stage-3 components needed by the given presets (first-seen order, de-duplicated).
 *
 * A preset without `components` contributes nothing, so a CLPR preset yields an empty list. The
 * deploy stage gates optional work on this rather than deploying everything for every run.
 */
export function requiredComponents(presets: readonly PresetDef[]): ExtraComponent[] {
  const seen = new Set<ExtraComponent>();
  for (const s of presets) {
    for (const c of s.components ?? []) seen.add(c);
  }
  return [...seen];
}

/** What a run wires. */
export interface RunWiring {
  /** In preset order, each once. */
  instances: ScenarioInstance[];
  /** Instances left out because nothing wires one of their pairs. */
  unwired: { instance: string; pair: [string, string]; reason: string }[];
  /** The pairs wired on the wiring primitives, in first-seen order. */
  pairs: WiredPair[];
}

/**
 * The scenario instances a run wires: each preset's topology instances on its networks (narrowed to
 * `networks`, setup's `--networks`, when given) and the curated instances it names, with the run's
 * components installed. A pair the product's wiring can't wire is left out, with the reason.
 */
export function runInstances(
  presets: readonly PresetDef[],
  { networks, wiring }: { networks?: readonly string[]; wiring?: ProductWiring } = {},
): RunWiring {
  const up = networks ?? requiredNetworks(presets);
  const components = requiredComponents(presets);
  const run: RunWiring = { instances: [], unwired: [], pairs: [] };
  const seen = new Set<string>();
  for (const preset of presets) {
    const on = preset.networks.filter((id) => up.includes(id));
    for (const instance of expandTopologies(preset.product, on, { components, curated: preset.curated })) {
      if (seen.has(instance.id)) continue;
      seen.add(instance.id);
      const direct = instance.connections;
      const refused = wiring
        ? direct
            .map((c) => ({ endpoints: c.endpoints, how: wiring.pair(...c.endpoints, up) }))
            .find((x) => typeof x.how === "object")
        : undefined;
      if (refused && typeof refused.how === "object") {
        run.unwired.push({ instance: instance.id, pair: refused.endpoints, reason: refused.how.unwired });
        continue;
      }
      run.instances.push(instance);
    }
  }
  run.pairs = wiredPairs(run.instances, wiring, up);
  return run;
}

/**
 * The pairs the wiring primitives wire for `instances` on the networks `up`, each with the channels
 * its instances name: their direct connections, in first-seen order.
 */
export function wiredPairs(
  instances: readonly Pick<ScenarioInstance, "connections">[],
  wiring: ProductWiring | undefined,
  up: readonly string[],
): WiredPair[] {
  const pairs: WiredPair[] = [];
  for (const instance of instances) {
    for (const c of instance.connections) {
      if (wiring?.pair(...c.endpoints, up) !== "primitives") continue;
      const [a, b] = c.endpoints;
      let pair = pairs.find((p) => p.a === a && p.b === b);
      if (!pair) {
        pair = { a, b, channels: [] };
        pairs.push(pair);
      }
      if (!pair.channels.includes(c.name)) pair.channels.push(c.name);
    }
  }
  return pairs;
}

/** What setup provisions, by scenario instance id: each instance's networks, connections and components. */
export function provisionedRecord(run: RunWiring): Record<string, ProvisionedScenario> {
  return Object.fromEntries(
    run.instances.map((i) => [
      i.id,
      {
        product: i.product,
        networks: [...i.networks],
        connections: i.connections.map((c) => ({ ...c, endpoints: [...c.endpoints] as [string, string] })),
        extraComponents: Object.keys(i.components) as ExtraComponent[],
      },
    ]),
  );
}

/**
 * Split the selected presets' suites into gating vs non-gating, preserving order. A preset without
 * `suites` contributes nothing (provisioning-only).
 */
export function planSuites(presets: readonly PresetDef[]): { gating: string[]; nonGating: string[] } {
  const gating: string[] = [];
  const nonGating: string[] = [];
  for (const s of presets) {
    for (const suite of s.suites ?? []) {
      (s.gating === false ? nonGating : gating).push(suite);
    }
  }
  return { gating, nonGating };
}

/**
 * Map the selected presets' suite ids to the vitest targets the test runners execute, split gating
 * vs non-gating like `planSuites`.
 *
 * Fails loudly. Every suite id that is missing from `suiteFiles`, maps to an empty string, or maps
 * to a path that doesn't exist is collected, and all of them are thrown as one error naming the
 * preset and id. Dropping them quietly is how a declared suite used to vanish from a run that still
 * went green (a suite id mapped to "" and never ran).
 *
 * Each path appears once, in first-seen order, and a path already gating is not repeated as
 * non-gating. Two selected presets can share a suite; running it twice gains nothing, and the
 * second run would overwrite the first's report artifact, which is named after the file.
 *
 * `exists` is injected so this stays pure; the planner passes a filesystem check.
 */
export function resolveSuitePaths(
  presets: readonly PresetDef[],
  suiteFiles: Record<string, string>,
  exists: (file: string) => boolean,
): { gating: string[]; nonGating: string[] } {
  const problems: string[] = [];
  const gating: string[] = [];
  const nonGating: string[] = [];
  for (const s of presets) {
    for (const id of s.suites ?? []) {
      const where = `scenario "${s.id}" suite "${id}"`;
      if (!Object.hasOwn(suiteFiles, id)) {
        problems.push(`${where}: not in SUITE_FILES`);
        continue;
      }
      const file = suiteFiles[id];
      if (!file) {
        problems.push(`${where}: maps to an empty path`);
        continue;
      }
      if (!exists(file)) {
        problems.push(`${where}: maps to "${file}", which does not exist`);
        continue;
      }
      const list = s.gating === false ? nonGating : gating;
      if (!list.includes(file)) list.push(file);
    }
  }
  if (problems.length > 0) {
    throw new Error(`Unresolvable test suite(s):\n  ${problems.join("\n  ")}`);
  }
  return { gating, nonGating: nonGating.filter((file) => !gating.includes(file)) };
}
