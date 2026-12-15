import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BeaconApi } from "#clpr/eth/beacon-api.js";
import { waitForAnchorPeriod } from "#clpr/eth/config-proof.js";
import type { BeaconPreset } from "#clpr/eth/beacon.js";

const MINIMAL: BeaconPreset = { slotsPerEpoch: 8n, epochsPerSyncCommitteePeriod: 8n, syncCommitteeSize: 32 };

/**
 * A beacon API whose finalized epoch reads come from `reads` in turn: an epoch, or an error to throw. Its
 * preset reads fail `presetFailures` times, then return the minimal preset.
 */
function beaconReading(reads: (bigint | Error)[], presetFailures = 0): BeaconApi {
  let i = 0;
  let failures = presetFailures;
  return {
    preset: async () => {
      if (failures-- > 0) throw new Error("beacon API GET /eth/v1/config/spec: fetch failed");
      return MINIMAL;
    },
    finalityCheckpoints: async () => {
      const read = reads[Math.min(i++, reads.length - 1)];
      if (read instanceof Error) throw read;
      return { finalized: { epoch: read } };
    },
  } as unknown as BeaconApi;
}

describe("waitForAnchorPeriod", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(console, "log").mockImplementation(() => {});
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("keeps waiting through a failed read, and returns once finality reaches period 2", async () => {
    const beacon = beaconReading([8n, new Error("beacon API GET /eth/v1/beacon/states/head/finality_checkpoints: fetch failed"), 16n]);
    const done = waitForAnchorPeriod(beacon, "eth1");
    await vi.advanceTimersByTimeAsync(30_000);
    await expect(done).resolves.toBeUndefined();
  });

  it("keeps waiting through a failed preset read", async () => {
    const done = waitForAnchorPeriod(beaconReading([16n], 1), "eth1");
    await vi.advanceTimersByTimeAsync(10_000);
    await expect(done).resolves.toBeUndefined();
  });

  it("gives up after its deadline, naming the last read's failure", async () => {
    const beacon = beaconReading([new Error("fetch failed")]);
    const done = waitForAnchorPeriod(beacon, "eth1");
    const failed = expect(done).rejects.toThrow(/eth1: after 15 min, the beacon API failed \(fetch failed\)/);
    await vi.advanceTimersByTimeAsync(16 * 60_000);
    await failed;
  });
});
