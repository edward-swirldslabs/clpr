/**
 * Tolerant protobuf decoder driven by protobufjs reflection.
 *
 * protobufjs' generated `Type.decode` trusts the schema: a field whose wire
 * type no longer matches its declared type (a block written by an older or
 * newer node than the .proto files we loaded) is misread, and the decode
 * usually dies a few bytes later with "invalid wire type". Every block from
 * a node build older than our schema does this on its BlockStreamInfo
 * singleton, so a coverage run cannot use it.
 *
 * This walker reads the wire format itself instead:
 *   - only fields present on the wire become keys, so `key in obj` is exact
 *     presence (proto3 defaults never appear);
 *   - an unknown field number, or a known field arriving with the wrong wire
 *     type, is skipped by its actual wire type and reported as skew;
 *   - a nested message that fails to decode is dropped and reported, without
 *     losing its siblings, because its bytes are length-bounded.
 *
 * Values: 32-bit ints, floats and enums as numbers; 64-bit ints as numbers
 * when safe, else decimal strings; bytes as Uint8Array; strings; booleans.
 */
import protobuf from "protobufjs";

export type DecodedValue = number | string | boolean | Uint8Array | Decoded | DecodedValue[];
export interface Decoded {
  [field: string]: DecodedValue;
}

export type SkewKind = "unknown-field" | "wire-type-mismatch" | "undecodable";

export interface SkewRecord {
  /** Fully-qualified message type, without protobufjs' leading dot. */
  type: string;
  field: number;
  kind: SkewKind;
}

export interface DecodeOptions {
  onSkew?: (skew: SkewRecord) => void;
  /**
   * Message types (fully qualified, no leading dot) to keep as raw bytes
   * instead of decoding: large state values the caller only decodes on demand.
   */
  shallow?: ReadonlySet<string>;
}

const WIRE_VARINT = 0;
const WIRE_FIXED64 = 1;
const WIRE_LEN = 2;
const WIRE_FIXED32 = 5;

const SCALAR_WIRE: Record<string, number> = {
  int32: WIRE_VARINT,
  int64: WIRE_VARINT,
  uint32: WIRE_VARINT,
  uint64: WIRE_VARINT,
  sint32: WIRE_VARINT,
  sint64: WIRE_VARINT,
  bool: WIRE_VARINT,
  fixed64: WIRE_FIXED64,
  sfixed64: WIRE_FIXED64,
  double: WIRE_FIXED64,
  string: WIRE_LEN,
  bytes: WIRE_LEN,
  fixed32: WIRE_FIXED32,
  sfixed32: WIRE_FIXED32,
  float: WIRE_FIXED32,
};

export function typeName(t: protobuf.ReflectionObject): string {
  return t.fullName.replace(/^\./, "");
}

function longValue(v: number | { toString(): string }): number | string {
  if (typeof v === "number") return v;
  const s = v.toString();
  const n = Number(s);
  return Number.isSafeInteger(n) ? n : s;
}

function readScalar(r: protobuf.Reader, type: string): DecodedValue {
  switch (type) {
    case "int32":
      return r.int32();
    case "uint32":
      return r.uint32();
    case "sint32":
      return r.sint32();
    case "int64":
      return longValue(r.int64());
    case "uint64":
      return longValue(r.uint64());
    case "sint64":
      return longValue(r.sint64());
    case "fixed64":
      return longValue(r.fixed64());
    case "sfixed64":
      return longValue(r.sfixed64());
    case "bool":
      return r.bool();
    case "fixed32":
      return r.fixed32();
    case "sfixed32":
      return r.sfixed32();
    case "float":
      return r.float();
    case "double":
      return r.double();
    case "string":
      return r.string();
    case "bytes":
      return r.bytes();
    default:
      throw new Error(`unsupported scalar type ${type}`);
  }
}

/** Wire type a single (unpacked) value of this field is encoded with. */
function expectedWire(field: protobuf.FieldBase): number | undefined {
  if (field.resolvedType instanceof protobuf.Enum) return WIRE_VARINT;
  if (field.resolvedType instanceof protobuf.Type) return WIRE_LEN;
  return SCALAR_WIRE[field.type];
}

function isPackable(field: protobuf.FieldBase): boolean {
  const w = expectedWire(field);
  return field.repeated && w !== undefined && w !== WIRE_LEN;
}

function readValue(r: protobuf.Reader, field: protobuf.FieldBase, opts: DecodeOptions): DecodedValue | undefined {
  const resolved = field.resolvedType;
  if (resolved instanceof protobuf.Enum) return r.int32();
  if (resolved instanceof protobuf.Type) {
    const bytes = r.bytes();
    if (opts.shallow?.has(typeName(resolved))) return bytes;
    return decodeNested(resolved, bytes, opts);
  }
  return readScalar(r, field.type);
}

function decodeNested(type: protobuf.Type, bytes: Uint8Array, opts: DecodeOptions): Decoded | undefined {
  try {
    return decodeMessage(type, bytes, opts);
  } catch {
    opts.onSkew?.({ type: typeName(type), field: 0, kind: "undecodable" });
    return undefined;
  }
}

function readMapEntry(r: protobuf.Reader, field: protobuf.MapField, opts: DecodeOptions): Decoded {
  const end = r.uint32() + r.pos;
  const entry: Decoded = {};
  while (r.pos < end) {
    const tag = r.uint32();
    const id = tag >>> 3;
    const wire = tag & 7;
    if (id === 1 && wire === SCALAR_WIRE[field.keyType]) {
      entry.key = readScalar(r, field.keyType);
    } else if (id === 2 && wire === expectedWire(field)) {
      const v = readValue(r, field, opts);
      if (v !== undefined) entry.value = v;
    } else {
      r.skipType(wire);
    }
  }
  return entry;
}

/**
 * Decode `bytes` as `type`. Throws only when the bytes are not protobuf at all
 * (invalid wire type, truncation); callers decoding nested or hinted bytes
 * should treat that as `undecodable` skew.
 */
export function decodeMessage(type: protobuf.Type, bytes: Uint8Array, opts: DecodeOptions = {}): Decoded {
  const r = protobuf.Reader.create(bytes);
  const out: Decoded = {};
  while (r.pos < r.len) {
    const tag = r.uint32();
    const id = tag >>> 3;
    const wire = tag & 7;
    if (id === 0) throw new Error(`field number 0 in ${typeName(type)} at offset ${r.pos}`);
    const field = type.fieldsById[id];
    if (!field) {
      opts.onSkew?.({ type: typeName(type), field: id, kind: "unknown-field" });
      r.skipType(wire);
      continue;
    }
    if (field instanceof protobuf.MapField) {
      if (wire !== WIRE_LEN) {
        opts.onSkew?.({ type: typeName(type), field: id, kind: "wire-type-mismatch" });
        r.skipType(wire);
        continue;
      }
      const list = (out[field.name] ??= []) as DecodedValue[];
      list.push(readMapEntry(r, field, opts));
      continue;
    }
    const want = expectedWire(field);
    if (field.repeated && wire === WIRE_LEN && isPackable(field)) {
      const end = r.uint32() + r.pos;
      const list = (out[field.name] ??= []) as DecodedValue[];
      while (r.pos < end) {
        const v = readValue(r, field, opts);
        if (v !== undefined) list.push(v);
      }
      continue;
    }
    if (wire !== want) {
      opts.onSkew?.({ type: typeName(type), field: id, kind: "wire-type-mismatch" });
      r.skipType(wire);
      continue;
    }
    const v = readValue(r, field, opts);
    if (v === undefined) continue;
    if (field.repeated) {
      ((out[field.name] ??= []) as DecodedValue[]).push(v);
    } else {
      out[field.name] = v;
    }
  }
  return out;
}

/** Narrowing helpers for consumers walking decoded trees. */
export function asMessage(v: DecodedValue | undefined): Decoded | undefined {
  return v !== undefined && typeof v === "object" && !(v instanceof Uint8Array) && !Array.isArray(v) ? v : undefined;
}

export function asBytes(v: DecodedValue | undefined): Uint8Array | undefined {
  return v instanceof Uint8Array ? v : undefined;
}

export function asNumber(v: DecodedValue | undefined): number | undefined {
  if (typeof v === "number") return v;
  if (typeof v === "string" && /^-?\d+$/.test(v)) return Number(v);
  return undefined;
}

export function asList(v: DecodedValue | undefined): DecodedValue[] {
  return Array.isArray(v) ? v : [];
}

/** The name of the set arm of `oneof` in `msg`, if any. */
export function oneofArm(type: protobuf.Type, oneof: string, msg: Decoded): string | undefined {
  const o = type.oneofs?.[oneof];
  if (!o) return undefined;
  return o.fieldsArray.find((f) => f.name in msg)?.name;
}
