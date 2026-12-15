import { describe, expect, it } from "vitest";
import { NETWORKS } from "#catalog/networks.js";
import { deliveryWaitMs, EVENT_WAIT_TIMEOUT_MS, rotationWaitMs } from "./app-harness.js";

describe("deliveryWaitMs", () => {
  it("is the usual wait for networks that declare no delivery latency", () => {
    expect(deliveryWaitMs("besu1")).toBe(EVENT_WAIT_TIMEOUT_MS);
    expect(deliveryWaitMs("besu1", "hiero1")).toBe(EVENT_WAIT_TIMEOUT_MS);
  });

  it("is a network's own latency, and a round trip's slower end's, so a round trip through eth1 waits for its finality", () => {
    const eth1 = NETWORKS.eth1.deliveryLatencyMs!;
    expect(eth1).toBeGreaterThan(EVENT_WAIT_TIMEOUT_MS);
    expect(deliveryWaitMs("eth1")).toBe(eth1);
    expect(deliveryWaitMs("besu1", "eth1")).toBe(eth1);
  });

  it("is the usual wait for an id the catalog doesn't know, as a placeholder binding's", () => {
    expect(deliveryWaitMs("<source>")).toBe(EVENT_WAIT_TIMEOUT_MS);
  });
});

describe("rotationWaitMs", () => {
  it("is a rotatable network's own rotation latency, and the usual wait elsewhere", () => {
    expect(rotationWaitMs("besu3")).toBe(NETWORKS.besu3.rotationLatencyMs);
    expect(rotationWaitMs("besu1")).toBe(EVENT_WAIT_TIMEOUT_MS);
    expect(rotationWaitMs("<source>")).toBe(EVENT_WAIT_TIMEOUT_MS);
  });
});
