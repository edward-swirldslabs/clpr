import protobuf from "protobufjs";
import { describe, expect, it } from "vitest";
import { reachableShape, ShapeRecorder, type ShapeStats } from "./shape.js";
import { decodeMessage } from "./wire-decode.js";

const root = protobuf.parse(
  `
  syntax = "proto3";
  package proto;
  enum Mode { OFF = 0; ON = 1; AUTO = 2; }
  message KeyList { repeated Key keys = 1; }
  message Key { oneof key { bytes ed25519 = 1; KeyList keyList = 2; bytes ecdsa = 3; } }
  message Body { Key adminKey = 1; repeated string tags = 2; Mode mode = 3; bool flag = 4; optional Mode chosen = 5; }
  message Wrapper { bytes bodyBytes = 1; }
`,
  { keepCase: true },
).root;
root.resolveAll();
const Body = root.lookupType("proto.Body");
const Wrapper = root.lookupType("proto.Wrapper");

function record(type: protobuf.Type, obj: Record<string, unknown>, stats: ShapeStats, recorder = new ShapeRecorder(root)) {
  recorder.record(type, decodeMessage(type, type.encode(type.fromObject(obj)).finish()), stats);
}

describe("ShapeRecorder", () => {
  it("counts presence, oneof arms, enum values and repeated cardinality, recursing into Key", () => {
    const stats: ShapeStats = {};
    record(Body, { adminKey: { keyList: { keys: [{ ed25519: [1] }, { ecdsa: [2] }] } }, tags: ["a"], mode: 2 }, stats);
    record(Body, { tags: ["a", "b"], flag: true }, stats);

    expect(stats["Body.adminKey"]).toMatchObject({ set: 1, unset: 1 });
    expect(stats["Body.tags"]).toMatchObject({ set: 2, one: 1, many: 1 });
    // The second body leaves mode at its default: proto3 never writes it, but OFF was used.
    expect(stats["Body.mode"]).toMatchObject({ set: 1, unset: 1, values: { AUTO: 1, OFF: 1 } });
    expect(stats["Body.flag"].values).toEqual({ true: 1 });
    expect(stats["Key.key"].values).toEqual({ keyList: 1, ed25519: 1, ecdsa: 1 });
    expect(stats["KeyList.keys"]).toMatchObject({ set: 1, many: 1 });
  });

  it("does not count an absent enum with explicit presence as its default", () => {
    const stats: ShapeStats = {};
    record(Body, { tags: ["a"] }, stats);
    expect(stats["Body.chosen"].values).toBeUndefined();
  });

  it("descends into hinted bytes fields", () => {
    const stats: ShapeStats = {};
    const recorder = new ShapeRecorder(root, new Map([["proto.Wrapper.bodyBytes", "proto.Body"]]));
    const body = Body.encode(Body.fromObject({ mode: 1 })).finish();
    record(Wrapper, { bodyBytes: body }, stats, recorder);
    expect(stats["Body.mode"].values).toEqual({ ON: 1 });
  });

  it("restricts the top level to the `only` fields", () => {
    const stats: ShapeStats = {};
    new ShapeRecorder(root).record(Body, { mode: 1, tags: ["x"] }, stats, new Set(["mode"]));
    expect(Object.keys(stats)).toEqual(["Body.mode"]);
  });
});

describe("reachableShape", () => {
  it("enumerates every field and oneof reachable from a root, terminating on recursive types", () => {
    const shape = reachableShape(Body);
    expect(Object.keys(shape).sort()).toEqual(
      ["Body._chosen", "Body.adminKey", "Body.chosen", "Body.flag", "Body.mode", "Body.tags", "Key.ecdsa", "Key.ed25519", "Key.key", "Key.keyList", "KeyList.keys"].sort(),
    );
    expect(shape["Body.mode"].values).toEqual(["OFF", "ON", "AUTO"]);
    expect(shape["Key.key"]).toEqual({ kind: "oneof", values: ["ed25519", "keyList", "ecdsa"] });
    expect(shape["Body.tags"].kind).toBe("repeated");
  });
});
