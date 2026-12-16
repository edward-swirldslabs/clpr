import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { ethers } from "ethers";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { LockedSigner, senderLockDir } from "./locked-signer.js";

const CHAIN_ID = 1337n;
const KEY = `0x${"42".repeat(32)}`;
const REFUSED = `0x${"0e".repeat(20)}`; // eth_estimateGas reverts for this recipient
const REVERTING = `0x${"0f".repeat(20)}`; // mined with status 0
const PAYMENT = { to: `0x${"0a".repeat(20)}`, value: 0n, gasLimit: 21_000n, gasPrice: 1n, type: 0 };
// No price: the signer populates its fee data, which reads the "latest" block.
const { gasPrice: _gasPrice, type: _type, ...UNPRICED } = PAYMENT;

/**
 * An in-memory chain behind JSON-RPC: one account nonce per sender, a transaction mined a few ms
 * after it's accepted, and a nonce already used (pending or mined) or skipped refused the way
 * Besu does. Every send and mine is logged in order.
 */
class FakeChain {
  block = 1;
  mined = new Map<string, number>();
  pending = new Map<string, number[]>();
  receipts = new Map<string, Record<string, unknown>>();
  log: string[] = [];
  /** How many more `eth_getBlockByNumber("latest")` calls answer null, as Besu has done. */
  nullHeads = 0;

  count(from: string, tag: string): number {
    const mined = this.mined.get(from) ?? 0;
    return tag === "pending" ? mined + (this.pending.get(from) ?? []).length : mined;
  }

  accept(raw: string): string {
    const tx = ethers.Transaction.from(raw);
    const from = tx.from!.toLowerCase();
    if (tx.nonce !== this.count(from, "pending")) throw new Error(`nonce too low: got ${tx.nonce}`);
    this.pending.set(from, [...(this.pending.get(from) ?? []), tx.nonce]);
    this.log.push(`send ${tx.nonce}`);
    setTimeout(() => {
      this.block += 1;
      this.mined.set(from, tx.nonce + 1);
      this.pending.set(from, (this.pending.get(from) ?? []).filter((n) => n !== tx.nonce));
      this.receipts.set(tx.hash!, {
        transactionHash: tx.hash, transactionIndex: "0x0", blockHash: ethers.zeroPadValue(ethers.toBeHex(this.block), 32),
        blockNumber: ethers.toBeHex(this.block), from, to: tx.to, contractAddress: null, cumulativeGasUsed: "0x5208",
        gasUsed: "0x5208", effectiveGasPrice: "0x1", logs: [], logsBloom: `0x${"00".repeat(256)}`, type: "0x0",
        status: tx.to?.toLowerCase() === REVERTING ? "0x0" : "0x1",
      });
      this.log.push(`mined ${tx.nonce}`);
    }, 20);
    return tx.hash!;
  }
}

/** One process's view of the chain. Nonce reads answer after a short delay, as over a real connection. */
class FakeProvider extends ethers.JsonRpcProvider {
  constructor(private readonly chain: FakeChain) {
    super(undefined, undefined, { staticNetwork: ethers.Network.from(CHAIN_ID), batchMaxCount: 1, pollingInterval: 5, cacheTimeout: -1 });
  }

  override async _send(payload: ethers.JsonRpcPayload | ethers.JsonRpcPayload[]): Promise<ethers.JsonRpcResult[]> {
    const { id, method, params } = payload as ethers.JsonRpcPayload;
    const args = params as string[];
    try {
      return [{ id, result: await this.answer(method, args) }];
    } catch (err) {
      return [{ id, error: { code: -32000, message: (err as Error).message } } as unknown as ethers.JsonRpcResult];
    }
  }

  private async answer(method: string, args: string[]): Promise<unknown> {
    switch (method) {
      case "eth_chainId": return ethers.toBeHex(CHAIN_ID);
      case "eth_blockNumber": return ethers.toBeHex(this.chain.block);
      case "eth_gasPrice": return "0x1";
      case "eth_getTransactionCount":
        await new Promise((resolve) => setTimeout(resolve, 5));
        return ethers.toBeHex(this.chain.count(args[0].toLowerCase(), args[1]));
      case "eth_estimateGas":
        if ((args[0] as unknown as { to?: string }).to?.toLowerCase() === REFUSED) throw new Error("execution reverted");
        return "0x5208";
      case "eth_sendRawTransaction": return this.chain.accept(args[0]);
      case "eth_getTransactionReceipt": return this.chain.receipts.get(args[0]) ?? null;
      case "eth_getBlockByNumber": {
        if (args[0] === "latest" && this.chain.nullHeads > 0) {
          this.chain.nullHeads -= 1;
          return null;
        }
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

describe("LockedSigner", () => {
  let chain: FakeChain;
  let logsDir: string;
  const savedRunLogsDir = process.env.RUN_LOGS_DIR;
  const signerInProcess = () => new LockedSigner(new ethers.Wallet(KEY, new FakeProvider(chain)));

  beforeEach(() => {
    chain = new FakeChain();
    logsDir = fs.mkdtempSync(path.join(os.tmpdir(), "locked-signer-"));
    process.env.RUN_LOGS_DIR = logsDir;
  });
  afterEach(() => {
    process.env.RUN_LOGS_DIR = savedRunLogsDir;
    fs.rmSync(logsDir, { recursive: true, force: true });
  });

  it("the fake chain refuses two processes that pick the same nonce (control: NonceManager)", async () => {
    const managers = [0, 1].map(() => new ethers.NonceManager(new ethers.Wallet(KEY, new FakeProvider(chain))));

    const results = await Promise.allSettled(managers.map((m) => m.sendTransaction(PAYMENT)));

    expect(results.filter((r) => r.status === "rejected")).toHaveLength(1);
  });

  it("gives two processes sending from one key at once consecutive nonces", async () => {
    const processes = [signerInProcess(), signerInProcess()];

    const sent = await Promise.all(processes.flatMap((p) => [0, 1, 2].map(() => p.sendTransaction(PAYMENT))));

    expect(sent.map((tx) => tx.nonce).sort()).toEqual([0, 1, 2, 3, 4, 5]);
  });

  it("holds the lock until the transaction is mined", async () => {
    const processes = [signerInProcess(), signerInProcess()];

    await Promise.all(processes.map((p) => p.sendTransaction(PAYMENT)));

    expect(chain.log).toEqual(["send 0", "mined 0", "send 1", "mined 1"]);
  });

  it("re-reads the nonce when the node refuses the first read as stale", async () => {
    process.env.CLPR_NONCE_RETRY_DELAY_MS = "1";
    const signer = signerInProcess();
    let reads = 0;
    const provider = signer.provider as FakeProvider;
    const count = provider.getTransactionCount.bind(provider);
    provider.getTransactionCount = async (...args: Parameters<typeof count>) => {
      const n = await count(...args);
      // the first pair of reads lags the chain by one: the refused send then sees the true nonce
      return reads++ < 2 ? Math.max(0, n - 1) : n;
    };
    await signer.sendTransaction(PAYMENT);
    const tx = await signer.sendTransaction(PAYMENT);

    expect(tx.nonce).toBe(1);
  });

  it("the fake node's null head block fails ethers' fee data (control)", async () => {
    chain.nullHeads = 1;

    await expect(new FakeProvider(chain).getFeeData()).rejects.toMatchObject({
      code: "BAD_DATA",
      shortMessage: "invalid value for value.hash (Cannot read properties of null (reading 'hash'))",
    });
  });

  it("retries a send whose fee data hit a null head block, and broadcasts it once", async () => {
    chain.nullHeads = 1;

    const tx = await signerInProcess().sendTransaction(UNPRICED);

    expect(tx.nonce).toBe(0);
    expect(chain.nullHeads).toBe(0);
    expect(chain.log).toEqual(["send 0", "mined 0"]);
  });

  it("leaves a revert to whoever waits on the response", async () => {
    const tx = await signerInProcess().sendTransaction({ ...PAYMENT, to: REVERTING });

    await expect(tx.wait()).rejects.toMatchObject({ code: "CALL_EXCEPTION" });
  });

  it("releases the lock when a send fails", async () => {
    const signer = signerInProcess();
    const { gasLimit: _estimated, ...refused } = { ...PAYMENT, to: REFUSED };

    await expect(signer.sendTransaction(refused)).rejects.toMatchObject({ code: "CALL_EXCEPTION", shortMessage: expect.stringMatching(/missing revert data/) });
    await expect(signer.sendTransaction(PAYMENT)).resolves.toMatchObject({ nonce: 0 });
    expect(fs.existsSync(senderLockDir(signer.address, CHAIN_ID))).toBe(false);
  });

  it("refuses an explicit nonce: nonces are assigned under the lock", async () => {
    await expect(signerInProcess().sendTransaction({ ...PAYMENT, nonce: 7 })).rejects.toThrow(/explicit nonce/);
    expect(chain.log).toEqual([]);
  });

  it("locks per key and chain, under the stage 6 test logs", () => {
    const address = new ethers.Wallet(KEY).address;
    expect(senderLockDir(address, CHAIN_ID)).toBe(path.join(logsDir, "tests", `sender-${CHAIN_ID}-${address.toLowerCase()}.lock`));
  });
});
