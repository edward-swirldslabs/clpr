/**
 * `npm run <product>:plan -- --profile <id>`: the plan a run profile (catalog/profiles.ts) makes for
 * the product, from the catalog alone, so it needs no cluster.
 *
 *   --profile <id>        the profile: pr, push, nightly, manual, cross-repo (with --repo), or external-<environment>
 *                         for a run against an external environment (catalog/environments.ts)
 *   --explain             also every execution, by test file, with why it was planned
 *   --out <file>          write the plan file (E2E_PLAN reads it)
 *   --cases <selectors>   only these cases, comma-separated: IDs, globs (TH*), area:<area>, tag:<tag>
 *   --bind <role=net,…>   only bindings that bind these roles to these networks
 *   --scenarios <ids>     the presets the primary shard runs instead of the default set
 *   --changed <file>      the change under test, one repo-relative path per line: a product none of
 *                         them affects plans no shard (catalog/impact.ts)
 *   --repo <repo>         the repo whose change it is, when a sibling: each product its map lists plans
 *                         its profile, and the changed paths add focus (catalog/impact/<repo>.ts; a repo
 *                         with no map: every path is unmapped, which is broad)
 *   --focus <values>      capability values to focus on, comma-separated (prover:qbft,proof:hiero):
 *                         adds the shards that provide them, and names those nothing provides
 *   --base <ref>          the commit the change is against: each network whose catalog entry differs
 *                         there (added or edited) runs its probe slice, unless a shard holds it already
 *   --summary <file>      write the plan as markdown, for a CI job summary
 *   --check fail|warn     what a plan-time check gap does: exit 1 (the default), or warn and exit 0
 *
 * It prints the plan and the plan-time check, and exits 1 when the check fails. A plan the inputs
 * narrow isn't checked: leaving values out is what narrowing does. With --check warn, each gap is a
 * GitHub Actions warning annotation when it runs there. A base whose network catalog can't be read is
 * a warning too: the plan then holds no probe slice.
 */

import * as fs from "node:fs";
import { NETWORKS } from "#catalog/networks.js";
import { externalProfiles, PROFILES, profileById } from "#catalog/profiles.js";
import { editedNetworks } from "#shared/catalog/impact.js";
import {
  describeGap,
  describeMissingEarlier,
  describePrimaryGap,
  missingEarlierCases,
  renderUncovered,
  uncoveredValues,
} from "#shared/catalog/plan-check.js";
import { PlanFileSchema } from "#shared/catalog/plan.js";
import { isNarrowed, planProfile, renderPlan, renderPlanMarkdown, toPlanFile, type PlanInputs } from "#shared/catalog/planner.js";
import type { SuiteCatalog } from "#shared/scenarios/types.js";
import { readBaseNetworks } from "./base.js";
import { loadCatalogInput } from "./input.js";

export interface ProfileArgs extends Omit<PlanInputs, "changed" | "edited"> {
  profile: string;
  explain: boolean;
  out?: string;
  /** The file listing the changed paths. */
  changed?: string;
  summary?: string;
  check: "fail" | "warn";
  /** The commit the change is against, whose network catalog says which entries the change edits. */
  base?: string;
}

const value = (value: string | undefined, flag: string) => {
  if (value === undefined || value.startsWith("--")) throw new Error(`${flag} needs a value`);
  return value;
};
const csv = (raw: string | undefined, flag: string, separator: RegExp = /,/) =>
  value(raw, flag)
    .split(separator)
    .map((item) => item.trim())
    .filter(Boolean);

/** The flags, as runProfilePlanner reads them. Throws on an unknown flag or profile. */
export function parseProfileArgs(argv: readonly string[]): ProfileArgs {
  const args: Partial<ProfileArgs> & { explain: boolean } = { explain: false };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    if (flag === "--profile") args.profile = csv(argv[++i], flag)[0];
    else if (flag === "--explain") args.explain = true;
    else if (flag === "--out") args.out = value(argv[++i], flag);
    else if (flag === "--cases") args.cases = csv(argv[++i], flag);
    // The test_suites dispatch input separates ids with commas or spaces, as --scenarios does in setup.
    else if (flag === "--scenarios") args.scenarios = csv(argv[++i], flag, /[,\s]+/);
    else if (flag === "--changed") args.changed = value(argv[++i], flag);
    else if (flag === "--repo") args.repo = value(argv[++i], flag);
    else if (flag === "--focus") args.focus = csv(argv[++i], flag);
    else if (flag === "--summary") args.summary = value(argv[++i], flag);
    else if (flag === "--base") args.base = value(argv[++i], flag);
    else if (flag === "--check") {
      const mode = value(argv[++i], flag);
      if (mode !== "fail" && mode !== "warn") throw new Error(`--check takes fail or warn (got "${mode}")`);
      args.check = mode;
    }
    else if (flag === "--bind") {
      args.bind = Object.fromEntries(
        csv(argv[++i], flag).map((pair) => {
          const [role, network, extra] = pair.split("=");
          if (!role || !network || extra !== undefined) throw new Error(`--bind takes role=network pairs (got "${pair}")`);
          return [role, network];
        }),
      );
    } else {
      throw new Error(
        `unknown flag "${flag}": use --profile <id> [--explain] [--out <file>] [--cases <selectors>] [--bind <role=network,…>] ` +
          `[--scenarios <ids>] [--changed <file>] [--repo <repo>] [--focus <values>] [--base <ref>] [--summary <file>] [--check fail|warn]`,
      );
    }
  }
  if (!args.profile) throw new Error("--profile <id> is required");
  if (args.profile === "cross-repo" && !args.repo) throw new Error("--profile cross-repo plans a sibling's change: give its --repo <repo>");
  if (!profileById(args.profile)) {
    const ids = [...Object.keys(PROFILES), ...externalProfiles().map((p) => p.id)];
    throw new Error(`unknown profile "${args.profile}": use ${ids.join(" | ")}`);
  }
  return { check: "fail", ...args } as ProfileArgs;
}

/** The paths a --changed file lists, one per line. */
export function readChanged(file: string): string[] {
  return fs
    .readFileSync(file, "utf8")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
}

/** The run's inputs as the flags give them, the changed paths read from their file. The base's edited networks aren't among them. */
export function planInputs(args: ProfileArgs): PlanInputs {
  return {
    cases: args.cases,
    bind: args.bind,
    scenarios: args.scenarios,
    changed: args.changed ? readChanged(args.changed) : undefined,
    repo: args.repo,
    focus: args.focus,
  };
}

/** A GitHub Actions workflow command's data, escaped. */
const escapeCommand = (text: string) => text.replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");

/** Plan `argv`'s profile for `catalog`'s product, print it, and return the exit code. */
export async function runProfilePlanner(catalog: SuiteCatalog, argv: readonly string[]): Promise<number> {
  const args = parseProfileArgs(argv);
  const input = await loadCatalogInput({ products: [catalog] });
  for (const f of input.collectFailures ?? []) console.error(`${catalog.product}:plan: couldn't list the tests of ${f.file}: ${f.message}`);
  const product = input.products!.find((p) => p.product === catalog.product)!;
  const inputs = planInputs(args);
  if (args.base) {
    try {
      inputs.edited = editedNetworks(await readBaseNetworks(args.base), NETWORKS);
    } catch (e) {
      const message = `planned without probe slices: ${(e as Error).message}`;
      console.error(`${catalog.product}:plan: ${message}`);
      if (process.env.GITHUB_ACTIONS === "true") console.log(`::warning title=plan::${escapeCommand(message)}`);
    }
  }
  const plan = planProfile(profileById(args.profile)!, { ...input, product }, inputs);
  const gaps = isNarrowed(inputs) ? undefined : uncoveredValues(plan);

  process.stdout.write(renderPlan(plan, { explain: args.explain }));
  if (args.out) {
    fs.writeFileSync(args.out, `${JSON.stringify(PlanFileSchema.parse(toPlanFile(plan)), null, 2)}\n`);
    process.stdout.write(`\nplan file: ${args.out}\n`);
  }
  if (args.summary) fs.writeFileSync(args.summary, renderPlanMarkdown(plan, gaps));
  // A narrowed plan too: picking a case that builds on others is where its earlier cases are most easily lost.
  const broken = missingEarlierCases(plan);
  if (broken.length > 0) {
    process.stderr.write(`\n${broken.map((m) => `${catalog.product}:plan: ${describeMissingEarlier(m)}`).join("\n")}\n`);
    return 1;
  }
  if (gaps === undefined) {
    process.stdout.write("\nplan-time check: skipped, the inputs narrow the plan\n");
    return 0;
  }
  process.stdout.write(`\n${renderUncovered(gaps)}`);
  const dropped = (plan.primaryGaps ?? []).map(describePrimaryGap);
  if (dropped.length > 0) process.stdout.write(`plan-time check failed: the plan drops ${dropped.length} execution(s) of the pull request's primary:\n${dropped.map((d) => `  ${d}\n`).join("")}`);
  if (gaps.length + dropped.length === 0) return 0;
  if (args.check === "fail") return 1;
  if (process.env.GITHUB_ACTIONS === "true") {
    for (const gap of [...gaps.map(describeGap), ...dropped]) console.log(`::warning title=plan-time check::${escapeCommand(`${catalog.product}, profile ${args.profile}: ${gap}`)}`);
  }
  return 0;
}
