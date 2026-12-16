/**
 * The relay that submits a peer's bundles to one side of a channel, by the wiring tables
 * (clpr/lib/wiring/pairs.ts): the channel's own relay on that side, or else the side's. A case that
 * stops it (harness:relay-outage) reaches it through here, by the endpoints and the channel's name,
 * so no test names a release. Stopping it scales its deployment to zero (relay-process.ts).
 */

import { definedPair, relaysOf, wiredPairsOf } from "#clpr/wiring/pairs.js";
import { channelKeys } from "./channels.js";
import { readRelayConfig, readRelayReplicaState, scaleRelay, waitRelayReady, withRelayDown, type RelayReplicaState } from "./relay-process.js";

export type { RelayReplicaState } from "./relay-process.js";

export interface RelayControl {
  /** Its Helm release. */
  readonly release: string;
  /** Its config file as its chart renders it. */
  config(): string;
  /** Its deployment's replica counts, as the cluster reports them now. */
  replicas(): RelayReplicaState;
  /** Wait until every replica it is scaled to is ready. */
  waitReady(): Promise<void>;
  scale(replicas: number): Promise<void>;
  /** Run `fn` with the relay scaled to zero, and restore it afterwards, whatever `fn` does. */
  withDown<T>(fn: () => Promise<T>): Promise<T>;
}

/** The relay that submits `peer`'s bundles to `on` on the channel `channel` between them. */
export function relayInto(on: { network: string }, peer: { network: string }, channel: string): RelayControl {
  // Throws for a pair its own setup scripts wire, and for a channel the pair doesn't define.
  channelKeys(on.network, peer.network, channel);
  const pair = definedPair(on.network, peer.network);
  const relay = pair.channels.find((c) => c.name === channel)?.sides?.[on.network]?.relay ?? pair.sides[on.network]?.relay;
  if (!relay) {
    throw new Error(`[clpr] no relay submits ${peer.network}'s bundles to ${on.network} on the "${channel}" channel (clpr/lib/wiring/pairs.ts)`);
  }
  return controlOf(relay.release);
}

/**
 * Every relay that submits peers' bundles to `on`, whatever the channel: each relay of `on` on the pairs the run
 * wired (setup records their channel ids in `env`). A manifest is service-wide, so a peer's relay dials any of them
 * for any channel (relay-service.ts): with only relayInto's relay stopped, the others keep delivering.
 */
export function relaysInto(on: { network: string }, env: NodeJS.ProcessEnv = process.env): RelayControl[] {
  const releases = wiredPairsOf(on.network, env).flatMap((pair) => relaysOf(pair, on.network).map((r) => r.release));
  return [...new Set(releases)].map(controlOf);
}

/**
 * Every relay that carries the channel `channel` between `a` and `b`, in either direction: each side's, without
 * repeats. An EVM↔Hiero channel has one, on its EVM side, which carries both directions.
 */
export function relaysOfChannel(a: { network: string }, b: { network: string }, channel: string): RelayControl[] {
  channelKeys(a.network, b.network, channel);
  const pair = definedPair(a.network, b.network);
  const relayOf = (id: string) => pair.channels.find((c) => c.name === channel)?.sides?.[id]?.relay ?? pair.sides[id]?.relay;
  const releases = new Set([a.network, b.network].map((id) => relayOf(id)?.release).filter((r): r is string => !!r));
  return [...releases].map(controlOf);
}

/** Run `fn` with every relay in `relays` scaled to zero, and restore them afterward, whatever `fn` does. */
export function withRelaysDown<T>(relays: readonly RelayControl[], fn: () => Promise<T>): Promise<T> {
  return relays.reduceRight<() => Promise<T>>((inner, relay) => () => relay.withDown(inner), fn)();
}

function controlOf(release: string): RelayControl {
  return {
    release,
    config: () => readRelayConfig(release),
    replicas: () => readRelayReplicaState(release),
    waitReady: () => waitRelayReady(release),
    scale: (replicas) => scaleRelay(release, replicas),
    withDown: (fn) => withRelayDown(release, fn),
  };
}
