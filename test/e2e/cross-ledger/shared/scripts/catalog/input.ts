/**
 * What `catalog:check` and `catalog:report` read, gathered from the product. This is where product
 * data meets the catalog engine: the engine under shared/lib/catalog/ never imports a product, so
 * this module reads each product's presets, the instances its wiring wires for them, and its suite
 * files, and hands them over.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import * as clpr from "../../../clpr/scenarios.js";
import { scanBindings } from "#shared/catalog/bindings.js";
import { collectTitles, type TestTitle } from "#shared/catalog/collect.js";
import { toCatalogScenario, type CatalogScenario } from "#shared/catalog/instances.js";
import type { CatalogInput } from "#shared/catalog/inventory.js";
import { readCatalog } from "#shared/catalog/parse.js";
import type { PlannerProduct } from "#shared/catalog/planner.js";
import { PROJECT_DIR } from "#shared/paths.js";
import { runInstances, selectPresets } from "#shared/scenarios/resolve.js";
import type { SuiteCatalog } from "#shared/scenarios/types.js";

/** The product catalogs. */
export const PRODUCTS: readonly SuiteCatalog[] = [clpr.CATALOG];

/** The directories that hold product code, which the engine never imports. */
export const PRODUCT_DIRS = ["clpr"];

/** The vitest config a product's test files run under. */
const e2eConfig = (product: string) => `${product}/vitest.config.ts`;

/** The vitest config a suite's files run under: the product's, or the config the suite is mapped to. */
const configOf = (product: string, target: string) => (target.endsWith(".test.ts") ? e2eConfig(product) : target);

/**
 * Suite id → the files of this repo it runs. A suite mapped to a vitest config runs every file its
 * `include` matches; one whose config is rooted in another checkout runs none of this repo's.
 */
async function filesOfSuites(suiteFiles: Record<string, string>): Promise<Record<string, string[]>> {
  const files: Record<string, string[]> = {};
  for (const [suite, target] of Object.entries(suiteFiles)) {
    if (target.endsWith(".test.ts")) {
      files[suite] = [target];
      continue;
    }
    const { default: config } = (await import(pathToFileURL(path.join(PROJECT_DIR, target)).href)) as {
      default: { root?: string; test?: { include?: string[] } };
    };
    if (config.root !== undefined && path.resolve(config.root) !== path.resolve(PROJECT_DIR)) {
      files[suite] = [];
      continue;
    }
    files[suite] = fs.globSync(config.test?.include ?? [], { cwd: PROJECT_DIR }).sort();
  }
  return files;
}

/**
 * The titles of `files` under `config`. One file failing to collect fails the whole list, so then they are
 * listed one by one, to name it and keep the others' titles.
 */
async function collectConfig(config: string, files: string[], failures: { file: string; message: string }[]): Promise<TestTitle[]> {
  const collected = await collectTitles(PROJECT_DIR, config, files);
  if (!collected.failure) return collected.titles;
  const titles: TestTitle[] = [];
  for (const file of files) {
    const one = await collectTitles(PROJECT_DIR, config, [file]);
    titles.push(...one.titles);
    if (one.failure) failures.push({ file, message: one.failure });
  }
  return titles;
}

/**
 * The parsed test catalog, every preset of `products` (both, by default) with the instances it wires,
 * the titles of every test its suites run, the binding rules of their e2e files, and what the planner reads
 * of each product. vitest lists the titles, each file under the config its suite runs it with, unless
 * `collect` is false, which leaves them out.
 */
export async function loadCatalogInput({
  collect = true,
  products = PRODUCTS,
}: { collect?: boolean; products?: readonly SuiteCatalog[] } = {}): Promise<CatalogInput> {
  const { areas, problems } = readCatalog();
  const scenarios: CatalogScenario[] = [];
  const planned: PlannerProduct[] = [];
  /** Config → the files listed under it. A file several suites run (a shared spec) is listed once. */
  const byConfig = new Map<string, string[]>();
  const listed = new Set<string>();
  for (const product of products) {
    const files = await filesOfSuites(product.suiteFiles);
    const scheduled = new Set(selectPresets(product.presets).map((s) => s.id));
    for (const preset of product.presets) {
      const { instances } = runInstances([preset], { wiring: product.wiring });
      scenarios.push(toCatalogScenario(preset, instances, scheduled.has(preset.id), files));
    }
    const suites = Object.fromEntries(Object.entries(files).map(([id, f]) => [id, { files: f, phase: product.suitePlacement[id]?.phase }]));
    planned.push({ product: product.product, presets: product.presets, wiring: product.wiring, suites });
    for (const [suite, target] of Object.entries(product.suiteFiles)) {
      const config = configOf(product.product, target);
      for (const file of files[suite].filter((f) => !listed.has(f))) {
        listed.add(file);
        byConfig.set(config, [...(byConfig.get(config) ?? []), file]);
      }
    }
  }
  // Every suite's files, a preset's or not: a plan runs a bound file wherever a shard holds one of its cases.
  const entries = [...listed];
  const bindings = scanBindings(PROJECT_DIR, entries.filter((file) => file.endsWith(".test.ts")).sort());
  const collectFailures: { file: string; message: string }[] = [];
  const titles = collect
    ? (await Promise.all([...byConfig].map(([config, files]) => collectConfig(config, files.sort(), collectFailures)))).flat()
    : [];
  collectFailures.sort((a, b) => a.file.localeCompare(b.file));
  return { areas, problems, scenarios, titles, bindings, collectFailures, products: planned };
}
