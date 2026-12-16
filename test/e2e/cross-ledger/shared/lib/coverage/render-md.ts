/**
 * `summary.md`: the job-summary view of a coverage report. Headline tables
 * only; the HTML report has the drill-down.
 */
import type { ClprCoverage } from "./clpr.js";
import type { EvmCoverage } from "./evm.js";
import { type GrpcCoverage, grpcTotals, countedMethods } from "./grpc.js";
import type { CoverageReport, HieroCoverage, Hits } from "./model.js";
import { AREAS, evmTotals } from "./summary.js";

function pct(n: number, d: number): string {
  return d === 0 ? "–" : `${((100 * n) / d).toFixed(0)}%`;
}

function testsHits(h: Hits | undefined): number {
  return h?.byPhase?.tests ?? 0;
}

const GROUP_LABEL = { clpr: "CLPR" } as const;

function hieroRows(id: string, h: HieroCoverage): string[] {
  const rows: string[] = [];
  for (const group of ["clpr"] as const) {
    const arms = h.operations.surface.filter((a) => a.group === group);
    if (!arms.length) continue;
    const any = arms.filter((a) => (h.operations.hits[a.arm]?.total ?? 0) > 0).length;
    const inTests = arms.filter((a) => testsHits(h.operations.hits[a.arm]) > 0).length;
    rows.push(`| ${id} | ${GROUP_LABEL[group]} transaction types | ${any}/${arms.length} (${pct(any, arms.length)}) | ${inTests} |`);
  }
  const codes = h.productCodes;
  if (codes.length) {
    const seen = codes.filter((c) => c.arms.length > 0).length;
    rows.push(`| ${id} | CLPR response codes returned | ${seen}/${codes.length} (${pct(seen, codes.length)}) | – |`);
  }
  const named = h.outputs.stateSurface;
  const touched = new Set([...Object.keys(h.outputs.stateChanges), ...Object.keys(h.outputs.systemStateChanges)]);
  const hit = named.filter((n) => touched.has(n)).length;
  rows.push(`| ${id} | CLPR state changed | ${hit}/${named.length} (${pct(hit, named.length)}) | – |`);
  return rows;
}

function seen(map: Record<string, unknown>, surface: string[]): string {
  const n = surface.filter((k) => k in map).length;
  return `${n}/${surface.length} (${pct(n, surface.length)})`;
}

function clprRows(id: string, c: ClprCoverage): string[] {
  const testsOnly = (m: Record<string, Hits>) =>
    Object.values(m).filter((h) => testsHits(h) > 0).length;
  const b = c.bundles;
  return [
    `| ${id} | CLPR message types queued | ${seen(c.queued, c.surface.payloadArms)} | ${testsOnly(c.queued)} |`,
    `| ${id} | CLPR reply statuses produced | ${seen(c.replyStatuses, c.surface.replyStatuses)} | ${testsOnly(c.replyStatuses)} |`,
    `| ${id} | CLPR channel statuses reached | ${seen(c.channelStatuses, c.surface.channelStatuses)} | – |`,
    `| ${id} | CLPR bundles (size 0 / 1 / N, mixed, partial failure) | ${b.total}: ${b.sizes["0"] ?? 0} / ${b.sizes["1"] ?? 0} / ${b.sizes.N ?? 0}, ${b.mixed}, ${b.partialFailure} | – |`,
  ];
}

function evmRows(e: EvmCoverage): string[] {
  const t = evmTotals(e);
  const nets = Object.keys(e.networks).join(", ");
  const n = Object.keys(e.contracts).length;
  const rows = (["functions", "events", "errors"] as const).map(
    (k) =>
      `| EVM (${nets}) | ${k === "errors" ? "custom errors" : k} of the ${n} contracts touched${k === "functions" ? " (delegatecall modules counted once)" : ""} | ${t[k].hit}/${t[k].total} (${pct(t[k].hit, t[k].total)}) | ${t[k].tests} |`,
  );
  if (t.untouched.contracts) {
    rows.push(`| EVM (${nets}) | built, never touched (not in the rows above) | ${t.untouched.contracts} contracts, ${t.untouched.functions} functions | – |`);
  }
  let calls = 0;
  const addresses = new Set<string>();
  for (const [net, s] of Object.entries(e.networks)) {
    for (const [key, count] of Object.entries(s.unidentified)) {
      calls += count;
      addresses.add(`${net} ${key.split(" ")[0]}`);
    }
  }
  if (calls) rows.push(`| EVM (${nets}) | calls to addresses with no identified code (not credited) | ${calls} calls, ${addresses.size} addresses | – |`);
  const system = e.surface.filter((c) => c.scope === "system");
  if (system.length) {
    const called = system.filter((c) => e.contracts[c.id]);
    const calls = (id: string) =>
      Object.values(e.contracts[id].functions).reduce((n, h) => n + h.total, 0) +
      Object.values(e.contracts[id].simulated ?? {}).reduce((n, x) => n + x.ok + x.reverted, 0);
    const inTests = called.filter((c) => Object.values(e.contracts[c.id].functions).some((h) => testsHits(h) > 0)).length;
    const names = called.map((c) => `${c.name} (${calls(c.id)})`).join(", ");
    rows.push(`| EVM (hiero) | CLPR system contracts on Hiero called (built into the node; inner calls where the node traced the transaction) | ${called.length}/${system.length}${names ? `: ${names}` : ""} | ${inTests} |`);
  }
  return rows;
}

function list(keys: string[], max = 25): string {
  const shown = keys.slice(0, max).map((k) => `\`${k}\``).join(", ");
  return keys.length > max ? `${shown}, … (${keys.length - max} more in coverage.json)` : shown;
}

function diffSection(report: CoverageReport): string[] {
  const d = report.diff!;
  const out = [`### Since the baseline run${d.baselineRunId ? ` (run ${d.baselineRunId})` : ""}`, ""];
  if (!d.newlyCovered.length && !d.newlyLost.length && !d.newUncoveredSurface.length) {
    out.push("No change.", "");
    return out;
  }
  out.push(`- Newly covered: ${d.newlyCovered.length}`);
  out.push(`- No longer covered: ${d.newlyLost.length}`);
  out.push(`- New surface nothing exercised: ${d.newUncoveredSurface.length}`, "");
  if (d.newlyLost.length) {
    out.push("<details><summary>No longer covered</summary>", "");
    out.push("| Key | Covered last time by | Those suites now |", "|---|---|---|");
    for (const l of d.newlyLost.slice(0, 40)) {
      const now = Object.entries(l.suiteExits)
        .map(([s, e]) => `${s}: ${e === null ? "did not run" : e === 0 ? "passed" : "failed"}`)
        .join(", ");
      out.push(`| \`${l.key}\` | ${l.baselineSuites.join(", ") || "–"} | ${now || "–"} |`);
    }
    out.push("", "</details>", "");
  }
  if (d.newUncoveredSurface.length) out.push(`<details><summary>New, never exercised</summary>\n\n${list(d.newUncoveredSurface)}\n\n</details>`, "");
  if (d.newlyCovered.length) out.push(`<details><summary>Newly covered</summary>\n\n${list(d.newlyCovered)}\n\n</details>`, "");
  return out;
}

/** A change in percentage points: signed, one decimal, `.0` dropped. */
function pp(d: number): string {
  const r = Math.round(d * 10) / 10;
  return r === 0 ? "no change" : `${r > 0 ? "+" : "−"}${Math.abs(r)}pp`;
}

/** The overall figure and its areas; the delta is against the baseline run, the last in the trend. */
function headline(report: CoverageReport): string[] {
  const s = report.summary;
  if (!s || s.overall === null) return [];
  const last = report.trend?.at(-1);
  const delta =
    last && last.overall !== null ? ` (${pp(s.overall - last.overall)} vs the baseline${last.runId ? `, run ${last.runId}` : ""})` : "";
  const out = [`**Overall: ${Math.round(s.overall)}%**${delta}: the equal-weight mean of the areas below. Report-only, no target.`, ""];
  out.push("| Area | Covered | % |", "|---|---|---|");
  for (const { id, label } of AREAS) {
    const a = s.areas[id];
    if (a) out.push(`| ${label} | ${a.covered}/${a.total} | ${pct(a.covered, a.total)} |`);
  }
  out.push("");
  return out;
}

function grpcRows(id: string, g: GrpcCoverage): string[] {
  const t = grpcTotals(g, ["clpr"]);
  const services = g.services.map((s) => s.service).join(", ");
  return [
    `| ${id} | gRPC methods (${services}) | ${t.called}/${t.total} (${pct(t.called, t.total)}) | ${g.phaseSplit === "ok" ? t.inTests : "–"} |`,
  ];
}

/** One row per CLPR gRPC service and node. */
function grpcMatrix(report: CoverageReport): string[] {
  const entries = Object.entries(report.grpc ?? {});
  if (!entries.length) return [];
  const out = ["### gRPC methods", "", "| Source | Service | Called | In tests | Never called |", "|---|---|---|---|---|"];
  for (const [id, g] of entries) {
    for (const svc of [...g.services].sort((a, b) => a.service.localeCompare(b.service))) {
      const methods = countedMethods(g, svc);
      const called = methods.filter((m) => g.methods[`${svc.service}.${m}`]?.received);
      const inTests = methods.filter((m) => g.methods[`${svc.service}.${m}`]?.tests?.received).length;
      const never = methods.filter((m) => !called.includes(m));
      out.push(
        `| ${id} | ${svc.service} | ${called.length}/${methods.length} (${pct(called.length, methods.length)}) | ${g.phaseSplit === "ok" ? inTests : "–"} | ${never.length ? never.map((m) => `\`${m}\``).join(", ") : "–"} |`,
      );
    }
  }
  out.push("");
  const excluded = new Map<string, string>();
  for (const [, g] of entries) for (const x of g.excluded ?? []) excluded.set(x.method, x.reason);
  for (const [method, reason] of excluded) out.push(`_Not counted: \`${method}\`: ${reason}._`);
  for (const [id, g] of entries) {
    if (g.phaseSplit === "no-baseline") out.push(`_${id}: no before-tests snapshot, so the counts include setup._`);
    if (g.phaseSplit === "node-restarted") out.push(`_${id}: the node restarted during the tests; counts are lower bounds and not split by phase._`);
  }
  out.push("");
  return out;
}

export function renderSummaryMarkdown(report: CoverageReport, opts: { artifactUrl?: string } = {}): string {
  const out: string[] = [];
  out.push("## API surface coverage");
  out.push("");
  const missing = report.sources.filter((s) => s.status !== "ok");
  for (const s of missing) out.push(`> ⚠️ \`${s.id}\`: ${s.status}${s.reason ? ` — ${s.reason}` : ""}`);
  if (missing.length) out.push("");
  out.push(...headline(report));

  out.push("| Source | Surface | Exercised (any phase) | Exercised in tests |");
  out.push("|---|---|---|---|");
  for (const [id, h] of Object.entries(report.hiero)) out.push(...hieroRows(id, h));
  for (const [id, g] of Object.entries(report.grpc ?? {})) out.push(...grpcRows(id, g));
  for (const [id, c] of Object.entries(report.clpr ?? {})) out.push(...clprRows(id, c));
  if (report.evm) out.push(...evmRows(report.evm));
  out.push("");
  out.push(...grpcMatrix(report));

  for (const [id, h] of Object.entries(report.hiero)) {
    const unexercised = h.operations.surface.filter((a) => !(h.operations.hits[a.arm]?.total ?? 0)).map((a) => a.arm);
    if (unexercised.length) {
      out.push(`<details><summary>${id}: ${unexercised.length} CLPR transaction types never exercised</summary>`);
      out.push("");
      out.push(unexercised.map((a) => `\`${a}\``).join(", "));
      out.push("");
      out.push("</details>");
      out.push("");
    }
  }

  if (report.diff) out.push(...diffSection(report));

  const skewed = report.sources.filter((s) => s.skew?.length);
  for (const s of skewed) {
    out.push(
      `> ⚠️ \`${s.id}\`: ${s.skew!.length} schema/build mismatches while decoding (the blocks and the .proto files differ); see coverage.json \`sources[].skew\`.`,
    );
  }
  if (skewed.length) out.push("");
  out.push(`Known gaps: ${report.knownGaps.join(" ")}`);
  if (opts.artifactUrl) {
    out.push("");
    out.push(`Full report (HTML + coverage.json): ${opts.artifactUrl}`);
  }
  return out.join("\n") + "\n";
}
