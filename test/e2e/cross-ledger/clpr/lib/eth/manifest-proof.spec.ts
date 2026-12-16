import { ethers } from "ethers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BeaconApi, FinalityUpdate } from "#clpr/eth/beacon-api.js";
import type { BeaconBlockHeader, BeaconPreset } from "#clpr/eth/beacon.js";
import type { EthClprServiceAccess } from "#clpr/eth/clpr-service-access.js";
import { finalizedExecutionHeader } from "#clpr/eth/finality.js";
import {
  buildEthManifestProof,
  encodeEthManifestProof,
  finalizedManifest,
  type EthManifestProofInput,
} from "#clpr/eth/manifest-proof.js";
import { EVM_ENDPOINT_MANIFEST_COMMITMENT_SLOT } from "#clpr/evm/endpoint-manifest.js";

// The finality update's branches and header hash are finality.spec.ts's: here the header is served as is.
vi.mock("#clpr/eth/finality.js", () => ({ finalizedExecutionHeader: vi.fn() }));

/** 8 slots per epoch, 8 epochs per period: 64 slots per period. */
const MINIMAL: BeaconPreset = { slotsPerEpoch: 8n, epochsPerSyncCommitteePeriod: 8n, syncCommitteeSize: 32 };
/** An execution header whose item 8, the block number, is 42. */
const RAW_HEADER = ethers.encodeRlp(["0x01", "0x02", "0x03", "0x04", "0x05", "0x06", "0x07", "0x08", "0x2a"]);
const COMMITMENT_A = ethers.keccak256("0x0a");
const COMMITMENT_B = ethers.keccak256("0x0b");

const filled = (length: number, byte: number): Buffer => Buffer.alloc(length, byte);
const hexOf = (buffers: Buffer[]): string[] => buffers.map((b) => ethers.hexlify(b));

function header(slot: bigint, firstByte: number): BeaconBlockHeader {
  return {
    slot,
    proposerIndex: 7n,
    parentRoot: filled(32, firstByte),
    stateRoot: filled(32, firstByte + 1),
    bodyRoot: filled(32, firstByte + 2),
  };
}

const INPUT: EthManifestProofInput = {
  attestedHeader: header(150n, 0x10),
  signatureSlot: 151n,
  participationBits: filled(4, 0xfe),
  signature: filled(256, 0x20),
  nonSignerProofs: [filled(128 + 5 * 32, 0x30)],
  finalizedHeader: header(136n, 0x40),
  executionBranch: Array.from({ length: 11 }, (_, i) => filled(32, 0x50 + i)),
  executionHeader: ethers.encodeRlp(["0x01", "0x02"]),
  finalityBranch: Array.from({ length: 9 }, (_, i) => filled(32, 0x70 + i)),
  accountProof: ["0xaa01", "0xaa02"],
  manifestStorageProof: ["0xbb01"],
  manifestPreimage: "0x0801",
};

describe("encodeEthManifestProof", () => {
  const items = ethers.decodeRlp(encodeEthManifestProof(INPUT)) as ethers.RlpStructuredData[];

  it("given a proof, then it has the nine items of a delivery prefix and the manifest pair", () => {
    expect(items).toHaveLength(9);
  });

  it("given a proof, then the attested header, signature slot and sync aggregate lead it", () => {
    expect(items[0]).toEqual(["0x96", "0x07", ethers.hexlify(filled(32, 0x10)), ethers.hexlify(filled(32, 0x11)), ethers.hexlify(filled(32, 0x12))]);
    expect(items[1]).toBe("0x97");
    expect(items[2]).toEqual([ethers.hexlify(INPUT.participationBits), ethers.hexlify(INPUT.signature)]);
    expect(items[3]).toEqual(hexOf(INPUT.nonSignerProofs));
  });

  it("given a proof, then the finalized execution is [finalizedHeader, executionBranch, executionHeader], then the finality branch", () => {
    expect(items[4]).toEqual([
      ["0x88", "0x07", ethers.hexlify(filled(32, 0x40)), ethers.hexlify(filled(32, 0x41)), ethers.hexlify(filled(32, 0x42))],
      hexOf(INPUT.executionBranch),
      INPUT.executionHeader,
    ]);
    expect(items[5]).toEqual(hexOf(INPUT.finalityBranch));
  });

  it("given a proof, then the account proof, the slot-14 entry and the preimage close it", () => {
    expect(items[6]).toEqual(INPUT.accountProof);
    expect(items[7]).toEqual([[EVM_ENDPOINT_MANIFEST_COMMITMENT_SLOT, INPUT.manifestStorageProof]]);
    expect(items[8]).toBe(INPUT.manifestPreimage);
  });
});

/** A finality update signed at `signatureSlot`; its other fields only travel through the code under test. */
function finalityUpdate(signatureSlot: bigint): FinalityUpdate {
  return {
    attestedHeader: header(signatureSlot - 1n, 0x10),
    finalizedHeader: header(136n, 0x40),
    finalityBranch: [],
    executionBlockHash: filled(32, 0x60),
    executionBranch: [],
    participationBits: filled(4, 0xff),
    signature: filled(96, 0x20),
    signatureSlot,
  };
}

/** Slot 14 at the finalized block and at the head on one poll, or the error that poll's read fails with. */
type StorageRead = { finalized: string; head: string } | Error;

/**
 * Access to a peer whose beacon API serves `update`, and whose execution node answers slot 14 from `reads`, one
 * entry per poll (the last repeating), recording the block tags it was read at.
 */
function peerReading(reads: StorageRead[], update = finalityUpdate(151n)) {
  let poll = 0;
  const storageTags: string[] = [];
  const provider = {
    getStorage: async (_service: string, _slot: string, tag: string) => {
      storageTags.push(tag);
      const read = reads[Math.min(poll, reads.length - 1)];
      if (tag === "latest") poll++;
      if (read instanceof Error) throw read;
      return tag === "latest" ? read.head : read.finalized;
    },
  } as unknown as ethers.JsonRpcProvider;
  const beacon = { finalityUpdate: async () => update, preset: async () => MINIMAL } as unknown as BeaconApi;
  const access: EthClprServiceAccess = { beacon, provider, service: "0x" + "cc".repeat(20), label: "eth1" };
  return { access, storageTags };
}

describe("finalizedManifest", () => {
  let log: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.useFakeTimers();
    log = vi.spyOn(console, "log").mockImplementation(() => {});
    vi.mocked(finalizedExecutionHeader).mockResolvedValue(RAW_HEADER);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("given the finalized block holds the head's commitment, then it returns that block, numbered by header item 8", async () => {
    const update = finalityUpdate(151n);
    const { access, storageTags } = peerReading([{ finalized: COMMITMENT_A, head: COMMITMENT_A }], update);

    await expect(finalizedManifest(access)).resolves.toEqual({
      update,
      executionHeader: RAW_HEADER,
      blockTag: "0x2a",
      commitment: COMMITMENT_A,
    });
    expect(storageTags).toEqual(["0x2a", "latest"]);
  });

  it("given a zero commitment, then it waits until the finalized block holds one", async () => {
    const { access } = peerReading([
      { finalized: ethers.ZeroHash, head: ethers.ZeroHash },
      { finalized: COMMITMENT_A, head: COMMITMENT_A },
    ]);

    const done = finalizedManifest(access);
    await vi.advanceTimersByTimeAsync(1_000);

    await expect(done).resolves.toMatchObject({ commitment: COMMITMENT_A });
  });

  it("given the finalized commitment differs from the head's, then it waits until finality catches up", async () => {
    const { access } = peerReading([
      { finalized: COMMITMENT_A, head: COMMITMENT_B },
      { finalized: COMMITMENT_B, head: COMMITMENT_B },
    ]);

    const done = finalizedManifest(access);
    await vi.advanceTimersByTimeAsync(1_000);

    await expect(done).resolves.toMatchObject({ commitment: COMMITMENT_B });
  });

  it("given a failed read, then it counts as not yet and logs why", async () => {
    const { access } = peerReading([new Error("fetch failed"), { finalized: COMMITMENT_A, head: COMMITMENT_A }]);

    const done = finalizedManifest(access);
    await vi.advanceTimersByTimeAsync(1_000);

    await expect(done).resolves.toMatchObject({ commitment: COMMITMENT_A });
    expect(log).toHaveBeenCalledWith("eth1 the finalized manifest could not be read (fetch failed); waiting for finality");
  });

  it("given the same status on every poll, then it logs it once", async () => {
    const behind = { finalized: COMMITMENT_A, head: COMMITMENT_B };
    const { access } = peerReading([behind, behind, behind, { finalized: COMMITMENT_B, head: COMMITMENT_B }]);

    const done = finalizedManifest(access);
    await vi.advanceTimersByTimeAsync(3_000);

    await expect(done).resolves.toMatchObject({ commitment: COMMITMENT_B });
    expect(log).toHaveBeenCalledTimes(1);
  });

  it("given finality never catches up, then it gives up after 4 min naming the last status", async () => {
    const { access } = peerReading([{ finalized: COMMITMENT_A, head: COMMITMENT_B }]);

    const failed = expect(finalizedManifest(access)).rejects.toThrow(
      `eth1: after 4 min, finalized execution block 42 holds manifest commitment ${COMMITMENT_A}, the head ${COMMITMENT_B}`,
    );
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    await failed;
  });
});

describe("buildEthManifestProof", () => {
  beforeEach(() => {
    vi.mocked(finalizedExecutionHeader).mockResolvedValue(RAW_HEADER);
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("given an update signed two periods after the config's anchor, then it throws naming the config's window", async () => {
    const { access } = peerReading([{ finalized: COMMITMENT_A, head: COMMITMENT_A }], finalityUpdate(256n));

    await expect(buildEthManifestProof(access, 2n)).rejects.toThrow(
      "eth1: the manifest proof is signed at slot 256, in period 4, outside the config's committee window (periods 2 and 3)",
    );
  });
});
