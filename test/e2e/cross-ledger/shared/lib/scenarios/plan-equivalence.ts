/**
 * Plan equivalence for test files bound with `bindCases`: what the local plan holds for an area when given
 * presets are provisioned, and which of the executions a file ran before it was bound the plan still holds,
 * as they are or through an equivalent binding (equal signatures, shared/lib/catalog/inventory.ts). Each
 * product's `test/spec/bindings.spec.ts` pins its migrated files with these.
 *
 * An execution is written `<case> <role=network …>`, its roles in name order (`bindingKey`).
 */

import { toCapabilities } from "../catalog/instances.js";
import { signature } from "../catalog/inventory.js";
import { matchCase, type ScenarioCapabilities } from "../catalog/match.js";
import { readCatalog, type AreaFile } from "../catalog/parse.js";
import { bindingKey, localExecutions } from "../catalog/plan.js";
import { runInstances, selectPresets } from "./resolve.js";
import type { SuiteCatalog } from "./types.js";

export interface PlanEquivalence {
  /** What the local plan holds for `area` when `presets` (default: the default presets) are provisioned, sorted. */
  planned(area: string, presets?: readonly string[]): string[];
  /** The executions of `before` the local plan holds neither as they are nor through an equivalent binding. */
  uncovered(area: string, before: readonly string[], presets?: readonly string[]): string[];
}

export function planEquivalence(catalog: SuiteCatalog): PlanEquivalence {
  const { areas } = readCatalog();

  const areaOf = (area: string): AreaFile => {
    const file = areas.find((a) => a.area === area);
    if (!file) throw new Error(`no area ${area}`);
    return file;
  };

  const instancesOf = (presets?: readonly string[]): ScenarioCapabilities[] =>
    runInstances(selectPresets(catalog.presets, presets), { wiring: catalog.wiring }).instances.map(toCapabilities);

  const planned = (area: string, presets?: readonly string[]): string[] =>
    localExecutions(areaOf(area), instancesOf(presets))
      .map((e) => `${e.case} ${bindingKey(e.roles)}`)
      .sort();

  const uncovered = (area: string, before: readonly string[], presets?: readonly string[]): string[] => {
    const file = areaOf(area);
    const instances = instancesOf(presets);
    const signatureOf = new Map<string, string>();
    for (const c of file.cases) {
      for (const s of instances) {
        for (const b of matchCase(c, s)) {
          const key = `${c.id} ${bindingKey(b.roles)}`;
          if (!signatureOf.has(key)) signatureOf.set(key, `${c.id} ${signature(c, s, b)}`);
        }
      }
    }
    const held = new Set(planned(area, presets).map((e) => signatureOf.get(e)));
    return before.filter((e) => !signatureOf.has(e) || !held.has(signatureOf.get(e)));
  };

  return { planned, uncovered };
}

/** `<case> <role=network …>` for each case, in both directions between `a` and `b`, with only these two roles. */
export const bothWays = (cases: readonly string[], a: string, b: string): string[] =>
  cases.flatMap((c) => [`${c} destination=${b} source=${a}`, `${c} destination=${a} source=${b}`]);

/** `<case> <role=network …>` for each case, from `a` to `b`, with only these two roles. */
export const oneWay = (cases: readonly string[], a: string, b: string): string[] =>
  cases.map((c) => `${c} destination=${b} source=${a}`);
