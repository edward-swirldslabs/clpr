/**
 * Cases that build on earlier ones (`buildsOn`): a case that uses state an earlier case of its area leaves behind
 * runs, on each of its bindings, with each of those earlier cases that binds there, and needs one of them to. Its
 * test file registers it after them, so they run first.
 *
 * A plan decides each case on its own: equivalence, a profile's exclusions, scheduling requirements and a narrowing
 * can each keep an earlier case off a binding its later case runs on. Both plans close their executions over
 * `buildsOn` afterwards (planner.ts, plan.ts), whatever kept the earlier case off.
 */

import { missingHandles } from "./handles.js";
import { bindingKey, matchCase, type Binding, type ScenarioCapabilities } from "./match.js";
import { hasSchedule, withSchedule, type TestCase } from "./parse.js";

/** What a plan holds a case to on the bindings it plans. */
export interface BindingRules {
  /** The case's scheduling requirements hold (`schedule:`). */
  scheduling: boolean;
  /** A probe binding may run. */
  probes: boolean;
}

/** The binding of `c` on `capabilities` with exactly `roles`, under `rules`: none where it doesn't bind there. */
export function bindingWith(
  c: TestCase,
  capabilities: ScenarioCapabilities,
  roles: Readonly<Record<string, string>>,
  rules: BindingRules,
): Binding | undefined {
  const key = bindingKey(roles);
  const pattern = rules.scheduling && hasSchedule(c) ? withSchedule(c) : c;
  return matchCase(pattern, capabilities).find(
    (b) =>
      bindingKey(b.roles) === key &&
      (rules.probes || b.verdict === "compatible") &&
      missingHandles(c.roles, b.roles, (network) => capabilities.networks[network]).length === 0,
  );
}

/** How a plan's executions are read and made, for `closeBuildsOn`. */
export interface Closure<E> {
  caseOf(e: E): TestCase;
  rolesOf(e: E): Readonly<Record<string, string>>;
  /** The case `id` of the area `later` belongs to. */
  caseIn(later: TestCase, id: string): TestCase | undefined;
  /** An execution of `earlier` on the binding of `of`, an execution of a case that builds on it: none where it doesn't bind there. */
  add(earlier: TestCase, of: E): E | undefined;
}

/**
 * `executions` closed over `buildsOn`. For each execution of a case that builds on others, each of those with no
 * execution on its binding gets one where it binds there; the added executions are closed in turn. An execution of
 * a case none of whose earlier cases binds on its binding can't run, so it is dropped.
 */
export function closeBuildsOn<E>(executions: readonly E[], io: Closure<E>): { executions: E[]; added: E[]; dropped: E[] } {
  const out = [...executions];
  const held = new Set(out.map((e) => `${io.caseOf(e).id} ${bindingKey(io.rolesOf(e))}`));
  const added: E[] = [];
  const dropped = new Set<E>();
  // The loop reaches what it adds, so a chain of cases closes too.
  for (let i = 0; i < out.length; i++) {
    const e = out[i];
    const later = io.caseOf(e);
    if (!later.buildsOn) continue;
    const key = bindingKey(io.rolesOf(e));
    let runs = false;
    for (const id of later.buildsOn) {
      if (held.has(`${id} ${key}`)) {
        runs = true;
        continue;
      }
      const earlier = io.caseIn(later, id);
      const execution = earlier && io.add(earlier, e);
      if (!execution) continue;
      held.add(`${id} ${key}`);
      out.push(execution);
      added.push(execution);
      runs = true;
    }
    if (!runs) dropped.add(e);
  }
  return { executions: out.filter((e) => !dropped.has(e)), added, dropped: [...dropped] };
}

/** The case IDs `later` builds on that `ids` (the cases planned on one of its bindings) lacks all of: none when one is there. */
export function missingEarlier(later: Pick<TestCase, "buildsOn">, ids: ReadonlySet<string>): string[] {
  const earlier = later.buildsOn ?? [];
  return earlier.some((id) => ids.has(id)) ? [] : earlier;
}
