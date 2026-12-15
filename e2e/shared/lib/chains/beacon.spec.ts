import { describe, expect, it } from "vitest";
import { getNetworkDef } from "#catalog/networks.js";
import { BeaconClient } from "./beacon.js";

describe("BeaconClient", () => {
  it("given the network's beacon URL env var is set, then it reaches the API there", () => {
    const client = new BeaconClient(getNetworkDef("eth1"), { ETH1_BEACON_URL: "http://10.0.0.7:5052" });
    expect([client.network, client.url]).toEqual(["eth1", "http://10.0.0.7:5052"]);
  });

  it("given no beacon URL env var, then it reaches the API at the catalog's local default", () => {
    expect(new BeaconClient(getNetworkDef("eth1"), {}).url).toBe("http://localhost:5052");
  });

  it("given a network without a Beacon Node API, then it refuses to build", () => {
    expect(() => new BeaconClient(getNetworkDef("besu1"), {})).toThrow("besu1 exposes no Beacon Node API");
  });
});
