/**
 * Offline analysis of a coverage-inputs directory written by
 * shared/scripts/coverage/collect.sh:
 *
 *   <inputs>/meta.json                 { product, scenarios }
 *   <inputs>/run-meta.json             the CI run's run-meta.json (absent locally)
 *   <inputs>/windows.jsonl             one record per test file (start/end ms)
 *   <inputs>/<source>/source.json      { id, kind, status, reason?, repo, sha? }
 *   <inputs>/<source>/schema.json      protobufjs snapshot of that node's protos
 *   <inputs>/<source>/blocks/**.blk.gz the node's block files
 *   <inputs>/grpc-{before,after}-tests/<source>.txt  the node's gRPC call counters (Prometheus text)
 *
 * Nothing here needs the cluster or the work clones, so a run's
 * `coverage-inputs` from the e2e-logs artifact can be re-analyzed anywhere.
 */
import * as fs from "fs";
import * as path from "path";
import { Attributor, readWindows } from "./attribute.js";
import { listBlockFiles, readUnits } from "./blocks.js";
import { analyzeClpr } from "./clpr.js";
import { analyzeEvm, contractAliases } from "./evm.js";
import { analyzeGrpc, parseGrpcCounters } from "./grpc.js";
import type { UnitStream } from "./blocks.js";
import { analyzeHiero } from "./hiero.js";
import { COVERAGE_SCHEMA_VERSION, type CoverageReport, KNOWN_GAPS, type RunInfo, type SourceInfo } from "./model.js";
import { readSchemaSnapshot, STATE_VALUE_TYPES } from "./proto-schema.js";
import { summarize } from "./summary.js";
import type { SkewRecord } from "./wire-decode.js";

interface SourceManifest {
  id: string;
  kind: "hiero-blocks" | "evm-chain";
  status: "ok" | "partial" | "missing";
  reason?: string;
  rpc?: string;
  scanned?: boolean;
  repo?: string;
  sha?: string;
  /** Payer account numbers that are the node itself (default [3]). */
  nodeAccounts?: number[];
}

function readJson<X>(file: string, fallback: X): X {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")) as X;
  } catch {
    return fallback;
  }
}

/** The CI run-meta.json fields the report uses (written by e2e-report-reusable.yml). */
interface CiRunMeta {
  run_id?: string;
  run_url?: string;
  lane?: string;
  shard?: string;
  triggered_by?: string;
  source_repo?: string;
  source_sha?: string;
  candidate?: boolean;
  refs?: Record<string, { ref: string; resolved_sha: string }>;
}

/** Same rules as reportCategory in .github/scripts/generate-report.ts. */
function category(meta: CiRunMeta): string {
  if (meta.triggered_by === "schedule") return "scheduled";
  if (meta.triggered_by === "push") return "pushed";
  if (meta.triggered_by === "workflow_dispatch" && meta.candidate) return "candidate";
  if (meta.triggered_by === "workflow_dispatch" && meta.source_repo && meta.source_sha) return "triggered";
  return "manual";
}

function runInfo(inputsDir: string): RunInfo {
  const run = readJson<RunInfo>(path.join(inputsDir, "meta.json"), {});
  const ci = readJson<CiRunMeta | null>(path.join(inputsDir, "run-meta.json"), null);
  if (!ci) return { ...run, category: run.category ?? "local" };
  const shard = (ci.shard ?? "").trim();
  return {
    ...run,
    ...(shard ? { shard } : {}),
    lane: (ci.lane ?? "").trim() || "main",
    category: category(ci),
    runId: ci.run_id,
    runUrl: ci.run_url,
    refs: Object.fromEntries(Object.entries(ci.refs ?? {}).map(([repo, r]) => [repo, r.resolved_sha])),
  };
}

export interface AnalyzeOptions {
  /** Attribution tolerance between test windows and consensus time. */
  toleranceMs?: number;
  log?: (msg: string) => void;
}

export function analyzeInputs(inputsDir: string, opts: AnalyzeOptions = {}): CoverageReport {
  const log = opts.log ?? (() => {});
  const run = runInfo(inputsDir);
  const windows = readWindows(path.join(inputsDir, "windows.jsonl"));
  const attributor = new Attributor(windows, opts.toleranceMs);
  if (windows.length) {
    run.testsStartedAt = new Date(windows[0].startMs).toISOString();
    run.testFiles = windows.map((w) => ({ file: w.file, exit: w.exit, startMs: w.startMs, endMs: w.endMs }));
  }

  const report: CoverageReport = {
    schemaVersion: COVERAGE_SCHEMA_VERSION,
    generatedAt: new Date().toISOString(),
    run,
    sources: [],
    hiero: {},
    knownGaps: [...KNOWN_GAPS],
  };
  if (!windows.length) report.knownGaps.push("No test windows were recorded, so hits are not split into setup / tests.");

  const streams: Record<string, UnitStream> = {};
  const aliases: Record<string, Map<string, string>> = {};
  const dirs = fs.existsSync(inputsDir)
    ? fs.readdirSync(inputsDir, { withFileTypes: true }).filter((d) => d.isDirectory())
    : [];
  for (const d of dirs.sort((a, b) => a.name.localeCompare(b.name))) {
    const dir = path.join(inputsDir, d.name);
    const manifest = readJson<SourceManifest | null>(path.join(dir, "source.json"), null);
    if (manifest?.kind === "evm-chain") {
      report.sources.push({
        id: d.name,
        kind: "evm-chain",
        status: manifest.status,
        reason: manifest.reason,
        rpc: manifest.rpc,
        scanned: manifest.scanned,
      });
      continue;
    }
    if (!manifest || manifest.kind !== "hiero-blocks") continue;
    const info: SourceInfo = {
      id: manifest.id,
      kind: manifest.kind,
      status: manifest.status,
      reason: manifest.reason,
      schema: manifest.repo ? { repo: manifest.repo, sha: manifest.sha } : undefined,
    };
    report.sources.push(info);

    const schemaFile = path.join(dir, "schema.json");
    if (!fs.existsSync(schemaFile)) {
      info.status = "missing";
      info.reason = info.reason ?? "no schema snapshot was collected";
      continue;
    }
    const schema = readSchemaSnapshot(schemaFile);
    info.schema = schema.source;
    // The gRPC matrix needs the schema and the node's counters, not its blocks.
    const afterFile = path.join(inputsDir, "grpc-after-tests", `${manifest.id}.txt`);
    const beforeFile = path.join(inputsDir, "grpc-before-tests", `${manifest.id}.txt`);
    const services = schema.grpcServices();
    if (services.length && fs.existsSync(afterFile)) {
      (report.grpc ??= {})[manifest.id] = analyzeGrpc(
        services,
        parseGrpcCounters(fs.readFileSync(afterFile, "utf8")),
        fs.existsSync(beforeFile) ? parseGrpcCounters(fs.readFileSync(beforeFile, "utf8")) : undefined,
      );
    }
    if (manifest.status === "missing") continue;
    const files = listBlockFiles(path.join(dir, "blocks"));
    if (!files.length) {
      info.status = "missing";
      info.reason = info.reason ?? "no block files were collected";
      continue;
    }
    log(`[coverage] ${manifest.id}: decoding ${files.length} blocks`);
    const skew = new Map<string, { type: string; field: number; kind: string; count: number }>();
    const onSkew = (s: SkewRecord) => {
      const key = `${s.type}#${s.field}#${s.kind}`;
      const e = skew.get(key) ?? { type: s.type, field: s.field, kind: s.kind, count: 0 };
      e.count++;
      skew.set(key, e);
    };
    const decodeOpts = { onSkew, shallow: STATE_VALUE_TYPES };
    const stream = readUnits(schema, files, { ...decodeOpts, nodeAccounts: new Set(manifest.nodeAccounts ?? [3]) });
    report.hiero[manifest.id] = analyzeHiero(schema, stream, attributor, decodeOpts);
    streams[manifest.id] = stream;
    aliases[manifest.id] = contractAliases(schema, stream);
    const clpr = analyzeClpr(schema, stream, attributor, decodeOpts);
    if (clpr) (report.clpr ??= {})[manifest.id] = clpr;

    info.blocks = { first: files[0].number, last: files[files.length - 1].number, count: stream.blocks.length };
    const last = stream.blocks[stream.blocks.length - 1];
    info.hapiVersion = last?.hapiVersion;
    info.softwareVersion = last?.softwareVersion;
    info.undecodableBlocks = stream.undecodableBlocks.length;
    info.skew = [...skew.values()].sort((a, b) => b.count - a.count);
    if (stream.undecodableBlocks.length && info.status === "ok") {
      info.status = "partial";
      info.reason = `${stream.undecodableBlocks.length} block file(s) could not be decoded`;
    }
    log(`[coverage] ${manifest.id}: ${stream.units.length} transactions, ${info.skew.length} skew entries`);
  }
  const evm = analyzeEvm({ inputsDir, hiero: streams, aliases }, attributor);
  if (evm) {
    report.evm = evm;
    log(`[coverage] evm: ${Object.keys(evm.contracts).length} contracts exercised of ${evm.surface.length} indexed`);
  }
  report.summary = summarize(report);
  return report;
}
