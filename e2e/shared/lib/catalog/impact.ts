/**
 * Change impact: which products a change's paths can affect, by a repo's impact rules
 * (catalog/impact.ts), what a sibling's change focuses on, and which networks' catalog entries a change
 * adds or edits. The planner applies all three: a product no changed path affects plans nothing, a
 * focus adds the shards that exercise it, and an edited network runs its probe slice.
 *
 * Each path takes the first rule that matches it, and a path no rule matches affects every product the
 * map lists, as `unmapped`. The products a change affects are the union over its paths.
 */

import { isDeepStrictEqual } from "node:util";
import { IMPACT, IMPACT_MAPS, type ImpactMap, type ImpactRule, type ImpactScope } from "#catalog/impact.js";
import type { Product } from "../paths.js";
import { covers } from "./inventory.js";

/** What one changed path affects, and the rule that says so (none: no rule matches it, so `unmapped`). */
export interface PathImpact {
  path: string;
  products: readonly Product[];
  scope: ImpactScope | "unmapped";
  rule?: ImpactRule;
}

/** The map of `repo` (default: this repo's), or, for a repo with none, an empty one: each of its paths is `unmapped`. */
export function impactMapFor(repo: string = IMPACT.repo): ImpactMap {
  return IMPACT_MAPS[repo] ?? { repo, products: IMPACT.products, rules: [] };
}

const escape = (text: string) => text.replace(/[.+^$()|[\]\\]/g, "\\$&");

/**
 * A glob as a regular expression: `**` matches any run of path segments, `*` and `?` stay within one
 * segment, and `{a,b}` is either. Unlike most shells, a wildcard matches a leading dot too, so `**` reaches
 * `.github/` and `*.md` matches `.x.md`.
 */
export function globToRegExp(glob: string): RegExp {
  let out = "";
  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i];
    if (ch === "*" && glob[i + 1] === "*") {
      i++;
      if (glob[i + 1] === "/") {
        i++;
        out += "(?:.*/)?";
      } else out += ".*";
    } else if (ch === "*") out += "[^/]*";
    else if (ch === "?") out += "[^/]";
    else if (ch === "{") {
      const end = glob.indexOf("}", i);
      if (end < 0) throw new Error(`glob "${glob}": "{" without "}"`);
      out += `(?:${glob
        .slice(i + 1, end)
        .split(",")
        .map((alt) => globToRegExp(alt).source.slice(1, -1))
        .join("|")})`;
      i = end;
    } else out += escape(ch);
  }
  return new RegExp(`^${out}$`);
}

const compiled = new Map<string, RegExp>();
const matcher = (glob: string) => {
  let re = compiled.get(glob);
  if (!re) compiled.set(glob, (re = globToRegExp(glob)));
  return re;
};

/** The rule that decides `path`: the first whose globs match it. */
export function ruleFor(map: ImpactMap, path: string): ImpactRule | undefined {
  return map.rules.find((rule) => rule.paths.some((glob) => matcher(glob).test(path)));
}

/** What each of `paths` affects. */
export function impactOf(map: ImpactMap, paths: readonly string[]): PathImpact[] {
  return paths.map((path) => {
    const rule = ruleFor(map, path);
    return rule ? { path, products: rule.products ?? map.products, scope: rule.scope, rule } : { path, products: map.products, scope: "unmapped" };
  });
}

/** Whether a change of `paths` can affect `product`'s run, and the paths that do. */
export function affects(map: ImpactMap, paths: readonly string[], product: Product): { affected: boolean; by: PathImpact[]; impact: PathImpact[] } {
  const impact = impactOf(map, paths);
  const by = impact.filter((i) => i.products.includes(product));
  return { affected: by.length > 0, by, impact };
}

/**
 * The networks whose catalog entries (catalog/networks.ts, NETWORKS) the change from `base` to `head`
 * adds or edits, in `head`'s order. A network the change removes is left out: nothing runs on it.
 */
export function editedNetworks(base: Readonly<Record<string, unknown>>, head: Readonly<Record<string, unknown>>): string[] {
  return Object.keys(head).filter((id) => !Object.hasOwn(base, id) || !isDeepStrictEqual(base[id], head[id]));
}

/** What a change focuses on for one product: capability values, each with the paths (or `--focus`) that name it, and the broad paths. */
export interface Focus {
  values: Map<string, string[]>;
  /** The `shared` and `unmapped` paths: each adds every `pr`-stage network shard and the probe slices below. */
  broad: string[];
}

/** The focus of `impact`'s paths that affect `product`, and of the values a run names (`--focus`). */
export function focusOf(impact: readonly PathImpact[], product: Product, named: readonly string[] = []): Focus {
  const focus: Focus = { values: new Map(), broad: [] };
  const add = (value: string, from: string) => focus.values.set(value, [...(focus.values.get(value) ?? []), from]);
  for (const value of named) add(value, "--focus");
  for (const i of impact.filter((x) => x.products.includes(product))) {
    if (i.scope === "shared" || i.scope === "unmapped") focus.broad.push(i.path);
    else if (i.scope !== "none") for (const value of i.rule?.affects ?? []) add(value, i.path);
  }
  return focus;
}

/** Whether `present` (`axis:value` strings) provides `ref`: a value at or below it, or, with `*`, any value it matches. */
export function provides(present: ReadonlySet<string>, ref: string): boolean {
  if (!ref.includes("*")) return covers(present, ref);
  const re = new RegExp(`^${ref.split("*").map(escape).join(".*")}$`);
  return [...present].some((value) => re.test(value));
}
