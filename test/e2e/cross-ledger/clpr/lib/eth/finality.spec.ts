import { ethers } from "ethers";
import { describe, expect, it } from "vitest";
import type { FinalityUpdate } from "#clpr/eth/beacon-api.js";
import { finalizedExecutionHeader } from "#clpr/eth/finality.js";
import { type BeaconBlockHeader, EXECUTION_BLOCK_HASH_GINDEX, FINALIZED_ROOT_GINDEX } from "#clpr/eth/beacon.js";
import { beaconBlockHeaderRoot, foldBranch } from "#clpr/eth/ssz.js";

const FINALITY_DEPTH = 9;
const EXECUTION_DEPTH = 11;

const RAW_HEADER = ethers.encodeRlp(["0x01", "0x02", "0x03"]);

const filled = (length: number, byte: number): Buffer => Buffer.alloc(length, byte);
const branch = (depth: number, firstByte: number): Buffer[] => Array.from({ length: depth }, (_, i) => filled(32, firstByte + i));

/**
 * A finality update whose branches fold: the execution block hash (keccak256 of RAW_HEADER) to the finalized
 * header's body root, and the finalized header's root to the attested header's state root.
 */
function consistentUpdate(): FinalityUpdate {
  const executionBlockHash = Buffer.from(ethers.getBytes(ethers.keccak256(RAW_HEADER)));
  const executionBranch = branch(EXECUTION_DEPTH, 0x50);
  const finalizedHeader: BeaconBlockHeader = {
    slot: 136n,
    proposerIndex: 3n,
    parentRoot: filled(32, 0x20),
    stateRoot: filled(32, 0x21),
    bodyRoot: foldBranch(executionBlockHash, executionBranch, EXECUTION_BLOCK_HASH_GINDEX),
  };
  const finalityBranch = branch(FINALITY_DEPTH, 0x70);
  return {
    attestedHeader: {
      slot: 150n,
      proposerIndex: 5n,
      parentRoot: filled(32, 0x10),
      stateRoot: foldBranch(beaconBlockHeaderRoot(finalizedHeader), finalityBranch, FINALIZED_ROOT_GINDEX),
      bodyRoot: filled(32, 0x12),
    },
    finalizedHeader,
    finalityBranch,
    executionBlockHash,
    executionBranch,
    participationBits: filled(4, 0xff),
    signature: filled(96, 0x40),
    signatureSlot: 151n,
  };
}

/** An execution node whose `debug_getRawHeader` returns `rawHeader`, recording its requests. */
function mockedJsonProvider(rawHeader: string) {
  const requests: [string, unknown[]][] = [];
  const provider = {
    send: async (method: string, params: unknown[]) => {
      requests.push([method, params]);
      return rawHeader;
    },
  } as unknown as ethers.JsonRpcProvider;
  return { provider, requests };
}

describe("finalizedExecutionHeader", () => {
  it("given a consistent update, then it returns the raw header of the execution block it finalizes", async () => {
    const update = consistentUpdate();
    const { provider, requests } = mockedJsonProvider(RAW_HEADER);

    await expect(finalizedExecutionHeader(provider, update)).resolves.toBe(RAW_HEADER);
    expect(requests).toEqual([["debug_getRawHeader", [ethers.keccak256(RAW_HEADER)]]]);
  });

  it("given a finality branch that does not fold to the attested state root, then it throws without reading the header", async () => {
    const update = consistentUpdate();
    const { provider, requests } = mockedJsonProvider(RAW_HEADER);

    const tampered = { ...update, attestedHeader: { ...update.attestedHeader, stateRoot: filled(32, 0xee) } };

    await expect(finalizedExecutionHeader(provider, tampered)).rejects.toThrow(
      "finality update: the finality branch does not fold to attested slot 150's state root",
    );
    expect(requests).toEqual([]);
  });

  it("given an execution block hash that does not fold to the finalized body root, then it throws without reading the header", async () => {
    const update = consistentUpdate();
    const { provider, requests } = mockedJsonProvider(RAW_HEADER);

    const tampered = { ...update, executionBlockHash: filled(32, 0xee) };

    await expect(finalizedExecutionHeader(provider, tampered)).rejects.toThrow(
      "finality update: the execution block hash branch does not fold to finalized slot 136's body root",
    );
    expect(requests).toEqual([]);
  });

  it("given a node that returns another block's header, then it throws naming both hashes", async () => {
    const other = ethers.encodeRlp(["0x09"]);
    const { provider } = mockedJsonProvider(other);

    await expect(finalizedExecutionHeader(provider, consistentUpdate())).rejects.toThrow(
      `debug_getRawHeader(${ethers.keccak256(RAW_HEADER)}) returned a header that hashes to ${ethers.keccak256(other)}`,
    );
  });
});
