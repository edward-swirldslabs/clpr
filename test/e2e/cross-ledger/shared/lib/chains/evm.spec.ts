import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { ethers } from "ethers";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { getNetworkDef } from "#catalog/networks.js";
import { withGasHeadroom } from "../gas-headroom.js";
import { LockedSigner } from "../locked-signer.js";
import { NonceSafeWallet } from "../nonce-safe-wallet.js";
import { deriveTxSenderKey } from "../tx-sender.js";
import { EvmClient } from "./evm.js";
import { HIERO_GAS_LIMITS, WEIBAR_PER_TINYBAR } from "./hiero.js";
import { HieroEvmClient } from "./hiero-evm.js";

const CHAIN_ID = 1337n;
const BASE_KEY = `0x${"42".repeat(32)}`;
const APP = `0x${"0a".repeat(20)}`;
const ESTIMATE = 100_000n;
const REVERT_DATA = "0x08c379a0";
const ABI = ["function poke(uint256 x) payable"];

interface Sent {
  to: string | null;
  value: bigint;
  gasLimit: bigint;
}

/**
 * An in-memory EVM behind JSON-RPC: it estimates every call at ESTIMATE, or reverts the estimate
 * with REVERT_DATA, and mines each accepted transaction a few ms later with the status it is told.
 */
class FakeChain {
  block = 1;
  nonces = new Map<string, number>();
  receipts = new Map<string, Record<string, unknown>>();
  sent: Sent[] = [];
  methods: string[] = [];
  revertEstimate = false;
  mineStatus = 1;
  balance = 0n;

  accept(raw: string): string {
    const tx = ethers.Transaction.from(raw);
    const from = tx.from!.toLowerCase();
    this.nonces.set(from, tx.nonce + 1);
    this.sent.push({ to: tx.to, value: tx.value, gasLimit: tx.gasLimit });
    const status = this.mineStatus;
    setTimeout(() => {
      this.receipts.set(tx.hash!, {
        transactionHash: tx.hash, transactionIndex: "0x0", blockHash: ethers.zeroPadValue(ethers.toBeHex(this.block), 32),
        blockNumber: ethers.toBeHex(this.block), from, to: tx.to, contractAddress: null, cumulativeGasUsed: "0x5208",
        gasUsed: "0x5208", effectiveGasPrice: "0x1", logs: [], logsBloom: `0x${"00".repeat(256)}`, type: "0x0",
        status: ethers.toBeHex(status),
      });
    }, 5);
    return tx.hash!;
  }
}

class FakeProvider extends ethers.JsonRpcProvider {
  constructor(private readonly chain: FakeChain) {
    super(undefined, undefined, { staticNetwork: ethers.Network.from(CHAIN_ID), batchMaxCount: 1, pollingInterval: 5, cacheTimeout: -1 });
  }

  override async _send(payload: ethers.JsonRpcPayload | ethers.JsonRpcPayload[]): Promise<ethers.JsonRpcResult[]> {
    const { id, method, params } = payload as ethers.JsonRpcPayload;
    this.chain.methods.push(method);
    if (method === "eth_estimateGas" && this.chain.revertEstimate) {
      return [{ id, error: { code: 3, message: "execution reverted", data: REVERT_DATA } } as unknown as ethers.JsonRpcResult];
    }
    return [{ id, result: this.answer(method, params as string[]) }];
  }

  private answer(method: string, args: string[]): unknown {
    switch (method) {
      case "eth_chainId": return ethers.toBeHex(CHAIN_ID);
      // A new block per poll, as on a live chain: a wait that subscribes after its tx is mined still sees one.
      case "eth_blockNumber": return ethers.toBeHex(++this.chain.block);
      case "eth_gasPrice": return "0x1";
      case "eth_getTransactionCount": return ethers.toBeHex(this.chain.nonces.get(args[0].toLowerCase()) ?? 0);
      case "eth_estimateGas": return ethers.toBeHex(ESTIMATE);
      case "eth_sendRawTransaction": return this.chain.accept(args[0]);
      case "eth_getTransactionReceipt": return this.chain.receipts.get(args[0]) ?? null;
      case "eth_getBalance": return ethers.toBeHex(this.chain.balance);
      case "eth_getBlockByNumber": {
        const number = ethers.toBeHex(this.chain.block);
        return {
          number, hash: ethers.zeroPadValue(number, 32), parentHash: ethers.ZeroHash, timestamp: "0x1", nonce: "0x0000000000000000",
          difficulty: "0x0", gasLimit: "0x1c9c380", gasUsed: "0x0", miner: ethers.ZeroAddress, extraData: "0x", transactions: [],
        };
      }
      default: throw new Error(`unexpected ${method}`);
    }
  }
}

const ENV_KEYS = ["DEPLOYER_PRIVATE_KEY", "E2E_TX_SENDER_ID", "RUN_LOGS_DIR"] as const;

describe("chain layer EVM clients", () => {
  const saved = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
  let chain: FakeChain;
  let logsDir: string;

  beforeEach(() => {
    chain = new FakeChain();
    logsDir = fs.mkdtempSync(path.join(os.tmpdir(), "chains-evm-"));
    process.env.DEPLOYER_PRIVATE_KEY = BASE_KEY;
    process.env.E2E_TX_SENDER_ID = "track-a";
    process.env.RUN_LOGS_DIR = logsDir;
  });
  afterEach(() => {
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    fs.rmSync(logsDir, { recursive: true, force: true });
  });

  const besu = () => new EvmClient(getNetworkDef("besu1"), new FakeProvider(chain));
  const hiero = () => new HieroEvmClient(getNetworkDef("hiero1"), new FakeProvider(chain));
  const app = (client: EvmClient) => new ethers.Contract(APP, ABI, client.trackSigner()).getFunction("poke");

  describe("EvmClient", () => {
    it("acts as the track's own sender, or as the deployer when the track has none", async () => {
      const client = besu();
      expect((await client.trackIdentity()).address).toBe(ethers.computeAddress(deriveTxSenderKey(BASE_KEY, "track-a")));

      delete process.env.E2E_TX_SENDER_ID;
      expect((await client.trackIdentity()).address).toBe(ethers.computeAddress(BASE_KEY));
    });

    it("gives the same fresh identity for the same seed, a different one per seed, and never a track's", async () => {
      const client = besu();
      const a = await client.newIdentity("R1/besu1");

      expect((await client.newIdentity("R1/besu1")).address).toBe(a.address);
      expect((await client.newIdentity("R1/eth1")).address).not.toBe(a.address);
      expect(a.address).not.toBe((await client.trackIdentity()).address);
      process.env.E2E_TX_SENDER_ID = "R1/besu1";
      expect(a.address).not.toBe((await client.trackIdentity()).address);
      await expect(client.newIdentity("")).rejects.toThrow(/non-empty/);
    });

    it("serializes the track's sends across processes only when the track shares the deployer key", () => {
      expect(besu().trackSigner()).toBeInstanceOf(NonceSafeWallet);
      delete process.env.E2E_TX_SENDER_ID;
      expect(besu().trackSigner()).toBeInstanceOf(LockedSigner);
    });

    it("refuses to sign for another network's identity", async () => {
      const other = await hiero().newIdentity("x");
      expect(() => besu().signerFor(other)).toThrow(/belongs to hiero1/);
    });

    it("sends a write at the node's estimate, and with headroom when asked", async () => {
      const client = besu();
      await client.write(app(client), [1n], { gas: "routerCall" });
      await client.write(app(client), [1n], { gas: "routerCall", headroom: true });

      expect(chain.sent.map((s) => s.gasLimit)).toEqual([ESTIMATE, withGasHeadroom(ESTIMATE)]);
    });

    it("sends value as the EVM reads it", async () => {
      const client = besu();
      await client.write(app(client), [1n], { gas: "routerCall", value: 7n });

      expect(chain.sent[0].value).toBe(7n);
    });

    it("reports a write whose estimate reverts with its revert data, and sends nothing", async () => {
      const client = besu();
      chain.revertEstimate = true;

      expect(await client.attempt(app(client), [1n], { gas: "routerCall" })).toEqual({ ok: false, revertData: REVERT_DATA });
      expect(chain.sent).toEqual([]);
    });

    it("sends a write that passes its estimate and reports its receipt", async () => {
      const client = besu();
      const outcome = await client.attempt(app(client), [1n], { gas: "routerCall" });

      expect(outcome.ok).toBe(true);
      expect(chain.sent[0].gasLimit).toBe(ESTIMATE);
    });

    it("reports a mined revert as not ok, without throwing", async () => {
      const client = besu();
      chain.mineStatus = 0;
      const tx = await client.write(app(client), [1n], { gas: "routerCall" });

      expect(await client.waitFinal(tx)).toMatchObject({ network: "besu1", ok: false, status: "0" });
    });

    it("funds an identity from the track's signer, and fails when the transfer does", async () => {
      const client = besu();
      const to = await client.newIdentity("recipient");
      await client.fund(to, 5n);

      expect(chain.sent[0]).toMatchObject({ to: to.address, value: 5n });
      chain.mineStatus = 0;
      await expect(client.fund(to, 5n)).rejects.toThrow(/funding .* failed/);
    });

    it("reads a native balance in the EVM's unit", async () => {
      chain.balance = 123n;
      expect(await besu().nativeBalance(APP)).toBe(123n);
      expect(besu().nativeDecimals).toBe(18);
    });
  });

  describe("HieroEvmClient", () => {
    it("sends every write at its family's fixed limit and never asks for an estimate", async () => {
      const client = hiero();
      await client.write(app(client), [1n], { gas: "settlementCall" });
      await client.write(app(client), [1n], { gas: "routerCall", headroom: true });

      expect(chain.sent.map((s) => s.gasLimit)).toEqual([
        BigInt(HIERO_GAS_LIMITS.settlementCall),
        BigInt(HIERO_GAS_LIMITS.routerCall),
      ]);
      expect(chain.methods).not.toContain("eth_estimateGas");
    });

    it("carries value in weibars over JSON-RPC for an amount in tinybars", async () => {
      const client = hiero();
      await client.write(app(client), [1n], { gas: "routerCall", value: 3n });

      expect(chain.sent[0].value).toBe(3n * WEIBAR_PER_TINYBAR);
    });

    it("sends a write that may revert, and reports a mined revert without data", async () => {
      const client = hiero();
      chain.mineStatus = 0;
      const outcome = await client.attempt(app(client), [1n], { gas: "appCall" });

      if (outcome.ok) throw new Error("expected the write to revert");
      expect(outcome.revertData).toBeUndefined();
      expect(outcome.receipt?.status).toBe(0);
      expect(chain.sent[0].gasLimit).toBe(BigInt(HIERO_GAS_LIMITS.appCall));
      expect(chain.methods).not.toContain("eth_estimateGas");
    });

    it("funds at the transfer limit, with the amount in tinybars", async () => {
      const client = hiero();
      await client.fund(APP, 2n);

      expect(chain.sent[0]).toMatchObject({ value: 2n * WEIBAR_PER_TINYBAR, gasLimit: BigInt(HIERO_GAS_LIMITS.transfer) });
      expect(chain.methods).not.toContain("eth_estimateGas");
    });

    it("reads a native balance in tinybars", async () => {
      chain.balance = 9n * WEIBAR_PER_TINYBAR;
      expect(await hiero().nativeBalance(APP)).toBe(9n);
      expect(hiero().nativeDecimals).toBe(8);
    });
  });
});
