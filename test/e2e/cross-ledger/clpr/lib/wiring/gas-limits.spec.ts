import { describe, expect, it } from "vitest";
import { withGasHeadroom } from "#shared/gas-headroom.js";
import { CREATE_CHANNEL_MIN_GAS, createChannelGasLimit } from "./gas-limits.js";

describe("createChannelGasLimit", () => {
  it("never goes below the floor, however small the estimate", () => {
    expect(createChannelGasLimit(1_000_000n)).toBe(CREATE_CHANNEL_MIN_GAS);
    expect(createChannelGasLimit(3_700_000n)).toBe(CREATE_CHANNEL_MIN_GAS);
  });

  it("sends an estimate above the floor with headroom, so a larger proof still fits", () => {
    const estimate = 9_760_360n;
    expect(createChannelGasLimit(estimate)).toBe(withGasHeadroom(estimate));
    expect(createChannelGasLimit(estimate)).toBeGreaterThan(estimate);
  });

  it("rejects a non-positive estimate", () => {
    expect(() => createChannelGasLimit(0n)).toThrow(/positive/);
  });
});
