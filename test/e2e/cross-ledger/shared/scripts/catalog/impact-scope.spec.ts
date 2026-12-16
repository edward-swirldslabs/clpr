/**
 * The guard on this repo's impact rules (catalog/impact/clpr-e2e.ts): no run reaches a file they scope
 * to no product. A wrong rule would skip the run a change can break.
 *
 * What runs for a product: every tracked file whose rule gives it that product, except
 *   - the specs (`*.spec.ts`) and shared/test/: every product's unit suite runs the same shared specs,
 *     so a change that breaks one fails the run of the product it is scoped to as well;
 *   - shared/scripts/catalog/: plan-time tooling, which reads the presets to plan and runs
 *     before any cluster. It is a barrier: nothing is followed into it.
 * From those files, the guard follows
 *   - TypeScript imports (static, dynamic, `import type`), through relative paths and the #clpr,
 *     #shared and #catalog aliases, from any file;
 *   - repo paths named in a shell script or YAML file under clpr/ (an existing file or
 *     directory, outside comment lines). Shared scripts branch on $PRODUCT, so a path one names may run
 *     for one product only: the guard doesn't follow them, and a file only a shared script runs needs
 *     reading by hand before a rule scopes it to one product.
 */

import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { IMPACT } from "#catalog/impact.js";
import { impactOf, ruleFor } from "#shared/catalog/impact.js";
import { PROJECT_DIR } from "#shared/paths.js";
import type { Product } from "#shared/paths.js";

const FILES = execFileSync("git", ["ls-files"], { cwd: PROJECT_DIR, encoding: "utf8" })
  .split("\n")
  .filter((file) => file && fs.existsSync(path.join(PROJECT_DIR, file)));
const TRACKED = new Set(FILES);
const SCOPE = new Map(impactOf(IMPACT, FILES).map((i) => [i.path, i.products]));

const BARRIER = "shared/scripts/catalog/";
const runsNothing = (file: string) => file.endsWith(".spec.ts") || file.startsWith("shared/test/") || file.startsWith(BARRIER);
const isCode = (file: string) => /\.(ts|mts|mjs)$/.test(file);
const isScript = (file: string) => /\.(sh|ya?ml)$/.test(file) && file.startsWith("clpr/");

const ALIASES: Record<string, string> = { "#clpr/": "clpr/lib/", "#shared/": "shared/lib/", "#catalog/": "catalog/" };

/** The tracked file an import specifier names, if it names one. */
function resolveImport(from: string, specifier: string): string | undefined {
  const alias = Object.keys(ALIASES).find((a) => specifier.startsWith(a));
  let target: string;
  if (alias) target = ALIASES[alias] + specifier.slice(alias.length);
  else if (specifier.startsWith(".")) target = path.posix.normalize(path.posix.join(path.posix.dirname(from), specifier));
  else return undefined;
  const candidates = [target, target.replace(/\.js$/, ".ts"), target.replace(/\.mjs$/, ".mts"), `${target}.ts`, `${target}/index.ts`];
  return candidates.find((c) => TRACKED.has(c));
}

const IMPORT = /(?:\bimport|\bexport)\s[^'";]*?\bfrom\s*["']([^"']+)["']|\bimport\s*\(\s*["']([^"']+)["']\s*\)|\bimport\s*["']([^"']+)["']/g;
const REPO_PATH = /(?<![\w$.-])((?:\.\.\/)+[\w./-]+|(?:clpr|shared|catalog)\/[\w./-]+)/g;

/** The files `file` reaches in one step. */
function edges(file: string): string[] {
  const text = fs.readFileSync(path.join(PROJECT_DIR, file), "utf8");
  const out = new Set<string>();
  if (isCode(file)) {
    for (const m of text.matchAll(IMPORT)) {
      const target = resolveImport(file, m[1] ?? m[2] ?? m[3]);
      if (target) out.add(target);
    }
  }
  if (isScript(file)) {
    const code = text
      .split("\n")
      .filter((line) => !/^\s*#/.test(line))
      .join("\n");
    for (const m of code.matchAll(REPO_PATH)) {
      const token = m[1].replace(/[./]+$/, "");
      const target = token.startsWith("..") ? path.posix.normalize(path.posix.join(path.posix.dirname(file), token)) : token;
      // A directory reaches every file under it. Naming prose in a script runs nothing, and the test
      // catalog's files are read by directory, under rules of their own.
      const named = TRACKED.has(target) ? [target] : FILES.filter((f) => f.startsWith(`${target}/`));
      for (const f of named) if (!f.endsWith(".md")) out.add(f);
    }
  }
  return [...out];
}

const EDGES = new Map<string, string[]>();
const edgesOf = (file: string) => {
  let found = EDGES.get(file);
  if (!found) EDGES.set(file, (found = edges(file)));
  return found;
};

/** Every file reached from `roots`, each with the file it was first reached from. */
function reach(roots: readonly string[]): Map<string, string | undefined> {
  const from = new Map<string, string | undefined>(roots.map((r) => [r, undefined]));
  const queue = [...roots];
  while (queue.length > 0) {
    const file = queue.shift()!;
    for (const next of edgesOf(file)) {
      if (from.has(next) || next.startsWith(BARRIER)) continue;
      from.set(next, file);
      queue.push(next);
    }
  }
  return from;
}

const chain = (from: Map<string, string | undefined>, file: string) => {
  const steps = [file];
  for (let at = from.get(file); at !== undefined; at = from.get(at)) steps.unshift(at);
  return steps.join(" → ");
};

/** The files that run for some product other than `product` (any product, for none). */
const rootsBesides = (product: Product | undefined) =>
  FILES.filter((file) => !runsNothing(file) && (SCOPE.get(file) ?? []).some((p) => p !== product));

/** The files the rules scope to `products` exactly. */
const scopedTo = (products: readonly Product[]) =>
  FILES.filter((file) => {
    const scope = SCOPE.get(file) ?? [];
    return scope.length === products.length && products.every((p) => scope.includes(p));
  });

describe("this repo's impact rules", () => {
  it("scope to no product nothing a run reaches", () => {
    const reached = reach(rootsBesides(undefined));
    const wrong = scopedTo([]).filter((file) => reached.has(file));
    expect(wrong.map((file) => chain(reached, file))).toEqual([]);
  });

  it("each match some tracked file", () => {
    for (const rule of IMPACT.rules) {
      expect(
        FILES.some((file) => ruleFor(IMPACT, file) === rule),
        rule.reason,
      ).toBe(true);
    }
  });
});
