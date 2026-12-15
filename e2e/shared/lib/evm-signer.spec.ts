import type { ethers } from "ethers";
import { afterEach, describe, expect, it, vi } from "vitest";

import { isBlockLagError, isNonceError, isPendingHeadBlockError, retryOnNonceError, waitMined } from "./evm-signer.js";

describe("isNonceError", () => {
  it("recognizes an account-sequence desynchronization", () => {
    expect(
      isNonceError({
        code: "UNKNOWN_ERROR",
        error: { code: -32000, message: ": incorrect account sequence" },
      }),
    ).toBe(true);
  });

  it("does not classify unrelated transaction failures as nonce errors", () => {
    expect(isNonceError({ error: { code: -32000, message: "execution reverted" } })).toBe(false);
  });
});

describe("isPendingHeadBlockError", () => {
  it("recognizes ethers' BAD_DATA null-hash block formatting error", () => {
    expect(
      isPendingHeadBlockError({
        code: "BAD_DATA",
        shortMessage: "invalid value for value.hash (Cannot read properties of null (reading 'hash'))",
      }),
    ).toBe(true);
  });

  it("does not classify unrelated BAD_DATA errors as a pending head block", () => {
    expect(isPendingHeadBlockError({ code: "BAD_DATA", shortMessage: "invalid value for value.topics" })).toBe(
      false,
    );
  });

  it("does not classify nonce errors as a pending head block", () => {
    expect(isPendingHeadBlockError({ code: "NONCE_EXPIRED", shortMessage: "nonce has already been used" })).toBe(
      false,
    );
  });
});

// Verbatim from a CI run, as ethers 6 wraps it.
const BLOCK_LAG = {
  code: "UNKNOWN_ERROR",
  message: "could not coalesce error",
  error: { code: -32000, message: "requested height 3239 is not yet available; safe latest is 3238" },
};

// Verbatim from a triggered run's report, as ethers 6 wraps it.
const GETLOGS_BLOCK_LAG = {
  code: "UNKNOWN_ERROR",
  message: "could not coalesce error",
  error: { code: -32602, message: "Invalid params" },
  payload: {
    id: 22,
    jsonrpc: "2.0",
    method: "eth_getLogs",
    params: [
      {
        address: "0x5744dbacca7de85476170f0b609ff9f8c60674c2",
        fromBlock: "0x2fd",
        toBlock: "0x2fc",
        topics: ["0xe36d2a3c1eb850876e5b86555d987e2c077af2a38937b064f3906abf5a62777e"],
      },
    ],
  },
};

describe("isBlockLagError", () => {
  it("recognizes a read ahead of the node's safe latest block", () => {
    expect(isBlockLagError(BLOCK_LAG)).toBe(true);
  });

  it("recognizes eth_getLogs refused for a range starting one block past its end", () => {
    expect(isBlockLagError(GETLOGS_BLOCK_LAG)).toBe(true);
  });

  it("does not classify other invalid eth_getLogs params as block lag", () => {
    const withRange = (fromBlock: string, toBlock: string) => ({
      ...GETLOGS_BLOCK_LAG,
      payload: { ...GETLOGS_BLOCK_LAG.payload, params: [{ ...GETLOGS_BLOCK_LAG.payload.params[0], fromBlock, toBlock }] },
    });
    expect(isBlockLagError(withRange("0x2fc", "0x2fd"))).toBe(false);
    expect(isBlockLagError(withRange("0x300", "0x2fc"))).toBe(false);
    expect(isBlockLagError(withRange("0x2fd", "latest"))).toBe(false);
    expect(isBlockLagError({ ...GETLOGS_BLOCK_LAG, payload: { ...GETLOGS_BLOCK_LAG.payload, method: "eth_call" } })).toBe(false);
  });

  it("does not classify unrelated RPC errors as block lag", () => {
    expect(isBlockLagError({ error: { code: -32000, message: "execution reverted" } })).toBe(false);
  });
});

describe("waitMined", () => {
  afterEach(() => vi.useRealTimers());

  const RECEIPT = { blockNumber: 3239, status: 1 } as ethers.TransactionReceipt;
  const txWith = (provider: Partial<ethers.Provider>) =>
    ({ hash: "0xabc", provider }) as unknown as ethers.TransactionResponse;

  it("re-checks the chain when the node is a block behind, instead of failing", async () => {
    vi.useFakeTimers();
    const getTransactionReceipt = vi.fn().mockRejectedValueOnce(BLOCK_LAG).mockResolvedValueOnce(RECEIPT);
    const mined = waitMined(txWith({ waitForTransaction: vi.fn().mockRejectedValue(BLOCK_LAG), getTransactionReceipt }));
    await vi.runAllTimersAsync();
    await expect(mined).resolves.toBe(RECEIPT);
    expect(getTransactionReceipt).toHaveBeenCalledTimes(2);
  });

  it("rethrows any other RPC error at once", async () => {
    const other = { error: { code: -32000, message: "execution reverted" } };
    const getTransactionReceipt = vi.fn();
    await expect(
      waitMined(txWith({ waitForTransaction: vi.fn().mockRejectedValue(other), getTransactionReceipt })),
    ).rejects.toBe(other);
    expect(getTransactionReceipt).not.toHaveBeenCalled();
  });
});

describe("retryOnNonceError", () => {
  const nullHead = () =>
    Object.assign(new Error("invalid value for value.hash"), {
      code: "BAD_DATA",
      shortMessage: "invalid value for value.hash (Cannot read properties of null (reading 'hash'))",
    });
  const opts = { attempts: 3, delayMs: 1 };

  it("retries a send whose fee data hit a null head block, and returns the retried send", async () => {
    const run = vi.fn().mockRejectedValueOnce(nullHead()).mockResolvedValueOnce("sent");

    await expect(retryOnNonceError("test", run, opts)).resolves.toBe("sent");
    expect(run).toHaveBeenCalledTimes(2);
  });

  it("gives up after the attempt bound when the head block stays null", async () => {
    const run = vi.fn().mockImplementation(async () => {
      throw nullHead();
    });

    await expect(retryOnNonceError("test", run, opts)).rejects.toMatchObject({ code: "BAD_DATA" });
    expect(run).toHaveBeenCalledTimes(3);
  });

  it("does not retry a revert", async () => {
    const revert = Object.assign(new Error("execution reverted"), { code: "CALL_EXCEPTION" });
    const run = vi.fn().mockRejectedValue(revert);

    await expect(retryOnNonceError("test", run, opts)).rejects.toBe(revert);
    expect(run).toHaveBeenCalledTimes(1);
  });
});
