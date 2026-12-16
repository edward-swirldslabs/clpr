import protobuf from "protobufjs";
import { describe, expect, it } from "vitest";
import { decodeMessage, type SkewRecord } from "./wire-decode.js";

function rootOf(src: string): protobuf.Root {
  const root = protobuf.parse(src, { keepCase: true }).root;
  root.resolveAll();
  return root;
}

// The schema the "node" wrote with...
const WRITER = rootOf(`
  syntax = "proto3";
  package t;
  enum Color { RED = 0; BLUE = 1; }
  message Inner { string name = 1; }
  message Msg {
    int32 count = 1;
    string label = 2;
    Inner inner = 3;
    repeated int32 packed = 4;
    repeated Inner items = 5;
    int64 big = 6;
    Color color = 7;
    bytes blob = 8;
    int32 retyped = 9;
    int32 added_later = 10;
  }
`);

// ...and the one the analyzer loaded: field 9 changed type, field 10 is unknown.
const READER = rootOf(`
  syntax = "proto3";
  package t;
  enum Color { RED = 0; BLUE = 1; }
  message Inner { string name = 1; }
  message Msg {
    int32 count = 1;
    string label = 2;
    Inner inner = 3;
    repeated int32 packed = 4;
    repeated Inner items = 5;
    int64 big = 6;
    Color color = 7;
    Inner blob = 8;
    string retyped = 9;
  }
`);

function encode(obj: Record<string, unknown>): Uint8Array {
  const t = WRITER.lookupType("t.Msg");
  return t.encode(t.fromObject(obj)).finish();
}

describe("decodeMessage", () => {
  it("keeps only fields present on the wire, with exact values", () => {
    const msg = decodeMessage(READER.lookupType("t.Msg"), encode({ label: "x", packed: [1, 2, 3], color: 1 }));
    expect(msg).toEqual({ label: "x", packed: [1, 2, 3], color: 1 });
    expect("count" in msg).toBe(false);
  });

  it("decodes repeated messages and 64-bit values beyond 2^53 as strings", () => {
    const msg = decodeMessage(
      READER.lookupType("t.Msg"),
      encode({ items: [{ name: "a" }, { name: "b" }], big: "9007199254740993", count: 7 }),
    );
    expect(msg.items).toEqual([{ name: "a" }, { name: "b" }]);
    expect(msg.big).toBe("9007199254740993");
    expect(msg.count).toBe(7);
  });

  it("reports unknown fields and wire-type mismatches as skew and keeps the siblings", () => {
    const skew: SkewRecord[] = [];
    const msg = decodeMessage(READER.lookupType("t.Msg"), encode({ count: 5, retyped: 42, added_later: 1, label: "ok" }), {
      onSkew: (s) => skew.push(s),
    });
    expect(msg).toEqual({ count: 5, label: "ok" });
    expect(skew).toEqual([
      { type: "t.Msg", field: 9, kind: "wire-type-mismatch" },
      { type: "t.Msg", field: 10, kind: "unknown-field" },
    ]);
  });

  it("drops a nested message that is not protobuf, reports it, and keeps decoding", () => {
    const skew: SkewRecord[] = [];
    // Field 8 was bytes for the writer; 0xff 0xff is not a valid message for the reader's Inner.
    const msg = decodeMessage(READER.lookupType("t.Msg"), encode({ blob: new Uint8Array([0xff, 0xff]), count: 1 }), {
      onSkew: (s) => skew.push(s),
    });
    expect(msg).toEqual({ count: 1 });
    expect(skew).toEqual([{ type: "t.Inner", field: 0, kind: "undecodable" }]);
  });

  it("keeps shallow message types as raw bytes", () => {
    const bytes = encode({ inner: { name: "deep" } });
    const msg = decodeMessage(READER.lookupType("t.Msg"), bytes, { shallow: new Set(["t.Inner"]) });
    expect(msg.inner).toBeInstanceOf(Uint8Array);
  });

  it("throws on bytes that are not protobuf at the top level", () => {
    expect(() => decodeMessage(READER.lookupType("t.Msg"), new Uint8Array([0x0f]))).toThrow();
  });
});
