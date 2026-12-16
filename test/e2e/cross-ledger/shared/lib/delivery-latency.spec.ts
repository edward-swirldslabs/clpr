import { describe, expect, it } from "vitest";
import { NETWORKS } from "#catalog/networks.js";
import { deliveryLatencyOf, slowestDeliveryLatencyMs } from "./delivery-latency.js";

describe("deliveryLatencyOf", () => {
  it("reads a network's declared latency, and nothing for one that declares none or an unknown id", () => {
    expect(NETWORKS.eth1.deliveryLatencyMs).toBeGreaterThan(0);
    expect(deliveryLatencyOf("eth1")).toBe(NETWORKS.eth1.deliveryLatencyMs);
    expect(NETWORKS.besu1.deliveryLatencyMs).toBeUndefined();
    expect(deliveryLatencyOf("besu1")).toBeUndefined();
    expect(deliveryLatencyOf("source")).toBeUndefined();
  });
});

describe("slowestDeliveryLatencyMs", () => {
  it("is 0 when no network declares a latency, or for no networks", () => {
    expect(slowestDeliveryLatencyMs(["besu1", "hiero1", "hiero2"])).toBe(0);
    expect(slowestDeliveryLatencyMs([])).toBe(0);
  });

  it("is the longest latency among the networks that declare one", () => {
    expect(slowestDeliveryLatencyMs(["hiero1", "eth1", "hiero2"])).toBe(NETWORKS.eth1.deliveryLatencyMs);
  });
});
