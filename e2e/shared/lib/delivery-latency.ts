/**
 * How long a message sent on a network can take to reach its peer, as the network catalog declares it
 * (`deliveryLatencyMs`, catalog/networks.ts). The tests of both products size their waits from it.
 */

import { NETWORKS } from "#catalog/networks.js";

/** `id`'s declared delivery latency: undefined when it declares none, or when the catalog doesn't know the id (a placeholder binding). */
export function deliveryLatencyOf(id: string): number | undefined {
  return NETWORKS[id]?.deliveryLatencyMs;
}

/** The longest delivery latency any of `networks` declares, or 0 when none declares one. */
export function slowestDeliveryLatencyMs(networks: readonly string[]): number {
  return Math.max(0, ...networks.map((id) => deliveryLatencyOf(id) ?? 0));
}
