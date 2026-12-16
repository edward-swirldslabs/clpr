import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as zlib from "zlib";
import protobuf from "protobufjs";
import { afterAll, describe, expect, it } from "vitest";
import { Attributor } from "./attribute.js";
import { listBlockFiles, readUnits } from "./blocks.js";
import { analyzeHiero } from "./hiero.js";
import { Schema } from "./proto-schema.js";

// A minimal stand-in for the HAPI + block-stream schema: same packages and
// type names as the real protos, only the fields these tests use.
const root = new protobuf.Root();
for (const src of [
  `syntax = "proto3"; package proto;
   message Timestamp { int64 seconds = 1; int32 nanos = 2; }
   message AccountID { int64 shardNum = 1; int64 realmNum = 2; int64 accountNum = 3; }
   message TransactionID { Timestamp transactionValidStart = 1; AccountID accountID = 2; }
   message CryptoTransferTransactionBody { int64 amount = 1; }
   message ClprSubmitBundleTransactionBody { bytes channel_id = 1; bytes bundle_payload = 2; }
   message AtomicBatchTransactionBody { repeated bytes transactions = 1; }
   message TransactionBody {
     TransactionID transactionID = 1; string memo = 6;
     oneof data {
       CryptoTransferTransactionBody cryptoTransfer = 14;
       AtomicBatchTransactionBody atomic_batch = 74;
       ClprSubmitBundleTransactionBody clprSubmitBundle = 86;
       CryptoTransferTransactionBody clpr_close = 315;
     }
   }
   message SignedTransaction { bytes bodyBytes = 1; }
   enum ResponseCodeEnum { OK = 0; SUCCESS = 22; CLPR_NO_PROGRESS = 570; CLPR_CHANNEL_CLOSED = 1030; }`,
  `syntax = "proto3"; package com.hedera.hapi.block.stream.output;
   message TransactionResult { proto.ResponseCodeEnum status = 1; proto.Timestamp consensus_timestamp = 2; proto.Timestamp parent_consensus_timestamp = 3; }
   message CallContractOutput { bytes result = 1; }
   message TransactionOutput { oneof transaction { CallContractOutput contract_call = 2; } }
   message MapUpdateChange { bytes key = 1; }
   message StateChange { uint32 state_id = 1; oneof change_operation { MapUpdateChange map_update = 5; MapUpdateChange queue_pop = 8; } }
   message StateChanges { proto.Timestamp consensus_timestamp = 1; repeated StateChange state_changes = 2; }
   enum StateIdentifier { STATE_ID_UNKNOWN = 0; STATE_ID_ACCOUNTS = 2; STATE_ID_CLPR_CHANNELS = 60; }`,
  `syntax = "proto3"; package com.hedera.hapi.block.stream;
   message BlockHeader { uint64 number = 1; }
   message BlockItem { oneof item {
     BlockHeader block_header = 1; bytes signed_transaction = 4;
     com.hedera.hapi.block.stream.output.TransactionResult transaction_result = 5;
     com.hedera.hapi.block.stream.output.TransactionOutput transaction_output = 6;
     com.hedera.hapi.block.stream.output.StateChanges state_changes = 7;
     TraceData trace_data = 11; } }
   message TraceData { bytes evm_trace_data = 1; }
   message Block { repeated BlockItem items = 1; }`,
]) {
  protobuf.parse(src, root, { keepCase: true });
}
root.resolveAll();
const schema = new Schema(root, { repo: "test" });

const T0 = 1_800_000_000; // consensus seconds
const ts = (s: number, nanos = 0) => ({ seconds: T0 + s, nanos });

function signedTx(body: Record<string, unknown>): Uint8Array {
  const Body = root.lookupType("proto.TransactionBody");
  const Signed = root.lookupType("proto.SignedTransaction");
  return Signed.encode(Signed.fromObject({ bodyBytes: Body.encode(Body.fromObject(body)).finish() })).finish();
}
const payer = (num: number) => ({ transactionID: { accountID: { shardNum: 0, realmNum: 0, accountNum: num } } });

const items = [
  { block_header: { number: 0 } },
  // user transfer, its own state changes
  { signed_transaction: signedTx({ ...payer(1001), cryptoTransfer: { amount: 5 }, memo: "m" }) },
  { transaction_result: { status: 22, consensus_timestamp: ts(1) } },
  { state_changes: { consensus_timestamp: ts(1), state_changes: [{ state_id: 2, map_update: { key: [1] } }] } },
  // a system transaction with no result, then a block-level change owned by nobody
  { signed_transaction: signedTx({ ...payer(3), memo: "sig" }) },
  { state_changes: { consensus_timestamp: ts(1, 500), state_changes: [{ state_id: 60, queue_pop: {} }] } },
  // node-submitted bundle with a child call
  { signed_transaction: signedTx({ ...payer(3), clprSubmitBundle: { channel_id: [1] } }) },
  { transaction_result: { status: 570, consensus_timestamp: ts(20) } },
  { signed_transaction: signedTx({ ...payer(3), cryptoTransfer: { amount: 1 } }) },
  { transaction_result: { status: 22, consensus_timestamp: ts(20, 1), parent_consensus_timestamp: ts(20) } },
  { transaction_output: { contract_call: { result: [1] } } },
  { trace_data: { evm_trace_data: [9] } },
  // an atomic batch whose two inner transactions only emit results
  {
    signed_transaction: signedTx({
      ...payer(1001),
      atomic_batch: {
        transactions: [signedTx({ ...payer(1001), clpr_close: { amount: 1 } }), signedTx({ ...payer(1001), cryptoTransfer: { amount: 2 } })],
      },
    }),
  },
  { transaction_result: { status: 22, consensus_timestamp: ts(40) } },
  { transaction_result: { status: 1030, consensus_timestamp: ts(40, 1), parent_consensus_timestamp: ts(40) } },
  { transaction_result: { status: 22, consensus_timestamp: ts(40, 2), parent_consensus_timestamp: ts(40) } },
];

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "coverage-blocks-"));
const blockDir = path.join(dir, "block-0.0.3");
fs.mkdirSync(blockDir);
const Block = root.lookupType("com.hedera.hapi.block.stream.Block");
fs.writeFileSync(path.join(blockDir, `${"0".repeat(36)}.blk.gz`), zlib.gzipSync(Block.encode(Block.fromObject({ items })).finish()));
fs.writeFileSync(path.join(blockDir, `${"0".repeat(35)}1.blk.gz`), ""); // still open
fs.writeFileSync(path.join(blockDir, `${"0".repeat(36)}.mf`), "");
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

describe("block units", () => {
  const files = listBlockFiles(dir);
  const stream = readUnits(schema, files);

  it("lists non-empty block files only", () => {
    expect(files.map((f) => f.number)).toEqual([0]);
  });

  it("groups items into transactions and classifies their origin", () => {
    expect(stream.units.map((u) => [u.arm, u.status ?? null, u.origin])).toEqual([
      ["cryptoTransfer", "SUCCESS", "user"],
      ["(none)", null, "unhandled"],
      ["clprSubmitBundle", "CLPR_NO_PROGRESS", "node"],
      ["cryptoTransfer", "SUCCESS", "child"],
      ["atomic_batch", "SUCCESS", "user"],
      ["(result-only)", "CLPR_CHANNEL_CLOSED", "result-only"],
      ["(result-only)", "SUCCESS", "result-only"],
    ]);
  });

  it("attaches state changes by consensus time and keeps the rest as system changes", () => {
    expect(stream.units[0].stateChanges).toHaveLength(1);
    expect(stream.systemStateChanges).toHaveLength(1);
    expect(stream.units[3].outputs).toHaveLength(1);
    expect(stream.units[3].traces).toHaveLength(1);
  });
});

describe("analyzeHiero", () => {
  const stream = readUnits(schema, listBlockFiles(dir));
  // Tests ran from T0+10s to T0+30s; the batch at T0+40s is after them.
  const attributor = new Attributor([{ file: "happy-path", startMs: (T0 + 10) * 1000, endMs: (T0 + 30) * 1000, exit: 0 }], 0);
  const h = analyzeHiero(schema, stream, attributor);

  it("assigns batch inner results the arms of the inner transactions, in order", () => {
    expect(h.outcomes.clpr_close).toEqual({ CLPR_CHANNEL_CLOSED: expect.objectContaining({ total: 1 }) });
    expect(h.operations.hits["(result-only)"]).toBeUndefined();
  });

  it("splits hits by phase, suite and origin", () => {
    expect(h.operations.hits.clprSubmitBundle).toEqual({
      total: 1,
      byPhase: { tests: 1 },
      bySuite: { "happy-path": 1 },
      byOrigin: { node: 1 },
    });
    // Inherited Hiero transaction types are not reported.
    expect(h.operations.hits.cryptoTransfer).toBeUndefined();
  });

  it("reports only the CLPR transaction types", () => {
    expect(h.operations.surface).toEqual([
      { arm: "clprSubmitBundle", id: 86, group: "clpr" },
      { arm: "clpr_close", id: 315, group: "clpr" },
    ]);
  });

  it("lists the product response codes with the arms they were seen on", () => {
    expect(h.productCodes).toEqual([
      { name: "CLPR_NO_PROGRESS", code: 570, group: "clpr", arms: ["clprSubmitBundle"] },
      { name: "CLPR_CHANNEL_CLOSED", code: 1030, group: "clpr", arms: ["clpr_close"] },
    ]);
  });

  it("records request shape per CLPR arm", () => {
    expect(h.requestShape.clpr_close.fields["CryptoTransferTransactionBody.amount"]).toMatchObject({ set: 1 });
    expect(Object.keys(h.requestShape).sort()).toEqual(["clprSubmitBundle", "clpr_close"]);
  });

  it("counts CLPR state changes only", () => {
    // ACCOUNTS is Hiero state: not reported.
    expect(h.outputs.stateChanges).toEqual({});
    expect(h.outputs.systemStateChanges).toEqual({ CLPR_CHANNELS: { queue_pop: 1 } });
    expect(h.outputs.stateSurface).toEqual(["CLPR_CHANNELS"]);
  });
});
