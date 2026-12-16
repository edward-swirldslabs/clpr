import { ethers } from "ethers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { registeredConnector, relayRegistration } from "./ledger-state.js";

// A relay's registered endpoint is its gRPC Service's ClusterIP: give each Service a fixed one, with no cluster.
vi.mock("#shared/k8s.js", () => ({ resolveServiceClusterIP: (service: string) => `10.0.0.${service.length}` }));

const KEY_A = "0x" + "11".repeat(32);
const KEY_B = "0x" + "22".repeat(32);

/** The signing address relayRegistration names for `ledger`, with only `env` recorded. */
function relayOf(ledger: string, env: Record<string, string>): string {
  for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
  return relayRegistration(ledger).address;
}

describe("the pair a ledger-only read-apis case reads", () => {
  // Only what a case records counts as wired, not a channel id the shell happens to hold.
  beforeEach(() => {
    for (const key of Object.keys(process.env)) if (/(^|_)(CONNECTION|CHANNEL)_ID$/.test(key)) vi.stubEnv(key, "");
  });
  afterEach(() => vi.unstubAllEnvs());

  it("is the ledger's pair with Hiero when the run wired one, whatever else it wired", () => {
    const env = {
      CONNECTION_ID: "0x01",
      BESU_BESU2_CONNECTION_ID: "0x02",
      RELAY_SIGNING_KEY_HEX: KEY_A,
      RELAY_BESU_SIGNING_KEY_HEX: KEY_B,
    };
    expect(relayOf("besu1", env)).toBe(ethers.computeAddress(KEY_A));
  });

  it("is a generated pair the run wired when the ledger has no pair with Hiero, read from either side", () => {
    const env = {
      BESU1_ETH1_CONNECTION_ID: "0x03",
      RELAY_BESU1_ETH1_SIGNING_KEY_HEX: KEY_A,
      RELAY_ETH1_BESU1_SIGNING_KEY_HEX: KEY_B,
    };
    expect(relayOf("besu1", env)).toBe(ethers.computeAddress(KEY_A));
    expect(relayOf("eth1", env)).toBe(ethers.computeAddress(KEY_B));
    // The endpoint is the same relay's: its gRPC Service, clpr-relay-eth1-besu1-clpr-evm-endpoint-grpc.
    expect(relayRegistration("eth1").endpoint.ipAddress).toBe(`10.0.0.${"clpr-relay-eth1-besu1-clpr-evm-endpoint-grpc".length}`);
  });

  it("prefers a pair with Hiero over a written-out pair that comes first", () => {
    const env = {
      BESU_BESU2_CONNECTION_ID: "0x02",
      BESU2_HIERO1_CONNECTION_ID: "0x05",
      RELAY_BESU2_SIGNING_KEY_HEX: KEY_A,
      RELAY_BESU2_HIERO1_SIGNING_KEY_HEX: KEY_B,
    };
    expect(relayOf("besu2", env)).toBe(ethers.computeAddress(KEY_B));
  });

  it("skips a written-out pair setup never wired, and takes a channel's own relay", () => {
    const env = { BESU_BESU2_CONNECTION_ID: "0x02", RELAY_SIGNING_KEY_HEX: KEY_A, RELAY_BESU_SIGNING_KEY_HEX: KEY_B };
    expect(relayOf("besu1", env)).toBe(ethers.computeAddress(KEY_B));
  });

  it("names the connector setup registered on the wired pair's main channel", () => {
    const connector = "0x" + "ab".repeat(20);
    for (const [key, value] of Object.entries({
      BESU1_ETH1_CONNECTION_ID: "0x" + "03".repeat(32),
      BESU1_ETH1_CONNECTOR_ID: "0x" + "04".repeat(32),
      CONNECTOR_ETH1_BESU1_ADDRESS: connector,
      DEPLOYER_PRIVATE_KEY: KEY_A,
    })) {
      vi.stubEnv(key, value);
    }
    const { channel, connector: read } = registeredConnector("eth1");
    expect(channel.id).toBe("0x" + "03".repeat(32));
    expect(read.connectorId).toBe("0x" + "04".repeat(32));
    expect(read.connectorContract).toBe(ethers.getAddress(connector));
    expect(read.admin).toBe(ethers.computeAddress(KEY_A));
  });

  it("is none when setup wired no pair of the ledger's", () => {
    expect(() => relayRegistration("besu1")).toThrow(/the run wired besu1 into no pair/);
  });
});
