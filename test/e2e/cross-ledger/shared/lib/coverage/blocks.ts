/**
 * Block-stream files -> transaction units.
 *
 * A node writes `<dir>/block-<shard>.<realm>.<node>/<36-digit number>.blk.gz`
 * (plus an empty `.mf` marker per completed block; the newest block can be a
 * zero-byte file still open). Within a block, a transaction appears as
 *
 *   signed_transaction, transaction_result, transaction_output*, trace_data*, state_changes?
 *
 * with exceptions this grouping has to tolerate (all seen in real Hiero blocks):
 *   - system transactions such as `state_signature_transaction` have no result;
 *   - `state_changes` items with no transaction of their own (queue pushes and
 *     pops, end-of-block singletons) sit between transactions;
 *   - children (bundle dispatches, synthetic transactions) carry a
 *     `parent_consensus_timestamp`, and a grouped parent's state changes are
 *     stamped with the parent's consensus time.
 * So state changes attach by timestamp, not by position: a transaction owns
 * the first item stamped with its consensus time, and everything else (no
 * matching transaction, or a second item with the same stamp) is kept as
 * block-level ("system") changes.
 */
import * as fs from "fs";
import * as path from "path";
import * as zlib from "zlib";
import type { Schema } from "./proto-schema.js";
import { T } from "./proto-schema.js";
import {
  asBytes,
  asList,
  asMessage,
  asNumber,
  decodeMessage,
  type Decoded,
  type DecodeOptions,
  oneofArm,
} from "./wire-decode.js";

export interface BlockFile {
  file: string;
  number: number;
}

const BLOCK_FILE_RE = /^(\d+)\.blk(\.gz)?$/;

/** Every non-empty block file under `dir` (recursively), in block-number order. */
export function listBlockFiles(dir: string): BlockFile[] {
  const out: BlockFile[] = [];
  const walk = (d: string) => {
    for (const entry of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, entry.name);
      if (entry.isDirectory()) {
        walk(p);
        continue;
      }
      const m = entry.name.match(BLOCK_FILE_RE);
      if (m && fs.statSync(p).size > 0) out.push({ file: p, number: Number(m[1]) });
    }
  };
  if (fs.existsSync(dir)) walk(dir);
  return out.sort((a, b) => a.number - b.number);
}

export function readBlockBytes(file: string): Uint8Array {
  const raw = fs.readFileSync(file);
  return file.endsWith(".gz") ? zlib.gunzipSync(raw) : raw;
}

/** Nanosecond-precision consensus time as a sortable key and a JS millisecond value. */
export interface ConsensusTime {
  key: string;
  ms: number;
}

export function consensusTime(ts: Decoded | undefined): ConsensusTime | undefined {
  if (!ts) return undefined;
  const seconds = asNumber(ts.seconds) ?? 0;
  const nanos = asNumber(ts.nanos) ?? 0;
  if (seconds === 0 && nanos === 0) return undefined;
  return { key: `${seconds}.${String(nanos).padStart(9, "0")}`, ms: seconds * 1000 + Math.floor(nanos / 1e6) };
}

export type UnitOrigin = "user" | "node" | "child" | "unhandled" | "result-only";

export interface TxUnit {
  block: number;
  /** TransactionBody `data` arm, or `(undecodable)` / `(none)`. */
  arm: string;
  body?: Decoded;
  /** Result status name (`SUCCESS`, `CLPR_…`), absent for unhandled system transactions. */
  status?: string;
  result?: Decoded;
  time?: ConsensusTime;
  /**
   * For units without a result (system transactions), the consensus time of
   * the last result before them: close enough to tell setup from tests.
   */
  approxMs?: number;
  parentKey?: string;
  payer?: { shard: number; realm: number; num: number };
  outputs: Decoded[];
  /** TraceData items (EVM call tree, logs, revert details) for this transaction, when the node wrote them. */
  traces?: Decoded[];
  stateChanges: Decoded[];
  origin: UnitOrigin;
  scheduled: boolean;
}

export interface BlockSummary {
  number: number;
  items: Record<string, number>;
  hapiVersion?: string;
  softwareVersion?: string;
}

export interface UnitStream {
  blocks: BlockSummary[];
  units: TxUnit[];
  /** State changes that matched no transaction (round/block boundary work). */
  systemStateChanges: Decoded[];
  undecodableBlocks: Array<{ file: string; error: string }>;
}

export interface UnitOptions extends DecodeOptions {
  /** Payer account numbers treated as the node itself (default: 3). */
  nodeAccounts?: ReadonlySet<number>;
}

function semver(v: Decoded | undefined): string | undefined {
  if (!v) return undefined;
  const base = `${asNumber(v.major) ?? 0}.${asNumber(v.minor) ?? 0}.${asNumber(v.patch) ?? 0}`;
  return typeof v.pre === "string" && v.pre ? `${base}-${v.pre}` : base;
}

/**
 * Decode every block file and group its items into transaction units.
 * Undecodable blocks are reported, not thrown.
 */
export function readUnits(schema: Schema, files: BlockFile[], opts: UnitOptions = {}): UnitStream {
  const blockType = schema.type(T.block);
  const itemType = schema.type(T.blockItem);
  const signedType = schema.type(T.signedTransaction);
  const bodyType = schema.type(T.transactionBody);
  const nodeAccounts = opts.nodeAccounts ?? new Set([3]);

  const stream: UnitStream = { blocks: [], units: [], systemStateChanges: [], undecodableBlocks: [] };
  const byTime = new Map<string, TxUnit>();
  let lastMs: number | undefined;

  for (const bf of files) {
    let block: Decoded;
    try {
      block = decodeMessage(blockType, readBlockBytes(bf.file), opts);
    } catch (e) {
      stream.undecodableBlocks.push({ file: bf.file, error: (e as Error).message });
      continue;
    }
    const summary: BlockSummary = { number: bf.number, items: {} };
    stream.blocks.push(summary);
    let current: TxUnit | undefined;

    const startUnit = (u: TxUnit) => {
      stream.units.push(u);
      current = u;
    };

    for (const raw of asList(block.items)) {
      const item = asMessage(raw);
      if (!item) continue;
      const kind = oneofArm(itemType, "item", item) ?? "(unknown)";
      summary.items[kind] = (summary.items[kind] ?? 0) + 1;

      switch (kind) {
        case "block_header": {
          const h = asMessage(item.block_header);
          summary.hapiVersion = semver(asMessage(h?.hapi_proto_version));
          summary.softwareVersion = semver(asMessage(h?.software_version));
          break;
        }
        case "signed_transaction": {
          const unit: TxUnit = {
            block: bf.number,
            arm: "(undecodable)",
            outputs: [],
            stateChanges: [],
            origin: "unhandled",
            scheduled: false,
          };
          try {
            const signed = decodeMessage(signedType, asBytes(item.signed_transaction) ?? new Uint8Array(), opts);
            const body = decodeMessage(bodyType, asBytes(signed.bodyBytes) ?? new Uint8Array(), opts);
            unit.body = body;
            unit.arm = oneofArm(bodyType, "data", body) ?? "(none)";
            const payer = asMessage(asMessage(body.transactionID)?.accountID);
            if (payer) {
              unit.payer = {
                shard: asNumber(payer.shardNum) ?? 0,
                realm: asNumber(payer.realmNum) ?? 0,
                num: asNumber(payer.accountNum) ?? -1,
              };
            }
          } catch {
            // Arm stays "(undecodable)"; the result, if any, still counts.
          }
          unit.approxMs = lastMs;
          startUnit(unit);
          break;
        }
        case "transaction_result": {
          const result = asMessage(item.transaction_result) ?? {};
          // A second result without its own signed_transaction (e.g. an inner
          // transaction whose bytes live inside its parent) gets its own unit.
          if (!current || current.result) {
            startUnit({
              block: bf.number,
              arm: "(result-only)",
              outputs: [],
              stateChanges: [],
              origin: "result-only",
              scheduled: false,
            });
          }
          const unit = current!;
          unit.result = result;
          unit.status = schema.responseCodeName(asNumber(result.status) ?? 0);
          unit.time = consensusTime(asMessage(result.consensus_timestamp));
          unit.parentKey = consensusTime(asMessage(result.parent_consensus_timestamp))?.key;
          unit.scheduled = "schedule_ref" in result;
          if (unit.time) {
            byTime.set(unit.time.key, unit);
            lastMs = unit.time.ms;
          }
          break;
        }
        case "transaction_output": {
          const out = asMessage(item.transaction_output);
          if (out && current) current.outputs.push(out);
          break;
        }
        case "trace_data": {
          // Follows its transaction's result and outputs, like an output.
          const trace = asMessage(item.trace_data);
          if (trace && current) (current.traces ??= []).push(trace);
          break;
        }
        case "state_changes": {
          const changes = asMessage(item.state_changes);
          if (!changes) break;
          const key = consensusTime(asMessage(changes.consensus_timestamp))?.key;
          // A transaction's own changes come first; a later item stamped with the
          // same time is the block/round boundary work that followed it.
          const owner = key ? byTime.get(key) : undefined;
          if (owner && owner.stateChanges.length === 0) owner.stateChanges.push(changes);
          else stream.systemStateChanges.push(changes);
          break;
        }
        default:
          break;
      }
    }
  }

  for (const u of stream.units) {
    if (u.origin === "result-only") continue;
    if (!u.result) u.origin = "unhandled";
    else if (u.parentKey) u.origin = "child";
    else if (u.payer && nodeAccounts.has(u.payer.num)) u.origin = "node";
    else u.origin = "user";
  }
  return stream;
}

/** The top-level unit a child descends from (itself when it has no parent in the stream). */
export function topLevel(unit: TxUnit, byTime: ReadonlyMap<string, TxUnit>): TxUnit {
  let u = unit;
  for (let hops = 0; u.parentKey && hops < 16; hops++) {
    const p = byTime.get(u.parentKey);
    if (!p) break;
    u = p;
  }
  return u;
}

export function indexByTime(units: readonly TxUnit[]): Map<string, TxUnit> {
  const m = new Map<string, TxUnit>();
  for (const u of units) if (u.time) m.set(u.time.key, u);
  return m;
}
