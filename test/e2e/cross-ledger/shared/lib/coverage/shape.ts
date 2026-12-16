/**
 * Request-shape coverage: one generic recorder for every message type.
 *
 * Statistics are keyed by `<Type>.<field>` (package `proto.` dropped), summed
 * over every occurrence of that type under one root (a TransactionBody arm).
 * Keying by type rather than by path keeps recursive types such as Key
 * (thresholdKey -> keys -> Key) finite and still answers the brief's
 * question: under CryptoCreate, which Key arms were ever used?
 *
 *   set / unset      the field was / was not on the wire
 *   empty/one/many   repeated fields: 0, 1, >1 elements
 *   values           enum value names and booleans seen (an absent proto3 enum counts as
 *                    its default, which is never on the wire)
 *   `<Type>.<oneof>` a pseudo-field whose `values` are the arms taken
 *
 * `reachableShape` enumerates the same keys from the schema alone, which is
 * the denominator.
 */
import protobuf from "protobufjs";
import { asBytes, decodeMessage, type Decoded, type DecodedValue, type DecodeOptions, typeName } from "./wire-decode.js";

export interface FieldStats {
  set: number;
  unset: number;
  empty?: number;
  one?: number;
  many?: number;
  values?: Record<string, number>;
}

export type ShapeStats = Record<string, FieldStats>;

/**
 * Bytes fields that carry a serialized message, as `<Type>.<field>` -> message
 * type. The walker descends into them as if they were message fields.
 */
export type BytesHints = ReadonlyMap<string, string>;

export const DEFAULT_BYTES_HINTS: BytesHints = new Map([
  ["proto.SignedTransaction.bodyBytes", "proto.TransactionBody"],
  ["proto.AtomicBatchTransactionBody.transactions", "proto.SignedTransaction"],
]);

export function shortType(t: protobuf.ReflectionObject): string {
  return typeName(t).replace(/^proto\./, "");
}

function bump(map: Record<string, number>, key: string, by = 1): void {
  map[key] = (map[key] ?? 0) + by;
}

export class ShapeRecorder {
  constructor(
    private readonly root: protobuf.Root,
    private readonly hints: BytesHints = DEFAULT_BYTES_HINTS,
    private readonly decodeOpts: DecodeOptions = {},
  ) {}

  /**
   * Record one message. `only`, when given, restricts this level (not nested
   * levels) to the named fields and oneofs: the common TransactionBody fields
   * are recorded without descending into the `data` arm.
   */
  record(type: protobuf.Type, msg: Decoded, stats: ShapeStats, only?: ReadonlySet<string>, depth = 0): void {
    if (depth > 32) return;
    const t = shortType(type);
    for (const oneof of type.oneofsArray) {
      if (only && !only.has(oneof.name)) continue;
      const arm = oneof.fieldsArray.find((f) => f.name in msg)?.name ?? "(none)";
      const st = (stats[`${t}.${oneof.name}`] ??= { set: 0, unset: 0 });
      if (arm === "(none)") st.unset++;
      else st.set++;
      bump((st.values ??= {}), arm);
    }
    for (const field of type.fieldsArray) {
      if (only && !only.has(field.name)) continue;
      const key = `${t}.${field.name}`;
      const st = (stats[key] ??= { set: 0, unset: 0 });
      const v = msg[field.name];
      if (v === undefined) {
        st.unset++;
        if (field.repeated) st.empty = (st.empty ?? 0) + 1;
        // proto3 never writes an enum field's default: absent means value 0 was used, unless
        // the field has explicit presence (`optional` / a oneof member, both set partOf).
        const resolved = field.resolvedType;
        if (!field.repeated && !field.partOf && resolved instanceof protobuf.Enum && 0 in resolved.valuesById) {
          bump((st.values ??= {}), resolved.valuesById[0]);
        }
        continue;
      }
      st.set++;
      const items: DecodedValue[] = field.repeated && Array.isArray(v) ? v : [v];
      if (field.repeated) {
        if (items.length === 1) st.one = (st.one ?? 0) + 1;
        else if (items.length > 1) st.many = (st.many ?? 0) + 1;
        else st.empty = (st.empty ?? 0) + 1;
      }
      const resolved = field.resolvedType;
      if (resolved instanceof protobuf.Enum) {
        for (const item of items) {
          if (typeof item === "number") bump((st.values ??= {}), resolved.valuesById[item] ?? `#${item}`);
        }
      } else if (field.type === "bool") {
        for (const item of items) bump((st.values ??= {}), String(item));
      } else if (resolved instanceof protobuf.Type) {
        for (const item of items) {
          if (item && typeof item === "object" && !(item instanceof Uint8Array) && !Array.isArray(item)) {
            this.record(resolved, item, stats, undefined, depth + 1);
          }
        }
      } else if (field.type === "bytes") {
        const hinted = this.hints.get(`${typeName(type)}.${field.name}`);
        if (!hinted) continue;
        const nested = this.root.lookupType(hinted);
        for (const item of items) {
          const bytes = asBytes(item);
          if (!bytes) continue;
          try {
            this.record(nested, decodeMessage(nested, bytes, this.decodeOpts), stats, undefined, depth + 1);
          } catch {
            this.decodeOpts.onSkew?.({ type: hinted, field: 0, kind: "undecodable" });
          }
        }
      }
    }
  }
}

/** Every `<Type>.<field>` / `<Type>.<oneof>` key reachable from `root`, with enum value names. */
export function reachableShape(
  rootType: protobuf.Type,
  only?: ReadonlySet<string>,
  hints: BytesHints = DEFAULT_BYTES_HINTS,
): Record<string, { kind: "field" | "repeated" | "oneof"; values?: string[] }> {
  const out: Record<string, { kind: "field" | "repeated" | "oneof"; values?: string[] }> = {};
  const seen = new Set<string>();
  const queue: protobuf.Type[] = [rootType];
  while (queue.length) {
    const type = queue.shift()!;
    const full = typeName(type);
    if (seen.has(full)) continue;
    seen.add(full);
    const t = shortType(type);
    const filter = type === rootType ? only : undefined;
    for (const oneof of type.oneofsArray) {
      if (filter && !filter.has(oneof.name)) continue;
      out[`${t}.${oneof.name}`] = { kind: "oneof", values: oneof.fieldsArray.map((f) => f.name) };
    }
    for (const field of type.fieldsArray) {
      if (filter && !filter.has(field.name)) continue;
      const entry: { kind: "field" | "repeated" | "oneof"; values?: string[] } = {
        kind: field.repeated ? "repeated" : "field",
      };
      const resolved = field.resolvedType;
      if (resolved instanceof protobuf.Enum) entry.values = Object.keys(resolved.values);
      else if (field.type === "bool") entry.values = ["true", "false"];
      else if (resolved instanceof protobuf.Type) queue.push(resolved);
      else if (field.type === "bytes") {
        const hinted = hints.get(`${full}.${field.name}`);
        if (hinted) queue.push(type.root.lookupType(hinted));
      }
      out[`${t}.${field.name}`] = entry;
    }
  }
  return out;
}
