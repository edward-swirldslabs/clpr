/**
 * `npm run catalog:check` and `npm run catalog:report`: the catalog's checks and its gap report,
 * over both products. Neither needs a cluster.
 *
 *   check [--base <ref>]
 *           The suite rules (suite-catalog.spec.ts), then the case rules (shared/lib/catalog/check.ts),
 *           then the plan-time check on every run profile's plan for each product
 *           (shared/lib/catalog/plan-check.ts). Prints every finding and exits 1 on any error. On
 *           GitHub Actions it also annotates each finding, and writes the findings and the gap report
 *           to the job summary.
 *           With --base, it also shows the plan diff (shared/lib/catalog/plan-diff.ts): each profile's
 *           plan against the plan the base commit's own planner makes, and what a pull request runs on
 *           each network whose catalog entry the change adds or edits. The diff never fails the check;
 *           a base it can't plan is a warning.
 *   report [--plan <file>...]
 *           Prints the gap report, as markdown. With a run's plan file, it also lists the values the
 *           run's change names that no e2e path exercises (the plan's `unsatisfiable`).
 */

import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { NETWORKS } from "#catalog/networks.js";
import { externalProfiles, PROFILES } from "#catalog/profiles.js";
import { productImports } from "#shared/catalog/boundary.js";
import { checkCatalog, formatFinding, GUIDES, type Finding } from "#shared/catalog/check.js";
import { checkEnvironments, checkTemplates } from "#shared/catalog/environments-check.js";
import { renderEnvTemplate, templateFile } from "#shared/catalog/environments-template.js";
import { ENVIRONMENTS } from "#catalog/environments.js";
import { editedNetworks } from "#shared/catalog/impact.js";
import type { CatalogInput } from "#shared/catalog/inventory.js";
import { planFindings } from "#shared/catalog/plan-check.js";
import {
  diffNotices,
  diffPlans,
  groupDiffs,
  readPlanDigest,
  renderPlanDiffMarkdown,
  renderPlanDiffText,
  type PlanDiff,
  type SliceTable,
} from "#shared/catalog/plan-diff.js";
import { planProfile, toPlanFile, type Plan } from "#shared/catalog/planner.js";
import { gapReport, noE2ePathOf, renderGapReport } from "#shared/catalog/report.js";
import { PROJECT_DIR } from "#shared/paths.js";
import { planBase, readBaseNetworks, type BasePlans } from "./base.js";
import { loadCatalogInput, PRODUCT_DIRS } from "./input.js";

const SUITE_RULES = "shared/lib/scenarios/suite-catalog.spec.ts";

/** The suite rules, unchanged: suite-catalog.spec.ts, through vitest. */
function suiteRules(): Finding[] {
  const vitest = path.join(PROJECT_DIR, "node_modules", ".bin", "vitest");
  const run = spawnSync(vitest, ["run", "-c", "shared/vitest.config.ts", SUITE_RULES], { cwd: PROJECT_DIR, stdio: "inherit" });
  if (run.status === 0) return [];
  return [{ level: "error", check: "suites", file: SUITE_RULES, message: "the suite rules failed: see the vitest output above", guide: GUIDES.newTestFile }];
}

/** Each profile's plan for each product, with no inputs to narrow it. */
function profilePlans(input: CatalogInput): Plan[] {
  return (input.products ?? []).flatMap((product) => Object.values(PROFILES).map((profile) => planProfile(profile, { ...input, product })));
}

/** Each product's plan against each external environment. Kept out of the plan diff: a base may not know the environment. */
function externalPlans(input: CatalogInput): Plan[] {
  return (input.products ?? []).flatMap((product) => externalProfiles().map((profile) => planProfile(profile, { ...input, product })));
}

/** The plan diff, rendered three ways, and any problem planning the base as a warning. */
interface DiffOutput {
  markdown: string;
  text: string;
  notices: string[];
  findings: Finding[];
}

const warning = (message: string): Finding => ({ level: "warning", check: "plan-diff", message, guide: GUIDES.planDiff });

/** The head's plans against the base's, and what a pull request plans on each network the change edits. */
async function planDiff(base: string, input: CatalogInput, plans: readonly Plan[], basePlans: Promise<BasePlans>): Promise<DiffOutput> {
  const problems: string[] = [];
  let label = base;
  let diffs: PlanDiff[] = [];
  try {
    const { sha, plans: theirs } = await basePlans;
    label = sha.slice(0, 12);
    diffs = plans.map((plan) => {
      const head = readPlanDigest(toPlanFile(plan));
      const at = theirs.find((b) => b.product === plan.product && b.profile === plan.profile.id);
      if (at?.plan === undefined) return diffPlans(undefined, head, `the base couldn't plan it: ${at?.error ?? "not run"}`);
      try {
        return diffPlans(readPlanDigest(at.plan), head);
      } catch (e) {
        return diffPlans(undefined, head, `the base's plan file can't be read: ${(e as Error).message}`);
      }
    });
    for (const d of diffs.filter((x) => x.noBase !== undefined)) problems.push(`${d.product}, profile ${d.profile}: ${d.noBase}`);
  } catch (e) {
    problems.push((e as Error).message);
  }

  let slices: SliceTable | undefined;
  try {
    const edited = editedNetworks(await readBaseNetworks(base), NETWORKS);
    if (edited.length > 0) {
      slices = Object.fromEntries((input.products ?? []).map((product) => [product.product, planProfile(PROFILES.pr, { ...input, product }, { edited }).slices ?? []]));
    }
  } catch (e) {
    problems.push((e as Error).message);
  }

  const groups = groupDiffs(diffs);
  const source = { base: label, problems: [...new Set(problems)] };
  return {
    markdown: renderPlanDiffMarkdown(groups, source, slices),
    text: renderPlanDiffText(groups, source, slices),
    notices: diffNotices(groups),
    findings: source.problems.map((p) => warning(`the plan diff: ${p}`)),
  };
}

/** A GitHub Actions workflow command's data, escaped (and its properties, with `property`). */
function escape(text: string, property = false): string {
  const data = text.replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");
  return property ? data.replace(/:/g, "%3A").replace(/,/g, "%2C") : data;
}

function annotate(f: Finding): void {
  const props = [f.file && `file=${escape(f.file, true)}`, f.line && `line=${f.line}`, `title=${escape(`catalog:check ${f.check}`, true)}`];
  const guide = f.guide ? ` → see ${f.guide}` : "";
  console.log(`::${f.level} ${props.filter(Boolean).join(",")}::${escape(`${f.message}${guide}`)}`);
}

/** The findings as a markdown table, with each guide linked at the commit under check. */
function findingsMarkdown(findings: Finding[], errors: number, warnings: number): string {
  const { GITHUB_SERVER_URL: server, GITHUB_REPOSITORY: repo, GITHUB_SHA: sha } = process.env;
  const link = (guide: string) => (server && repo && sha ? `[${guide}](${server}/${repo}/blob/${sha}/${guide})` : guide);
  const cell = (text: string) => text.replace(/\|/g, "\\|");
  const out = ["## Catalog check", "", `${errors} error(s), ${warnings} warning(s).`, ""];
  if (findings.length > 0) {
    out.push("| | Check | Where | Finding |", "|---|---|---|---|");
    for (const f of findings) {
      const where = f.file ? `${f.file}${f.line ? `:${f.line}` : ""}` : "";
      const guide = f.guide ? ` → ${link(f.guide)}` : "";
      out.push(`| ${f.level === "error" ? "❌" : "⚠️"} | ${f.check} | ${cell(where)} | ${cell(f.message)}${guide} |`);
    }
  }
  return `${out.join("\n")}\n`;
}

/** `check`'s flags: `--base <ref>`, the commit to diff the plans against. */
function parseCheckArgs(argv: readonly string[]): { base?: string } {
  const args: { base?: string } = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] !== "--base") throw new Error(`unknown flag "${argv[i]}": use check [--base <ref>]`);
    const ref = argv[++i];
    if (ref === undefined || ref.startsWith("--")) throw new Error("--base needs a value");
    args.base = ref;
  }
  return args;
}

async function check(argv: readonly string[]): Promise<number> {
  let base: string | undefined;
  try {
    ({ base } = parseCheckArgs(argv));
  } catch (e) {
    console.error(`catalog:check: ${(e as Error).message}`);
    return 2;
  }
  // The base's own planner runs beside the checks below. The no-op handler keeps a failure from
  // rejecting unhandled before planDiff awaits it.
  const basePlans = base ? planBase(base, PRODUCT_DIRS, Object.keys(PROFILES)) : undefined;
  basePlans?.catch(() => undefined);
  const suites = suiteRules();
  const input = await loadCatalogInput();
  const plans = profilePlans(input);
  const diff = base && basePlans ? await planDiff(base, input, plans, basePlans) : undefined;
  const findings = [
    ...suites,
    ...checkCatalog({ ...input, productImports: productImports(PROJECT_DIR, PRODUCT_DIRS), today: new Date().toISOString().slice(0, 10) }),
    ...checkEnvironments(),
    ...checkTemplates((file) => (fs.existsSync(path.join(PROJECT_DIR, file)) ? fs.readFileSync(path.join(PROJECT_DIR, file), "utf8") : undefined)),
    ...planFindings([...plans, ...externalPlans(input)]),
    ...(diff?.findings ?? []),
  ].sort((a, b) => (a.level === b.level ? 0 : a.level === "error" ? -1 : 1));
  const errors = findings.filter((f) => f.level === "error").length;
  const warnings = findings.length - errors;

  console.log("");
  for (const f of findings) console.log(formatFinding(f));
  if (diff) console.log(`\n${diff.text}`);
  console.log(`\ncatalog:check: ${errors} error(s), ${warnings} warning(s). The gap report: npm run catalog:report`);

  if (process.env.GITHUB_ACTIONS === "true") {
    findings.forEach(annotate);
    for (const notice of diff?.notices ?? []) console.log(`::notice title=${escape("plan diff", true)}::${escape(notice)}`);
  }
  const summary = process.env.GITHUB_STEP_SUMMARY;
  if (summary) {
    fs.appendFileSync(summary, `${findingsMarkdown(findings, errors, warnings)}\n${diff ? `${diff.markdown}\n` : ""}${renderGapReport(gapReport(input))}`);
  }
  return errors > 0 ? 1 : 0;
}

async function report(argv: readonly string[]): Promise<number> {
  const plans: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] !== "--plan" || !argv[i + 1]) throw new Error(`unknown flag "${argv[i]}": use report [--plan <file>...]`);
    plans.push(argv[++i]);
  }
  const noE2ePath = plans.flatMap((file) => noE2ePathOf(JSON.parse(fs.readFileSync(file, "utf8"))));
  const input = await loadCatalogInput();
  for (const f of input.collectFailures ?? []) console.error(`catalog:report: couldn't list the tests of ${f.file}: ${f.message}`);
  process.stdout.write(renderGapReport(gapReport(input), noE2ePath));
  return 0;
}

/** Write each environment's `.env` template from its registry entry. */
async function envTemplates(): Promise<number> {
  for (const env of Object.values(ENVIRONMENTS)) {
    const file = path.join(PROJECT_DIR, templateFile(env.id));
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, renderEnvTemplate(env));
    console.log(`wrote ${templateFile(env.id)}`);
  }
  return 0;
}

const COMMANDS: Record<string, (argv: readonly string[]) => Promise<number>> = { check, report, "env-templates": envTemplates };
const command = COMMANDS[process.argv[2] ?? ""];
if (!command) {
  console.error("usage: catalog.ts check [--base <ref>] | report [--plan <file>...] | env-templates");
  process.exit(2);
}
process.exit(await command(process.argv.slice(3)));
