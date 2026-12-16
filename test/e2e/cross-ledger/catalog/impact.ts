/**
 * Impact rules: which runs a change to a repo's paths can affect, so a run skips what a change can't
 * reach, and adds what it can. A repo's rules live in impact/<repo>.ts, registered in IMPACT_MAPS.
 *   - This repo's decide which products a pull request or a push to it runs: a product no changed path
 *     affects plans nothing, and its job starts no cluster.
 *   - A sibling's (the repo whose change a cross-repo run tests) add focus: every sibling PR plans the
 *     `pr` baseline of each product its map lists, and its paths' `affects` and `scope` add to it.
 *     A sibling with no map maps every path to `unmapped`, which is broad.
 *
 * A map only narrows a run where a rule says so. A path no rule matches affects every product the
 * repo serves, and in a sibling is `unmapped`, so a missing rule costs minutes, never a missed regression.
 *
 * Data only, so the catalog engine reads it without importing product code: shared/lib/catalog/impact.ts
 * applies it. How to change it: catalog/README.md, "Changing what runs when".
 */

import type { Product } from "#shared/paths.js";
import CLPR_E2E from "./impact/clpr-e2e.js";

/**
 * What a sibling's change to a path adds to its baseline (03-run-profiles.md, §3.4):
 *   - `specific`: the cases that exercise the values it `affects`, in the shards whose networks provide them;
 *   - `component`: the cases that require the component it `affects` (`component:<id>`);
 *   - `shared`: the network shard of each network at stage `pr`, and the probe slice of each network below it;
 *   - `none`: nothing; no run reads the path.
 * A path no rule matches is `unmapped`, which adds what `shared` does. This repo's paths add no focus.
 */
export type ImpactScope = "specific" | "component" | "shared" | "none";

export interface ImpactRule {
  /** Repo-relative globs: `**` crosses directories, `*` and `{a,b}` stay within one. */
  paths: readonly string[];
  /** The products whose runs a matching path can change: none for a path no run reads. Default: the map's. */
  products?: readonly Product[];
  /**
   * The capability values a matching path implements (`prover:qbft`, `proof:hiero`). `*` matches
   * any run of characters within a value (`verifier:*@solidity`). Required for `specific` and `component`.
   */
  affects?: readonly string[];
  scope: ImpactScope;
  /** Why, as the plan's scope note says it. */
  reason: string;
}

export interface ImpactMap {
  repo: string;
  /** The products the repo's changes can reach: what a path no rule matches affects. */
  products: readonly Product[];
  /** Tried in order for each path; the first that matches decides. */
  rules: readonly ImpactRule[];
}

/** This repo's map, which the planner applies to a pull request's or a push's changed paths. */
export const IMPACT: ImpactMap = CLPR_E2E;

/** Every repo's map, by repo. A repo missing here has none: each of its paths is `unmapped`. */
export const IMPACT_MAPS: Readonly<Record<string, ImpactMap>> = Object.fromEntries([CLPR_E2E].map((map) => [map.repo, map]));
