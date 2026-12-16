import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as zlib from "zlib";
import { ethers } from "ethers";
import protobuf from "protobufjs";
import { afterAll, describe, expect, it } from "vitest";
import { abiItems, type ContractAbi } from "./abi-index.js";
import { Attributor } from "./attribute.js";
import type { TxUnit, UnitStream } from "./blocks.js";
import { analyzeEvm, contractAliases, hieroEvmLogs } from "./evm.js";
import { Schema } from "./proto-schema.js";

const contract = (id: string, repo: string, abi: string[], deployable = true): ContractAbi => ({
  id,
  name: id.split(":").pop()!,
  repo,
  source: `src/${id.split(":").pop()}.sol`,
  scope: "src",
  deployable,
  ...abiItems(new ethers.Interface(abi).fragments.map((f) => JSON.parse(f.format("json")))),
});

const PROXY = "r:src/Proxy.sol:Proxy";
const MODULE = "r:src/Module.sol:Module";
const OTHER = "r2:src/Other.sol:Other";
const surface = [
  contract(PROXY, "r", ["function ping(uint256)", "function count() view returns (uint256)", "event Pinged(uint256)", "error NotAllowed()"]),
  contract(MODULE, "r", ["function admin()", "event AdminSet(address)"]),
  contract(OTHER, "r2", ["function ping(uint256)", "function unrelated()"]),
];
const iface = new ethers.Interface([
  "function ping(uint256)",
  "function admin()",
  "function count() view returns (uint256)",
  "event Pinged(uint256)",
  "event AdminSet(address)",
  "error NotAllowed()",
]);
const A = "0x00000000000000000000000000000000000000aa";
const B = "0x00000000000000000000000000000000000000bb";
const H = "0x00000000000000000000000000000000000000cc";
const V = "0x00000000000000000000000000000000000000ee";
const T0 = 1_800_000_000;

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "coverage-evm-"));
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));
fs.writeFileSync(path.join(dir, "abis.json"), JSON.stringify({ contracts: surface }));
fs.mkdirSync(path.join(dir, "evm-besu1"));
fs.writeFileSync(path.join(dir, "evm-besu1", "contracts.json"), JSON.stringify({ [A]: [PROXY] }));
const log = (address: string, ev: string, args: unknown[]) => {
  const { topics, data } = iface.encodeEventLog(ev, args);
  return { address, topics, data };
};
const txs = [
  { block: 1, time: T0 + 1, to: null, input: "0x60", status: 1, contractAddress: A, logs: [] },
  { block: 2, time: T0 + 20, to: A, input: iface.encodeFunctionData("ping", [1]), status: 1, logs: [log(A, "Pinged", [1])] },
  { block: 3, time: T0 + 21, to: A, input: iface.encodeFunctionData("admin"), status: 1, logs: [log(A, "AdminSet", [A])] },
  {
    block: 4,
    time: T0 + 22,
    to: A,
    input: iface.encodeFunctionData("ping", [2]),
    status: 0,
    logs: [],
    revertData: iface.encodeErrorResult("NotAllowed", []),
  },
  { block: 5, time: T0 + 23, to: B, input: iface.encodeFunctionData("ping", [3]), status: 1, logs: [] },
];
fs.writeFileSync(path.join(dir, "evm-besu1", "txs.jsonl.gz"), zlib.gzipSync(txs.map((t) => JSON.stringify(t)).join("\n")));
fs.mkdirSync(path.join(dir, "evm-hiero1"));
fs.writeFileSync(path.join(dir, "evm-hiero1", "contracts.json"), JSON.stringify({ [H]: [PROXY] }));
fs.writeFileSync(
  path.join(dir, "client-calls.jsonl"),
  [
    { network: "besu1", method: "eth_call", to: A, selector: iface.getFunction("count")!.selector, ok: true, ms: (T0 + 25) * 1000 },
    {
      network: "besu1",
      method: "eth_estimateGas",
      to: A,
      selector: iface.getFunction("ping")!.selector,
      ok: false,
      revert: new ethers.AbiCoder().encode(["string"], ["nope"]).replace(/^0x/, "0x08c379a0"),
      ms: (T0 + 26) * 1000,
    },
    // A view call to an address no transaction touched and whose code is unknown.
    { network: "besu1", method: "eth_call", to: V, selector: iface.getFunction("count")!.selector, ok: true, ms: (T0 + 27) * 1000 },
  ]
    .map((r) => JSON.stringify(r))
    .join("\n"),
);

const ethTx = ethers.Transaction.from({ to: H, data: iface.encodeFunctionData("ping", [9]), chainId: 298, nonce: 0, gasLimit: 100000, gasPrice: 1 });
const hieroUnit = (u: Partial<TxUnit>): TxUnit => ({
  block: 0,
  arm: "",
  status: "SUCCESS",
  time: { key: "x", ms: (T0 + 24) * 1000 },
  outputs: [],
  stateChanges: [],
  origin: "user",
  scheduled: false,
  ...u,
});
const hiero: UnitStream = {
  blocks: [],
  systemStateChanges: [],
  undecodableBlocks: [],
  units: [
    hieroUnit({ arm: "ethereumTransaction", body: { ethereumTransaction: { ethereum_data: ethers.getBytes(ethTx.unsignedSerialized) } } }),
    hieroUnit({
      arm: "contractCall",
      status: "REVERTED_SUCCESS",
      origin: "child",
      body: {
        contractCall: {
          contractID: { evm_address: ethers.getBytes("0x00000000000000000000000000000000000000dd") },
          functionParameters: ethers.getBytes(iface.encodeFunctionData("admin")),
        },
      },
    }),
  ],
};

describe("analyzeEvm", () => {
  const attributor = new Attributor([{ file: "happy-path", startMs: (T0 + 10) * 1000, endMs: (T0 + 30) * 1000, exit: 0 }], 0);
  const cov = analyzeEvm({ inputsDir: dir, hiero: { hiero1: hiero } }, attributor)!;
  const proxy = cov.contracts[PROXY];

  it("credits calls, logs and reverts to the contract identified by code, across networks", () => {
    expect(proxy.deployed).toBe(1);
    expect(proxy.networks.sort()).toEqual(["besu1", "hiero1"]);
    expect(proxy.functions["ping(uint256)"]).toMatchObject({ total: 3, reverted: 1, byOrigin: { besu1: 2, hiero1: 1 } });
    expect(proxy.events["Pinged(uint256)"].total).toBe(1);
    expect(proxy.errors["NotAllowed()"].total).toBe(1);
  });

  it("credits a selector the contract lacks to the same repo's contract that declares it", () => {
    expect(cov.contracts[MODULE].functions["admin()"].total).toBe(1);
    expect(cov.contracts[MODULE].events["AdminSet(address)"].total).toBe(1);
    expect(cov.contracts[OTHER]).toBeUndefined();
  });

  it("lists calls to unidentified code by address and signature instead of guessing a contract", () => {
    expect(cov.networks.besu1.unidentified).toEqual({ [`${B} ping(uint256)`]: 1, [`${V} count()`]: 1 });
    expect(cov.networks.hiero1.unidentified).toEqual({ "0x00000000000000000000000000000000000000dd admin()": 1 });
    // REVERTED_SUCCESS is a child whose parent rolled back, not a failed call.
    expect(cov.networks.hiero1.failed).toBe(0);
  });

  it("adds view calls and pre-flight reverts from the client records", () => {
    expect(proxy.simulated).toEqual({ "count()": { ok: 1, reverted: 0 }, "ping(uint256)": { ok: 0, reverted: 1 } });
    expect(proxy.errors["Error(string)"].total).toBe(1);
  });

  it("attributes hits to setup and test windows", () => {
    expect(proxy.functions["ping(uint256)"].byPhase).toEqual({ tests: 3 });
    expect(cov.networks.besu1).toMatchObject({ transactions: 5, failed: 1, creations: 1 });
  });
});

describe("Hiero system contracts", () => {
  const sysDir = fs.mkdtempSync(path.join(os.tmpdir(), "coverage-evm-sys-"));
  afterAll(() => fs.rmSync(sysDir, { recursive: true, force: true }));
  const verifier = new ethers.Interface(["function verifyBundle(bytes,bytes,bytes)", "function verifyConfig(bytes,bytes32,bytes)"]);
  const IClprVerifier = contract("clpr-smart-contracts:src/interfaces/IClprVerifier.sol:IClprVerifier", "clpr-smart-contracts", [
    "function verifyBundle(bytes,bytes,bytes)",
    "function verifyConfig(bytes,bytes32,bytes)",
  ], false);
  fs.writeFileSync(path.join(sysDir, "abis.json"), JSON.stringify({ contracts: [IClprVerifier] }));
  const QBFT = "0x000000000000000000000000000000000000016f";
  const HTS = "0x0000000000000000000000000000000000000167";
  fs.mkdirSync(path.join(sysDir, "evm-hiero1"));
  fs.mkdirSync(path.join(sysDir, "evm-hiero3"));
  fs.mkdirSync(path.join(sysDir, "evm-besu1"));
  fs.writeFileSync(
    path.join(sysDir, "evm-besu1", "txs.jsonl.gz"),
    zlib.gzipSync(JSON.stringify({ block: 1, time: T0 + 1, to: QBFT, input: verifier.encodeFunctionData("verifyBundle", ["0x", "0x", "0x"]), status: 1, logs: [] })),
  );
  const call = (to: string, data: string): TxUnit =>
    hieroUnit({
      arm: "contractCall",
      origin: "child",
      body: { contractCall: { contractID: { evm_address: ethers.getBytes(to) }, functionParameters: ethers.getBytes(data) } },
    });
  const evmNode: UnitStream = {
    blocks: [],
    systemStateChanges: [],
    undecodableBlocks: [],
    units: [call(QBFT, verifier.encodeFunctionData("verifyBundle", ["0x01", "0x", "0x"])), call(QBFT, "0xdeadbeef00"), call(HTS, "0x12345678")],
  };
  const noEvmNode: UnitStream = { blocks: [], systemStateChanges: [], undecodableBlocks: [], units: [] };
  const cov = analyzeEvm({ inputsDir: sysDir, hiero: { hiero1: evmNode, hiero3: noEvmNode } }, new Attributor([]))!;

  it("credits calls to a built-in verifier on a Hiero network to the named system contract", () => {
    const qbft = cov.contracts[`hiero-system:${QBFT}`];
    expect(qbft.functions["verifyBundle(bytes,bytes,bytes)"].total).toBe(1);
    const abi = cov.surface.find((c) => c.id === `hiero-system:${QBFT}`)!;
    expect(abi).toMatchObject({ name: "Besu QBFT verifier", scope: "system", source: "0x16f" });
    expect(abi.functions.map((f) => f.sig)).toEqual(
      expect.arrayContaining(["verifyBundle(bytes,bytes,bytes)", "verifyConfig(bytes,bytes32,bytes)"]),
    );
  });

  it("credits a selector the borrowed ABI lacks as the raw selector, and adds it to the surface", () => {
    expect(cov.contracts[`hiero-system:${QBFT}`].functions["0xdeadbeef"].total).toBe(1);
    expect(cov.surface.find((c) => c.id === `hiero-system:${QBFT}`)!.functions.map((f) => f.sig)).toContain("0xdeadbeef");
  });

  it("ignores Hiero's own system contracts (HTS and the rest): neither credited nor unidentified", () => {
    expect(cov.contracts[`hiero-system:${HTS}`]).toBeUndefined();
    expect(cov.surface.some((c) => c.id === `hiero-system:${HTS}`)).toBe(false);
    expect(cov.networks.hiero1.unidentified).toEqual({});
  });

  it("does not treat the same address on a non-Hiero network as a system contract", () => {
    expect(cov.networks.besu1.unidentified).toEqual({ [`${QBFT} verifyBundle(bytes,bytes,bytes)`]: 1 });
    expect(cov.contracts[`hiero-system:${QBFT}`].networks).toEqual(["hiero1"]);
  });

  it("adds no system contracts when no Hiero network has EVM traffic", () => {
    const none = analyzeEvm({ inputsDir: sysDir, hiero: { hiero3: noEvmNode } }, new Attributor([]))!;
    expect(none.surface.filter((c) => c.scope === "system")).toEqual([]);
  });
});

describe("Hiero traces (evm_trace_data)", () => {
  const trDir = fs.mkdtempSync(path.join(os.tmpdir(), "coverage-evm-trace-"));
  afterAll(() => fs.rmSync(trDir, { recursive: true, force: true }));
  const APP = "r:src/App.sol:App";
  const app = new ethers.Interface(["function send(bytes)", "event Sent(uint256 indexed id)", "error Nope(uint256)"]);
  const clpr = new ethers.Interface(["function sendMessage(bytes32,bytes32,bytes,bytes)"]);
  fs.writeFileSync(
    path.join(trDir, "abis.json"),
    JSON.stringify({ contracts: [contract(APP, "r", ["function send(bytes)", "event Sent(uint256 indexed id)", "error Nope(uint256)"])] }),
  );
  // The app was deployed by an EthereumTransaction: identified under its CREATE address (alias) only.
  const ALIAS = "0x1297ec440bb3b6dc0813571b90c9962388216a61";
  const LONG_ZERO = "0x00000000000000000000000000000000000003ea"; // 0.0.1002
  fs.mkdirSync(path.join(trDir, "evm-hiero1"));
  fs.writeFileSync(path.join(trDir, "evm-hiero1", "contracts.json"), JSON.stringify({ [ALIAS]: [APP] }));
  const cid = (num: number) => ({ shardNum: 0, realmNum: 0, contractNum: num });
  const traced = hieroUnit({
    arm: "contractCall",
    origin: "child",
    body: { contractCall: { contractID: cid(1002), functionParameters: ethers.getBytes(app.encodeFunctionData("send", ["0x01"])) } },
    traces: [
      {
        evm_trace_data: {
          contract_actions: [
            { call_type: 1, recipient_contract: cid(1002), input: ethers.getBytes(app.encodeFunctionData("send", ["0x01"])), call_depth: 0 },
            {
              call_type: 4,
              recipient_contract: cid(0x16e),
              input: ethers.getBytes(clpr.encodeFunctionData("sendMessage", [ethers.ZeroHash, ethers.ZeroHash, "0x", "0x"])),
              call_depth: 1,
            },
            {
              call_type: 1,
              recipient_contract: cid(1002),
              input: ethers.getBytes(app.encodeFunctionData("send", ["0x02"])),
              revert_reason: ethers.getBytes(app.encodeErrorResult("Nope", [7])),
              call_depth: 1,
            },
          ],
          // Topics are stored with minimal bytes: Sent(5) has topic1 = 0x05.
          logs: [{ contract_id: cid(1002), topics: [ethers.getBytes(app.getEvent("Sent")!.topicHash), new Uint8Array([5])], data: new Uint8Array() }],
        },
      },
    ],
  });
  const untraced = hieroUnit({
    arm: "contractCall",
    origin: "child",
    body: { contractCall: { contractID: cid(1002), functionParameters: ethers.getBytes(app.encodeFunctionData("send", ["0x03"])) } },
  });
  const stream: UnitStream = { blocks: [], systemStateChanges: [], undecodableBlocks: [], units: [traced, untraced] };
  const aliases = { hiero1: new Map([[LONG_ZERO, ALIAS]]) };
  const cov = analyzeEvm({ inputsDir: trDir, hiero: { hiero1: stream }, aliases }, new Attributor([]))!;

  it("credits every traced call, an inner system call included, and falls back to the body without a trace", () => {
    expect(cov.contracts[APP].functions["send(bytes)"]).toMatchObject({ total: 3, reverted: 1 });
    expect(cov.contracts["hiero-system:0x000000000000000000000000000000000000016e"].functions["sendMessage(bytes32,bytes32,bytes,bytes)"].total).toBe(1);
    expect(cov.networks.hiero1).toMatchObject({ transactions: 2, internalCalls: 2, tracedLogs: 1, unidentified: {} });
  });

  it("reads an inner call's revert reason as a custom error", () => {
    expect(cov.contracts[APP].errors["Nope(uint256)"].total).toBe(1);
  });

  it("reads trace logs, left-padding the minimal-byte topics, matched to the alias identity", () => {
    expect(cov.contracts[APP].events["Sent(uint256)"].total).toBe(1);
    expect(hieroEvmLogs(stream)[0].topics[1]).toBe(ethers.zeroPadValue("0x05", 32));
  });

  it("leaves a long-zero call unidentified without the alias map", () => {
    const bare = analyzeEvm({ inputsDir: trDir, hiero: { hiero1: stream } }, new Attributor([]))!;
    expect(Object.keys(bare.networks.hiero1.unidentified)).toContain(`${LONG_ZERO} send(bytes)`);
  });
});

describe("contractAliases", () => {
  it("maps each contract account's long-zero address to its EVM alias from ACCOUNTS state changes", () => {
    const root = new protobuf.Root();
    protobuf.parse(
      `syntax = "proto3"; package proto;
       enum ResponseCodeEnum { OK = 0; }
       message AccountID { int64 shardNum = 1; int64 realmNum = 2; int64 accountNum = 3; }
       message Account { AccountID account_id = 1; bytes alias = 2; bool smart_contract = 3; }`,
      root,
      { keepCase: true },
    );
    protobuf.parse(
      `syntax = "proto3"; package com.hedera.hapi.block.stream.output;
       message MapChangeValue { oneof value_choice { proto.Account account_value = 2; } }
       enum StateIdentifier { STATE_ID_UNKNOWN = 0; STATE_ID_ACCOUNTS = 2; }`,
      root,
      { keepCase: true },
    );
    root.resolveAll();
    const update = (num: number, alias: string, smart: boolean) => ({
      state_id: 2,
      map_update: { value: { account_value: { account_id: { accountNum: num }, alias: ethers.getBytes(alias), smart_contract: smart } } },
    });
    const unit = hieroUnit({
      stateChanges: [{ state_changes: [update(1002, "0x" + "ab".repeat(20), true), update(1003, "0x" + "cd".repeat(20), false)] as never }],
    });
    const m = contractAliases(new Schema(root, { repo: "t" }), { blocks: [], systemStateChanges: [], undecodableBlocks: [], units: [unit] });
    expect([...m]).toEqual([["0x00000000000000000000000000000000000003ea", "0x" + "ab".repeat(20)]]);
  });
});
