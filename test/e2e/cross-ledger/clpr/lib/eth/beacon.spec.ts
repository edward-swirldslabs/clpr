import { describe, expect, it } from "vitest";
import { type BeaconPreset, periodOfEpoch, periodOfSlot, syncCommitteeDepth } from "#clpr/eth/beacon.js";

/** 8 slots per epoch, 8 epochs per period: 64 slots per period. */
const MINIMAL: BeaconPreset = { slotsPerEpoch: 8n, epochsPerSyncCommitteePeriod: 8n, syncCommitteeSize: 32 };
/** 32 slots per epoch, 256 epochs per period: 8192 slots per period. */
const MAINNET: BeaconPreset = { slotsPerEpoch: 32n, epochsPerSyncCommitteePeriod: 256n, syncCommitteeSize: 512 };

describe("periodOfEpoch", () => {
  it.each([
    [0n, 0n],
    [7n, 0n],
    [8n, 1n],
    [16n, 2n],
  ])("given minimal's epoch %s, then it is in period %s", (epoch, period) => {
    expect(periodOfEpoch(epoch, MINIMAL)).toBe(period);
  });

  it("given mainnet's last epoch of period 0 and the next, then they are in periods 0 and 1", () => {
    expect([periodOfEpoch(255n, MAINNET), periodOfEpoch(256n, MAINNET)]).toEqual([0n, 1n]);
  });
});

describe("periodOfSlot", () => {
  it.each([
    [0n, 0n],
    [63n, 0n],
    [64n, 1n],
    [136n, 2n],
  ])("given minimal's slot %s, then it is in period %s", (slot, period) => {
    expect(periodOfSlot(slot, MINIMAL)).toBe(period);
  });

  it("given mainnet's last slot of period 0 and the next, then they are in periods 0 and 1", () => {
    expect([periodOfSlot(8191n, MAINNET), periodOfSlot(8192n, MAINNET)]).toEqual([0n, 1n]);
  });
});

describe("syncCommitteeDepth", () => {
  it("given minimal's and mainnet's committee sizes, then the depths are 5 and 9", () => {
    expect([syncCommitteeDepth(MINIMAL), syncCommitteeDepth(MAINNET)]).toEqual([5, 9]);
  });

  it("given a committee size that is not a power of two, then it throws naming it", () => {
    expect(() => syncCommitteeDepth({ ...MINIMAL, syncCommitteeSize: 24 })).toThrow(
      "SYNC_COMMITTEE_SIZE 24 is not a power of two",
    );
  });
});
