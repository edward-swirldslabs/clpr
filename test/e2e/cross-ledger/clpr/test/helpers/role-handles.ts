/**
 * The CLPR role handles: what a test bound with `bindCases` reaches each network through. An endpoint's
 * handle (role:clpr/endpoint) carries a facet per interface the network exposes, and the operations the
 * migrated test files call. Operations join a handle as the files that need them migrate.
 *
 * `loadRoleHandles(b)` builds a binding's handles, from the implementation of each role's kind that its
 * network fits (catalog/handles.ts). Tests reach a facet only through `b.facet(role, interface)`: the
 * `evm` facet is a ClprEvmFacet (clpr-evm.ts), the `hapi` facet the network's native client, the `beacon`
 * facet its Beacon Node API client with a view of its sync committees (eth-sync-committee.ts).
 */

import { ethers } from "ethers";
import { loadHandles, type Binding, type HandleBuilders, type HandleContext } from "#shared/catalog/runtime.js";
import type { BeaconClient } from "#shared/chains/beacon.js";
import type { EvmClient } from "#shared/chains/evm.js";
import type { HieroHapiClient } from "#shared/chains/hiero-hapi.js";
import { channelOf, MAIN_CHANNEL, type Channel } from "./channels.js";
import { clprEvmFacet, type ClprEvmFacet, type ServiceKind } from "./clpr-evm.js";
import { HieroChannelWatch } from "./hiero-channel.js";
import { armedApp, echoApp, type PingPongApp } from "./pingpong-apps.js";
import { rotatableSigners, signerConnection, type RotatableSigners } from "./signer-rotation.js";
import { syncCommitteeView, type SyncCommitteeView } from "./eth-sync-committee.js";

export type { Channel } from "./channels.js";
export type { ClprEvmFacet } from "./clpr-evm.js";
export type { RotatableSigners } from "./signer-rotation.js";
export type { SyncCommitteeView } from "./eth-sync-committee.js";

/** A network's native API. */
export interface HapiFacet {
  readonly client: HieroHapiClient;
}

/** An Ethereum network's Beacon Node API. */
export interface BeaconFacet {
  readonly client: BeaconClient;
  /** Its beacon chain's sync committees: their periods and how much of each signs. */
  readonly syncCommittees: SyncCommitteeView;
}

/** The ping-pong applications on the channel between two endpoints. */
export interface PingPong {
  readonly channelId: string;
  /** The application on the endpoint that asked. */
  readonly local: PingPongApp;
  /** The application on its peer. */
  readonly remote: PingPongApp;
}

/** What an endpoint's channel holds of its peer's endpoint manifest. */
export interface CachedManifest {
  version: bigint;
  /** How many endpoints the copy lists. */
  endpoints: number;
}

/** A direct CLPR endpoint. */
export interface ClprEndpoint {
  readonly network: string;
  /** How its CLPR service is reached: the Solidity ClprService, or Hiero's native service. */
  readonly service: ServiceKind;
  readonly evm?: ClprEvmFacet;
  readonly hapi?: HapiFacet;
  /** The handle that rotates the set signing its proofs, on a `signers: rotatable/*` network. */
  readonly signers?: RotatableSigners;
  readonly beacon?: BeaconFacet;
  /** The channel `name` (default `main`) between this endpoint and `peer`. */
  channel(peer: ClprEndpoint, name?: string): Channel;
  /** The ping-pong applications on this endpoint's `main` channel to `peer`, each deployed once per run. */
  pingPong(peer: ClprEndpoint): Promise<PingPong>;
  /**
   * A reader of this endpoint's cached copy of `peer`'s endpoint manifest, on their `main` channel, which
   * gives undefined until it has seen one. The Solidity ClprService is read with a view. Hiero has no
   * query for it, so its reader sees the channel's state changes from the moment it is made: make it
   * before whatever changes the copy.
   */
  cachedManifestOf(peer: ClprEndpoint): () => Promise<CachedManifest | undefined>;
  /**
   * A reader of the id of the trust anchor this endpoint holds for `peer`, on their `main` channel, as hex, which
   * gives undefined until it has seen one. Read as `cachedManifestOf` reads: make it before whatever changes it.
   */
  peerTrustAnchorIdOf(peer: ClprEndpoint): () => Promise<string | undefined>;
  close(): void;
}

type Host = (channel: Channel) => Promise<PingPongApp>;

/** How each endpoint hosts its ping-pong application, by handle. */
const HOSTS = new WeakMap<ClprEndpoint, Host>();

function hostOf(endpoint: ClprEndpoint): Host {
  const host = HOSTS.get(endpoint);
  if (!host) throw new Error(`[clpr] ${endpoint.network}: not an endpoint handle loadRoleHandles built`);
  return host;
}

function endpoint(ctx: HandleContext, service: ServiceKind, app: (client: EvmClient, channel: Channel) => Promise<PingPongApp>): ClprEndpoint {
  const { network, clients } = ctx;
  const client = clients.evm;
  if (!client) throw new Error(`[clpr] ${network}: an endpoint's applications need its JSON-RPC interface`);
  const evm = clprEvmFacet(client, service);
  const signers = rotatableSigners(network, signerConnection(network, client.provider));
  const handle: ClprEndpoint = {
    network,
    service,
    evm,
    ...(clients.hapi ? { hapi: { client: clients.hapi } } : {}),
    ...(signers ? { signers } : {}),
    ...(clients.beacon ? { beacon: { client: clients.beacon, syncCommittees: syncCommitteeView(clients.beacon) } } : {}),
    channel: (peer, name = MAIN_CHANNEL) => channelOf(network, peer.network, name),
    async pingPong(peer) {
      const channel = channelOf(network, peer.network);
      const [local, remote] = await Promise.all([hostOf(handle)(channel), hostOf(peer)(channel)]);
      return { channelId: channel.id, local, remote };
    },
    cachedManifestOf(peer) {
      const channel = channelOf(network, peer.network);
      if (service === "solidity") {
        return async () => {
          const copy = await evm.clprService().getPeerEndpointManifest.staticCall(channel.id);
          return { version: copy.version as bigint, endpoints: copy.endpoints.length as number };
        };
      }
      const watch = HieroChannelWatch.start();
      return async () => {
        const last = watch.history(channel.id).at(-1);
        return last && { version: BigInt(last.peerManifestVersion), endpoints: last.peerManifestEndpoints };
      };
    },
    peerTrustAnchorIdOf(peer) {
      const channel = channelOf(network, peer.network);
      const held = (id: string | undefined): string | undefined => (id && id !== "0x" ? id : undefined);
      if (service === "solidity") {
        return async () => held(ethers.hexlify((await evm.clprService().getChannel.staticCall(channel.id)).trustAnchorId));
      }
      const watch = HieroChannelWatch.start();
      return async () => held(watch.history(channel.id).at(-1)?.trustAnchorId);
    },
    close: () => clients.hapi?.close(),
  };
  HOSTS.set(handle, (channel) => app(client, channel));
  return handle;
}

const BUILDERS = {
  "clpr/endpoint": {
    solidity: (ctx) => endpoint(ctx, "solidity", armedApp),
    hiero: (ctx) => endpoint(ctx, "hiero", echoApp),
  },
} satisfies HandleBuilders;

/** Build the binding's handles, typed by the test: `loadRoleHandles<{ source: ClprEndpoint; destination: ClprEndpoint }>(b)`. */
export function loadRoleHandles<T>(b: Binding): Promise<T> {
  return loadHandles<T>(b, BUILDERS);
}
