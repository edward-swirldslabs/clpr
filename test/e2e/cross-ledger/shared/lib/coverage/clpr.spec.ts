import protobuf from "protobufjs";
import { describe, expect, it } from "vitest";
import { Attributor } from "./attribute.js";
import type { TxUnit, UnitStream } from "./blocks.js";
import { analyzeClpr } from "./clpr.js";
import { Schema } from "./proto-schema.js";

// Just the CLPR state and block-stream output types analyzeClpr reads, under their real names.
const root = new protobuf.Root();
for (const src of [
  `syntax = "proto3"; package proto;
   enum ResponseCodeEnum { OK = 0; SUCCESS = 22; }
   message ContractCallTransactionBody { bytes functionParameters = 4; }`,
  `syntax = "proto3"; package com.hedera.hapi.node.state.clpr;
   enum ClprChannelStatus { PENDING = 0; ACTIVE = 1; PAUSED = 2; CLOSED = 5; }
   enum ClprMessageReplyStatus { SUCCESS = 0; APPLICATION_ERROR = 1; CONNECTOR_NOT_FOUND = 2; }
   message ClprMessage { bytes message_data = 4; }
   message ClprMessageReply { uint64 message_id = 1; ClprMessageReplyStatus status = 2; }
   message ClprControlMessage {}
   message ClprMessagePayload { oneof payload { ClprMessage message = 1; ClprMessageReply message_reply = 2; ClprControlMessage control = 3; } }
   message ClprMessageValue { ClprMessagePayload payload = 1; }
   message ClprChannel { bytes channel_id = 1; ClprChannelStatus status = 2; uint64 received_message_id = 3; }`,
  `syntax = "proto3"; package com.hedera.hapi.block.stream.output;
   message MapChangeKey { bytes proto_bytes_key = 1; }
   message MapChangeValue { oneof value_choice {
     com.hedera.hapi.node.state.clpr.ClprChannel clpr_channel_value = 33;
     com.hedera.hapi.node.state.clpr.ClprMessageValue clpr_message_value = 35; } }
   message MapUpdateChange { MapChangeKey key = 1; MapChangeValue value = 2; }
   message MapDeleteChange { MapChangeKey key = 1; }
   message StateChange { uint32 state_id = 1; oneof change_operation { MapUpdateChange map_update = 5; MapDeleteChange map_delete = 6; } }
   enum StateIdentifier { STATE_ID_UNKNOWN = 0; STATE_ID_CLPR_CHANNELS = 60; STATE_ID_CLPR_MESSAGE_QUEUE = 62; }`,
]) {
  protobuf.parse(src, root, { keepCase: true });
}
root.resolveAll();
const schema = new Schema(root, { repo: "test" });

const CH = new Uint8Array([0xab]);
const channel = (status: number, received: number) => ({
  state_id: 60,
  map_update: { value: { clpr_channel_value: { channel_id: CH, status, received_message_id: received } } },
});
const queued = (payload: Record<string, unknown>) => ({ state_id: 62, map_update: { value: { clpr_message_value: { payload } } } });
const reply = (status?: number) => queued({ message_reply: status === undefined ? { message_id: 1 } : { message_id: 1, status } });

let t = 0;
function unit(arm: string, changes: unknown[], extra: Partial<TxUnit> = {}): TxUnit {
  t++;
  return {
    block: 0,
    arm,
    status: "SUCCESS",
    time: { key: `${t}.000000000`, ms: t * 1000 },
    outputs: [],
    stateChanges: changes.length ? [{ state_changes: changes as never }] : [],
    origin: "node",
    scheduled: false,
    ...extra,
  };
}

const units: TxUnit[] = [
  unit("clprCompleteChannel", [channel(0, 0)], { origin: "user" }),
  unit("clprCompleteChannel", [channel(1, 0)], { origin: "user" }),
  // app sends a DATA message
  unit("ethereumTransaction", [queued({ message: { message_data: [1] } })], { origin: "user" }),
  // bundle of 3: two inbound DATA (one answered SUCCESS, one APPLICATION_ERROR) + one inbound REPLY
  unit("clprSubmitBundle", [channel(1, 3), reply(), reply(1), { state_id: 62, map_delete: { key: {} } }]),
  // the bundle's dispatch to the app
  unit("contractCall", [], {
    origin: "child",
    parentKey: "4.000000000",
    body: { contractCall: { functionParameters: new Uint8Array([0x2a, 0xb0, 0x08, 0x09, 0]) } },
  }),
  // empty bundle that made no progress
  unit("clprSubmitBundle", [], { status: "CLPR_NO_PROGRESS" }),
  unit("clprCloseChannel", [channel(5, 3)], { origin: "user" }),
];
const stream: UnitStream = { blocks: [], units, systemStateChanges: [], undecodableBlocks: [] };

describe("analyzeClpr", () => {
  const c = analyzeClpr(schema, stream, new Attributor([]))!;

  it("derives bundle sizes, inbound types, mixed bundles and partial failures", () => {
    expect(c.bundles).toEqual({
      total: 2,
      byStatus: { SUCCESS: 1, CLPR_NO_PROGRESS: 1 },
      sizes: { "0": 1, N: 1 },
      maxSize: 3,
      mixed: 1,
      partialFailure: 1,
    });
    expect(c.inbound).toEqual({ message: 2, message_reply: 1 });
  });

  it("counts queued payload types, who queued them, and reply statuses (absent status = SUCCESS)", () => {
    expect(Object.fromEntries(Object.entries(c.queued).map(([k, v]) => [k, v.total]))).toEqual({ message: 1, message_reply: 2 });
    expect(c.queuedBy).toEqual({ ethereumTransaction: 1, clprSubmitBundle: 2 });
    expect(Object.fromEntries(Object.entries(c.replyStatuses).map(([k, v]) => [k, v.total]))).toEqual({
      SUCCESS: 1,
      APPLICATION_ERROR: 1,
    });
    expect(c.acked).toBe(1);
  });

  it("tracks channel status transitions", () => {
    expect(c.channelTransitions).toEqual({ "(new) → PENDING": 1, "PENDING → ACTIVE": 1, "ACTIVE → CLOSED": 1 });
    expect(c.surface.channelStatuses).toEqual(["PENDING", "ACTIVE", "PAUSED", "CLOSED"]);
  });

  it("names the bundle's child dispatches by selector", () => {
    expect(c.dispatch).toEqual({ "contractCall:onClprMessage": { SUCCESS: 1 } });
  });

  it("is undefined for a node without CLPR state", () => {
    const plain = new protobuf.Root();
    protobuf.parse(`syntax = "proto3"; package com.hedera.hapi.block.stream.output; enum StateIdentifier { STATE_ID_UNKNOWN = 0; }`, plain);
    protobuf.parse(`syntax = "proto3"; package proto; enum ResponseCodeEnum { OK = 0; }`, plain);
    plain.resolveAll();
    expect(analyzeClpr(new Schema(plain, { repo: "x" }), stream, new Attributor([]))).toBeUndefined();
  });
});
