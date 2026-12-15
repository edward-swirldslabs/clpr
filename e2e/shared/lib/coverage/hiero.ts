/**
 * Node dimensions from one Hiero node's transaction units, scoped to the
 * product: CLPR transaction types (operations, request shape, outcomes),
 * CLPR response codes, and changes to CLPR state.
 * The inherited Hiero surface (crypto, token, file, ... transactions and their
 * state) is not reported.
 */
import protobuf from "protobufjs";
import type { Attributor } from "./attribute.js";
import { indexByTime, type TxUnit, type UnitStream } from "./blocks.js";
import { addHit, type ArmGroup, type ArmShape, type HieroCoverage, type Hits, type ShapeEntry } from "./model.js";
import { type Schema, T } from "./proto-schema.js";
import { reachableShape, ShapeRecorder, type ShapeStats } from "./shape.js";
import { asBytes, asList, asMessage, decodeMessage, type DecodeOptions, oneofArm } from "./wire-decode.js";

export function armGroup(name: string, _id: number): ArmGroup {
  if (/^clpr/i.test(name)) return "clpr";
  return "hiero";
}

export function codeGroup(name: string, _code: number): ArmGroup | undefined {
  if (name.startsWith("CLPR_")) return "clpr";
  return undefined;
}

/**
 * CLPR for the product's state (`CLPR_*`);
 * undefined for the rest. A state the node's StateIdentifier doesn't name
 * (`#<id>`) is kept: it is reported so the missing name can be fixed.
 */
export function stateGroup(name: string): ArmGroup | "undeclared" | undefined {
  if (name.startsWith("CLPR_")) return "clpr";
  if (name.startsWith("#")) return "undeclared";
  return undefined;
}

/**
 * Atomic-batch inner transactions are emitted as results without their own
 * signed_transaction; their bodies live inside the batch. Give each such
 * result unit the arm and body of the matching inner transaction, in order.
 */
function resolveBatchInners(schema: Schema, units: TxUnit[], opts: DecodeOptions): void {
  if (!schema.hasType(T.atomicBatch)) return;
  const byTime = indexByTime(units);
  const pending = new Map<string, TxUnit[]>();
  for (const u of units) {
    if (u.origin !== "result-only" || !u.parentKey) continue;
    const list = pending.get(u.parentKey) ?? [];
    list.push(u);
    pending.set(u.parentKey, list);
  }
  const signedType = schema.type(T.signedTransaction);
  const bodyType = schema.type(T.transactionBody);
  for (const [parentKey, inners] of pending) {
    const parent = byTime.get(parentKey);
    const batch = parent?.arm === "atomic_batch" ? asMessage(parent.body?.atomic_batch) : undefined;
    if (!batch) continue;
    const txs = asList(batch.transactions);
    inners.forEach((u, i) => {
      const bytes = asBytes(txs[i]);
      if (!bytes) return;
      try {
        const signed = decodeMessage(signedType, bytes, opts);
        const body = decodeMessage(bodyType, asBytes(signed.bodyBytes) ?? new Uint8Array(), opts);
        u.body = body;
        u.arm = oneofArm(bodyType, "data", body) ?? "(none)";
        u.origin = "child";
      } catch {
        // Stays "(result-only)".
      }
    });
  }
}

function toArmShape(stats: ShapeStats, reachable: ReturnType<typeof reachableShape>): ArmShape {
  const fields: Record<string, ShapeEntry> = {};
  let covered = 0;
  for (const [key, def] of Object.entries(reachable)) {
    const st = stats[key];
    if (st && st.set > 0) covered++;
    if (!st) continue;
    fields[key] = { kind: def.kind, ...st, ...(def.values ? { allValues: def.values } : {}) };
  }
  return { reachable: Object.keys(reachable).length, covered, fields };
}

export function analyzeHiero(
  schema: Schema,
  stream: UnitStream,
  attributor: Attributor,
  opts: DecodeOptions = {},
): HieroCoverage {
  resolveBatchInners(schema, stream.units, opts);

  const bodyType = schema.type(T.transactionBody);
  const stateChangeType = schema.type(T.stateChange);
  const recorder = new ShapeRecorder(schema.root, undefined, opts);
  const arms = schema
    .transactionArms()
    .map((a) => ({ arm: a.name, id: a.id, group: armGroup(a.name, a.id) }))
    .filter((a) => a.group !== "hiero");
  const product = new Set(arms.map((a) => a.arm));

  const opHits: Record<string, Hits> = {};
  const outcomes: Record<string, Record<string, Hits>> = {};
  const shapeStats: Record<string, ShapeStats> = {};
  const stateChanges: Record<string, Record<string, number>> = {};
  const systemStateChanges: Record<string, Record<string, number>> = {};
  const codeArms = new Map<string, Set<string>>();

  const countChanges = (target: Record<string, Record<string, number>>, changes: ReturnType<typeof asMessage>) => {
    for (const raw of asList(changes?.state_changes)) {
      const sc = asMessage(raw);
      if (!sc) continue;
      const state = schema.stateIdName(typeof sc.state_id === "number" ? sc.state_id : -1);
      if (!stateGroup(state)) continue;
      const op = oneofArm(stateChangeType, "change_operation", sc) ?? "(none)";
      const row = (target[state] ??= {});
      row[op] = (row[op] ?? 0) + 1;
    }
  };

  for (const u of stream.units) {
    // Product state changes count whichever transaction made them (e.g. an EVM call queuing a CLPR message).
    for (const sc of u.stateChanges) countChanges(stateChanges, sc);
    // A CLPR code counts whichever transaction type returned it.
    if (u.status && codeGroup(u.status, schema.enumValues(T.responseCode)[u.status] ?? 0)) {
      (codeArms.get(u.status) ?? codeArms.set(u.status, new Set()).get(u.status)!).add(u.arm);
    }
    if (!product.has(u.arm)) continue;
    const { phase, suite } = attributor.attribute(u.time?.ms ?? u.approxMs);
    addHit((opHits[u.arm] ??= { total: 0 }), phase, suite, u.origin);
    if (u.status) addHit(((outcomes[u.arm] ??= {})[u.status] ??= { total: 0 }), phase, suite, u.origin);
    const armField = bodyType.fields[u.arm];
    const armMsg = asMessage(u.body?.[u.arm]);
    if (armField?.resolvedType instanceof protobuf.Type && armMsg) {
      recorder.record(armField.resolvedType, armMsg, (shapeStats[u.arm] ??= {}));
    }
  }
  for (const sc of stream.systemStateChanges) countChanges(systemStateChanges, sc);

  const requestShape: Record<string, ArmShape> = {};
  for (const [arm, stats] of Object.entries(shapeStats)) {
    const resolved = bodyType.fields[arm]?.resolvedType;
    if (resolved instanceof protobuf.Type) requestShape[arm] = toArmShape(stats, reachableShape(resolved));
  }

  const productCodes: HieroCoverage["productCodes"] = [];
  for (const [name, code] of Object.entries(schema.enumValues(T.responseCode))) {
    const group = codeGroup(name, code);
    if (group) productCodes.push({ name, code, group, arms: [...(codeArms.get(name) ?? [])].sort() });
  }
  productCodes.sort((a, b) => a.code - b.code);

  return {
    operations: { surface: arms, hits: opHits },
    requestShape,
    outcomes,
    productCodes,
    outputs: {
      stateChanges,
      systemStateChanges,
      stateSurface: Object.values(schema.enumNames(T.stateIdentifier))
        .map((n) => n.replace(/^STATE_ID_/, ""))
        .filter((n) => stateGroup(n)),
      changeOperations: schema.oneofArms(T.stateChange, "change_operation"),
    },
  };
}
