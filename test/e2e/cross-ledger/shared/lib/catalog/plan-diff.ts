/**
 * The plan diff: how a change moves each profile's plan, compared with the plan the base commit's own
 * planner makes. `catalog:check -- --base <ref>` shows it, so a pull request shows what it adds to or
 * takes from every later run before it merges: shards (one cluster each per run), executions, and the
 * cases that can't run anywhere.
 *
 * It reads plan files (plan.ts) leniently, only the fields it compares, since the base's were written
 * by the base's code. An execution is its case and binding; shards are matched by id.
 */

import { z } from "zod";
import type { SliceNote } from "./planner.js";
import { bindingKey } from "./plan.js";

const DigestSchema = z.looseObject({
  version: z.literal(1),
  profile: z.string(),
  product: z.string().optional(),
  skipped: z.string().optional(),
  shards: z.array(
    z.looseObject({
      id: z.string(),
      networks: z.array(z.string()),
      instances: z.array(z.looseObject({ id: z.string() })).optional(),
      suites: z.looseObject({ gating: z.array(z.string()), nonGating: z.array(z.string()) }).optional(),
      executions: z.array(z.looseObject({ case: z.string(), roles: z.record(z.string(), z.string()) })),
    }),
  ),
  unrunnable: z.array(z.looseObject({ case: z.string(), reason: z.string() })).optional(),
});

/** What the diff reads of a plan file. */
export type PlanDigest = z.infer<typeof DigestSchema>;
type DigestShard = PlanDigest["shards"][number];

/** A plan file's JSON as the diff reads it. Throws, naming each problem, when it isn't one. */
export function readPlanDigest(raw: unknown): PlanDigest {
  const parsed = DigestSchema.safeParse(raw);
  if (parsed.success) return parsed.data;
  throw new Error(`not a plan file: ${parsed.error.issues.map((i) => `${i.path.join(".") || "(top level)"}: ${i.message}`).join("; ")}`);
}

/** An execution: a case on a binding (`role=network …`). */
export interface DiffExecution {
  case: string;
  binding: string;
}

/** What was added and what was removed. */
export interface Delta<T> {
  added: T[];
  removed: T[];
}

export interface ShardDiff {
  id: string;
  change: "added" | "removed" | "changed";
  networks: Delta<string>;
  instances: Delta<string>;
  /** Suite ids, a non-gating one marked "(non-gating)". */
  suites: Delta<string>;
  executions: Delta<DiffExecution> & { before: number; after: number };
}

export interface PlanDiff {
  product: string;
  profile: string;
  /** Why the base has no plan for the profile, when it has none: the diff then counts from nothing. */
  noBase?: string;
  shards: { before: number; after: number };
  executions: { before: number; after: number; added: number; removed: number };
  unrunnable: { before: number; after: number } & Delta<{ case: string; reason: string }>;
  /** The shards that differ, in the head's order and then the removed ones. */
  changed: ShardDiff[];
}

function delta<T>(before: readonly T[], after: readonly T[], key: (item: T) => string = String): Delta<T> {
  const was = new Set(before.map(key));
  const is = new Set(after.map(key));
  return { added: after.filter((i) => !was.has(key(i))), removed: before.filter((i) => !is.has(key(i))) };
}

const executionsOf = (shard: DigestShard | undefined): DiffExecution[] =>
  (shard?.executions ?? []).map((e) => ({ case: e.case, binding: bindingKey(e.roles) }));
const executionKey = (e: DiffExecution) => `${e.case} ${e.binding}`;
const suitesOf = (shard: DigestShard | undefined) => [...(shard?.suites?.gating ?? []), ...(shard?.suites?.nonGating ?? []).map((s) => `${s} (non-gating)`)];
const isEmpty = (d: Delta<unknown>) => d.added.length === 0 && d.removed.length === 0;

function diffShard(id: string, before: DigestShard | undefined, after: DigestShard | undefined): ShardDiff | undefined {
  const executions = delta(executionsOf(before), executionsOf(after), executionKey);
  const diff: ShardDiff = {
    id,
    change: before === undefined ? "added" : after === undefined ? "removed" : "changed",
    networks: delta(before?.networks ?? [], after?.networks ?? []),
    instances: delta((before?.instances ?? []).map((i) => i.id), (after?.instances ?? []).map((i) => i.id)),
    suites: delta(suitesOf(before), suitesOf(after)),
    executions: { ...executions, before: before?.executions.length ?? 0, after: after?.executions.length ?? 0 },
  };
  const same = diff.change === "changed" && [diff.networks, diff.instances, diff.suites, executions].every(isEmpty);
  return same ? undefined : diff;
}

const count = (plan: PlanDigest | undefined) => (plan?.shards ?? []).reduce((n, s) => n + s.executions.length, 0);

/** How `head` differs from `base`, the same profile's plan of the same product at the base commit. */
export function diffPlans(base: PlanDigest | undefined, head: PlanDigest, noBase?: string): PlanDiff {
  const baseShards = new Map((base?.shards ?? []).map((s) => [s.id, s]));
  const headShards = new Map(head.shards.map((s) => [s.id, s]));
  const ids = [...headShards.keys(), ...[...baseShards.keys()].filter((id) => !headShards.has(id))];
  const changed = ids.map((id) => diffShard(id, baseShards.get(id), headShards.get(id))).filter((d): d is ShardDiff => d !== undefined);
  const unrunnable = delta(base?.unrunnable ?? [], head.unrunnable ?? [], (u) => u.case);
  return {
    product: head.product ?? base?.product ?? "",
    profile: head.profile,
    ...(base === undefined ? { noBase: noBase ?? "the base has no plan for it" } : {}),
    shards: { before: base?.shards.length ?? 0, after: head.shards.length },
    executions: {
      before: count(base),
      after: count(head),
      added: changed.reduce((n, d) => n + d.executions.added.length, 0),
      removed: changed.reduce((n, d) => n + d.executions.removed.length, 0),
    },
    unrunnable: { ...unrunnable, before: base?.unrunnable?.length ?? 0, after: head.unrunnable?.length ?? 0 },
    changed,
  };
}

/** Whether the change leaves the plan as it was. */
export const isUnchanged = (d: PlanDiff) => d.noBase === undefined && d.changed.length === 0 && isEmpty(d.unrunnable);

/** One product's profiles whose diffs are the same. */
export interface DiffGroup {
  product: string;
  profiles: string[];
  diff: PlanDiff;
}

/** The diffs, each product's profiles with the same diff together, in the order first met. */
export function groupDiffs(diffs: readonly PlanDiff[]): DiffGroup[] {
  const groups = new Map<string, DiffGroup>();
  for (const diff of diffs) {
    const key = `${diff.product} ${JSON.stringify({ ...diff, profile: undefined })}`;
    const group = groups.get(key);
    if (group) group.profiles.push(diff.profile);
    else groups.set(key, { product: diff.product, profiles: [diff.profile], diff });
  }
  return [...groups.values()];
}

const arrow = (before: number, after: number) => (before === after ? `${after}` : `${before} → ${after}`);
const signed = (d: { added: number; removed: number }) => `+${d.added} −${d.removed}`;
const BINDINGS_SHOWN = 3;
const CASES_SHOWN = 30;

/** A group's numbers in one line: shards, executions, can't run anywhere. */
export function summarizeDiff({ product, profiles, diff }: DiffGroup): string {
  const executions = `${arrow(diff.executions.before, diff.executions.after)} (${signed(diff.executions)})`;
  const base = diff.noBase ? ` (${diff.noBase})` : "";
  return `${product} ${profiles.join(", ")}${base}: shards ${arrow(diff.shards.before, diff.shards.after)}, executions ${executions}, can't run anywhere ${arrow(diff.unrunnable.before, diff.unrunnable.after)}`;
}

/** The executions of one direction, a line per case: `R1 ×4: binding; binding; binding, and 1 more`. */
function executionLines(sign: "+" | "−", executions: readonly DiffExecution[]): string[] {
  const byCase = new Map<string, string[]>();
  for (const e of executions) byCase.set(e.case, [...(byCase.get(e.case) ?? []), e.binding]);
  const lines = [...byCase].slice(0, CASES_SHOWN).map(([id, bindings]) => {
    const shown = bindings.slice(0, BINDINGS_SHOWN).map((b) => `{${b}}`).join("; ");
    const more = bindings.length > BINDINGS_SHOWN ? `, and ${bindings.length - BINDINGS_SHOWN} more` : "";
    return `${sign} ${id}${bindings.length > 1 ? ` ×${bindings.length}` : ""}: ${shown}${more}`;
  });
  if (byCase.size > CASES_SHOWN) lines.push(`${sign} and ${byCase.size - CASES_SHOWN} more cases`);
  return lines;
}

const listed = (label: string, d: Delta<string>) =>
  [d.added.length > 0 ? `+ ${d.added.join(", ")}` : "", d.removed.length > 0 ? `− ${d.removed.join(", ")}` : ""].filter(Boolean).map((s) => `${label} ${s}`);

/** A group's detail: each shard that differs, and the cases whose runnability changed. */
function detailLines(diff: PlanDiff): { heading: string; lines: string[] }[] {
  const out = diff.changed.map((s) => {
    const executions = `executions ${arrow(s.executions.before, s.executions.after)} (+${s.executions.added.length} −${s.executions.removed.length})`;
    const heading = `shard ${s.id}${s.change === "changed" ? "" : ` (${s.change})`}: ${executions}`;
    const lines = [
      ...listed("networks", s.networks),
      ...listed("instances", s.instances),
      ...listed("suites", s.suites),
      ...executionLines("+", s.executions.added),
      ...executionLines("−", s.executions.removed),
    ];
    return { heading, lines };
  });
  const { added, removed } = diff.unrunnable;
  if (added.length + removed.length > 0) {
    out.push({
      heading: "can't run anywhere",
      lines: [...added.map((u) => `+ ${u.case}: ${u.reason}`), ...removed.map((u) => `− ${u.case}: runs now`)],
    });
  }
  return out;
}

const cell = (text: string) => text.replace(/\|/g, "\\|");
const code = (items: readonly string[]) => items.map((i) => `\`${i}\``).join(", ");

/** Where the plans come from, for both renderings. */
export interface DiffSource {
  /** The base commit, as the diff names it. */
  base: string;
  /** Why some plan of the base couldn't be made, if any. */
  problems?: readonly string[];
}

/** Each product's edited networks and what its pull request plan runs on them. */
export type SliceTable = Readonly<Record<string, readonly SliceNote[]>>;

const SLICE_INTRO =
  "A pull request or push whose change adds or edits a network's catalog entry runs the network's probe slice: " +
  "the cases tagged `probe`, on the bindings that include it, in a shard of its own.";

/** The plan diff as markdown, for the job summary: a row per changed group, its detail, then the probe slices. */
export function renderPlanDiffMarkdown(groups: readonly DiffGroup[], source: DiffSource, slices?: SliceTable): string {
  const out = [
    "## Plan diff",
    "",
    `Each product's plan under each run profile, against the base ${source.base}: what every later run of the profile plans once this change merges. It informs, and never fails the check.`,
  ];
  for (const problem of source.problems ?? []) out.push("", `⚠️ ${problem}`);
  const changed = groups.filter((g) => !isUnchanged(g.diff));
  if (groups.length === 0) out.push("", "No plan was compared.");
  else if (changed.length === 0) out.push("", "No profile's plan changes.");
  else {
    out.push("", "| Product | Profiles | Shards | Executions | Can't run anywhere |", "|---|---|---|---|---|");
    for (const { product, profiles, diff } of changed) {
      const base = diff.noBase ? ` (${cell(diff.noBase)})` : "";
      const executions = `${arrow(diff.executions.before, diff.executions.after)} (${signed(diff.executions)})`;
      out.push(`| ${product} | ${code(profiles)}${base} | ${arrow(diff.shards.before, diff.shards.after)} | ${executions} | ${arrow(diff.unrunnable.before, diff.unrunnable.after)} |`);
    }
    const unchanged = groups.filter((g) => isUnchanged(g.diff));
    if (unchanged.length > 0) out.push("", `Unchanged: ${unchanged.map((g) => `${g.product} ${code(g.profiles)}`).join("; ")}.`);
    for (const { product, profiles, diff } of changed) {
      out.push("", `<details><summary>${product} · ${profiles.join(", ")}</summary>`, "");
      for (const { heading, lines } of detailLines(diff)) {
        out.push(`**${cell(heading)}**`, "", ...lines.map((line) => `- ${cell(line)}`), "");
      }
      out.push("</details>");
    }
  }
  const products = Object.keys(slices ?? {});
  const networks = [...new Set(products.flatMap((p) => slices![p].map((s) => s.network)))];
  if (networks.length > 0) {
    out.push("", "### Networks this change adds or edits", "", SLICE_INTRO, "", `| Network | ${products.join(" | ")} |`, `|---|${products.map(() => "---|").join("")}`);
    for (const network of networks) {
      out.push(`| ${network} | ${products.map((p) => cell(slices![p].find((s) => s.network === network)?.note ?? "—")).join(" | ")} |`);
    }
  }
  return `${out.join("\n")}\n`;
}

/** The plan diff for a terminal. */
export function renderPlanDiffText(groups: readonly DiffGroup[], source: DiffSource, slices?: SliceTable): string {
  const out = [`plan diff, against the base ${source.base}:`];
  for (const problem of source.problems ?? []) out.push(`  ! ${problem}`);
  const changed = groups.filter((g) => !isUnchanged(g.diff));
  if (groups.length === 0) out.push("  no plan was compared");
  else if (changed.length === 0) out.push("  no profile's plan changes");
  for (const group of changed) {
    out.push(`  ${summarizeDiff(group)}`);
    for (const { heading, lines } of detailLines(group.diff)) out.push(`    ${heading}`, ...lines.map((line) => `      ${line}`));
  }
  for (const [product, notes] of Object.entries(slices ?? {})) {
    for (const s of notes) out.push(`  ${product}, the change edits ${s.network}'s catalog entry: ${s.note}`);
  }
  return `${out.join("\n")}\n`;
}

/** One line per changed group, for a notice annotation each. */
export const diffNotices = (groups: readonly DiffGroup[]) => groups.filter((g) => !isUnchanged(g.diff)).map(summarizeDiff);
