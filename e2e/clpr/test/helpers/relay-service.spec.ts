import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { channelIdsOfLedger, relaysOfLedger, servesEveryChannel } from "./relay-service.js";

const SERVICE = "0xAbC0000000000000000000000000000000000001";
const yaml = (body: string): string => `clprServices:\n  - serviceAddress: "${SERVICE.toLowerCase()}"\n${body}`;

describe("servesEveryChannel", () => {
  it("is true for a relay that discovers channels, whatever it lists", () => {
    expect(servesEveryChannel(yaml("    discoverChannels: true\n    predefinedChannels:\n      - \"0x01\"\n"), SERVICE, ["0x01", "0x02"])).toBe(true);
  });

  it("is true for a relay that lists every channel without discovery", () => {
    expect(servesEveryChannel(yaml("    predefinedChannels:\n      - \"0xAA\"\n      - \"0xbb\"\n"), SERVICE, ["0xaa", "0xBB"])).toBe(true);
  });

  it("is false when a channel is neither discovered nor listed", () => {
    expect(servesEveryChannel(yaml("    discoverChannels: false\n    predefinedChannels:\n      - \"0xaa\"\n"), SERVICE, ["0xaa", "0xbb"])).toBe(false);
  });

  it("is false for a relay that doesn't serve the service", () => {
    expect(servesEveryChannel(yaml("    discoverChannels: true\n"), "0x0000000000000000000000000000000000000002", [])).toBe(false);
  });
});

describe("the relays and channels RA10 reads", () => {
  // Only what a case records counts as wired, not a channel id the shell happens to hold.
  beforeEach(() => {
    for (const key of Object.keys(process.env)) if (/(^|_)(CONNECTION|CHANNEL)_ID$/.test(key)) vi.stubEnv(key, "");
  });
  afterEach(() => vi.unstubAllEnvs());

  it("are the wired pair's, on a run that wired only besu1↔eth1", () => {
    vi.stubEnv("BESU1_ETH1_CONNECTION_ID", "0x03");
    expect(relaysOfLedger("besu1").map((r) => r.release)).toEqual(["clpr-relay-besu1-eth1"]);
    expect(relaysOfLedger("eth1").map((r) => r.release)).toEqual(["clpr-relay-eth1-besu1"]);
    expect(channelIdsOfLedger("eth1")).toEqual(["0x03"]);
  });

  it("are every wired pair's on the default presets, one per relay", () => {
    vi.stubEnv("CONNECTION_ID", "0x01");
    vi.stubEnv("BESU_BESU2_CONNECTION_ID", "0x02");
    expect(relaysOfLedger("besu1").map((r) => r.release)).toEqual(["clpr-relay", "clpr-relay-besu"]);
    expect(channelIdsOfLedger("besu1")).toEqual(["0x01", "0x02"]);
  });

  it("leave out a channel setup never opened, and its relay", () => {
    // The nightly's full shard: besu2's pairs, without besu1↔besu2's single-relay channel.
    vi.stubEnv("BESU_BESU2_CONNECTION_ID", "0x02");
    vi.stubEnv("BESU2_HIERO1_CONNECTION_ID", "0x04");
    expect(relaysOfLedger("besu2").map((r) => r.release)).toEqual(["clpr-relay-besu2", "clpr-relay-besu2-hiero1"]);
    expect(channelIdsOfLedger("besu2")).toEqual(["0x02", "0x04"]);
  });
});
