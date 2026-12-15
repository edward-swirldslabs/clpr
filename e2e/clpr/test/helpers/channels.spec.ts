import { afterEach, describe, expect, it, vi } from "vitest";
import { CLPR_WIRING } from "#clpr/wiring/run.js";
import { channelKeys } from "./channels.js";

describe("channelKeys", () => {
  it("reads a written-out pair's main channel under the keys its tests use, in either order", () => {
    const besuHiero = { channelIdKey: "CONNECTION_ID", connectorIdKey: "CONNECTOR_ID" };
    expect(channelKeys("besu1", "hiero1")).toEqual(besuHiero);
    expect(channelKeys("hiero1", "besu1")).toEqual(besuHiero);
    expect(channelKeys("besu2", "besu1")).toEqual({
      channelIdKey: "BESU_BESU2_CONNECTION_ID",
      connectorIdKey: "BESU_BESU2_CONNECTOR_ID",
    });
  });

  it("reads a dedicated channel by its name", () => {
    expect(channelKeys("besu1", "besu2", "lifecycle")).toEqual({
      channelIdKey: "BESU_BESU2_LIFECYCLE_CONNECTION_ID",
      connectorIdKey: "BESU_BESU2_LIFECYCLE_CONNECTOR_ID",
    });
    expect(channelKeys("hiero1", "besu1", "close-from-hiero")).toEqual({
      channelIdKey: "BESU_HIERO_CLOSE_FROM_HIERO_CHANNEL_ID",
      connectorIdKey: "BESU_HIERO_CLOSE_FROM_HIERO_CONNECTOR_ID",
    });
    expect(() => channelKeys("besu1", "hiero1", "lifecycle")).toThrow(/defines no "lifecycle" channel/);
  });

  it("reads a generated pair's main channel under keys that name both networks", () => {
    expect(channelKeys("hiero1", "besu2")).toEqual({
      channelIdKey: "BESU2_HIERO1_CONNECTION_ID",
      connectorIdKey: "BESU2_HIERO1_CONNECTOR_ID",
    });
  });

  afterEach(() => vi.restoreAllMocks());

  it("refuses a pair its own setup scripts wire", () => {
    vi.spyOn(CLPR_WIRING, "pair").mockReturnValue("scripts");
    expect(() => channelKeys("besu3", "besu4")).toThrow(/besu3↔besu4 is wired by its own setup scripts/);
  });
});
