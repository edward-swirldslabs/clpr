/**
 * The channels between two CLPR endpoints, by name: a pair's `main`, which every direct pair has, or a
 * dedicated channel a curated instance wires next to it (catalog/topologies.ts; a case that runs on one
 * requires `channel:<name>`). Their ids and connectors come from the state setup recorded, under the
 * keys the wiring tables (clpr/lib/wiring/pairs.ts) name.
 */

import { requireEnv } from "#shared/chains.js";
import { definedPair } from "#clpr/wiring/pairs.js";
import { CLPR_WIRING } from "#clpr/wiring/run.js";

/** The channel every direct pair has. */
export const MAIN_CHANNEL = "main";

/** The state keys of a channel. */
export interface ChannelKeys {
  channelIdKey: string;
  connectorIdKey: string;
}

/** A channel between two endpoints: its name, its id, and the connector its senders name. */
export interface Channel {
  name: string;
  id: string;
  connectorId: string;
}

/** The keys of the channel `name` between `a` and `b`, in either order. */
export function channelKeys(a: string, b: string, name: string = MAIN_CHANNEL): ChannelKeys {
  if (CLPR_WIRING.pair(a, b, [a, b]) === "scripts") {
    throw new Error(`[clpr] ${a}↔${b} is wired by its own setup scripts, whose keys clpr/lib/wiring/pairs.ts doesn't define`);
  }
  const channel = definedPair(a, b).channels.find((c) => c.name === name);
  if (!channel) throw new Error(`[clpr] ${a}↔${b} defines no "${name}" channel (clpr/lib/wiring/pairs.ts)`);
  return { channelIdKey: channel.idKey, connectorIdKey: channel.connectorIdKey };
}

/** The channel `name` between `a` and `b`, from the state setup recorded; its id in the lowercase hex events decode to. */
export function channelOf(a: string, b: string, name: string = MAIN_CHANNEL): Channel {
  const keys = channelKeys(a, b, name);
  return { name, id: requireEnv(keys.channelIdKey).toLowerCase(), connectorId: requireEnv(keys.connectorIdKey) };
}
