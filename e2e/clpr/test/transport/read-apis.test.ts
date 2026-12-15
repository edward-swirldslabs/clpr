/**
 * CLPR read APIs (docs/test-catalog/clpr/transport/read-apis.md): each value setup wrote reads back
 * unchanged through every API that exposes it, and the two ledgers of a channel agree where both expose
 * the same thing.
 *
 * A ledger with the Solidity ClprService is read through its views. Hiero exposes CLPR state only through
 * its getLedgerConfiguration and getEndpointManifest queries, so RA1 reads either kind of ledger through
 * one operation (helpers/ledger-state.ts), the peer cases read Hiero through those queries, and Hiero's
 * view of its peer can't be read back. The expected values are what init and connect configured, by
 * network and pair (helpers/ledger-state.ts).
 */

import { beforeAll, expect } from "vitest";
import { ethers } from "ethers";
import { requireEnv } from "#shared/chains.js";
import { seedEndpoint } from "#clpr/qbft-config-proof.js";
import { relayEndpointOf } from "#clpr/wiring/core.js";
import { waitForResponse } from "#shared/wait-for-response.js";
import { bindCases } from "#shared/catalog/runtime.js";
import {
  deliveryWaitMs,
  EVENT_WAIT_TIMEOUT_MS,
  randomAddress,
  revertOf,
  SETUP_TIMEOUT_MS,
  TX_CONFIRM_OVERHEAD_MS,
  utf8Hex,
} from "../helpers/app-harness.js";
import {
  CHANNEL_ACTIVE,
  channelPeerConfigHash,
  countChangingLogs,
  ENDPOINT_NONE,
  ENDPOINT_LIVE,
  endpointOf,
  hieroEndpointManifest,
  hieroLedgerConfiguration,
  initEconomicConfig,
  initLedgerConfiguration,
  ledgerConfiguration,
  ledgerConfigurationHash,
  normalizeThrottles,
  plain,
  queuedDataMessage,
  randomBytes32,
  registeredConnector,
  relayRegistration,
  ZERO_ADDRESS,
  ZERO_HASH,
} from "../helpers/ledger-state.js";
import { channelIdsOfLedger, liveRelayYaml, relaysOfLedger, servesEveryChannel } from "../helpers/relay-service.js";
import type { PingPongApp } from "../helpers/pingpong-apps.js";
import { loadRoleHandles, type ClprEndpoint, type ClprEvmFacet, type HapiFacet } from "../helpers/role-handles.js";

// Each Hiero query is a yahcli run: a JVM start and a query to the node.
const HIERO_QUERY_TIMEOUT_MS = 120_000;
// A message to the peer and its reply.
const ROUND_TRIP_TIMEOUT_MS = 90_000;

bindCases("clpr/read-apis", (b) => {
  let h: { ledger: ClprEndpoint; peer: ClprEndpoint };
  /** The peer's application on the ledger's channel to it, which answers what RA8 sends. */
  let peerApp: PingPongApp;
  /** RA8's message and its reply: ROUND_TRIP_TIMEOUT_MS, plus however much longer than usual the ledger takes to deliver. */
  const roundTripMs = ROUND_TRIP_TIMEOUT_MS + deliveryWaitMs(b.roles.ledger) - EVENT_WAIT_TIMEOUT_MS;

  beforeAll(async () => {
    h = await loadRoleHandles(b);
    if ("peer" in b.roles) peerApp = (await h.ledger.pingPong(h.peer)).remote;
  }, SETUP_TIMEOUT_MS);

  b.case(
    "RA1",
    async () => {
      const got = await ledgerConfiguration(h.ledger);
      const want = initLedgerConfiguration(h.ledger.network);
      expect.soft(got.protocolVersion).toBe(want.protocolVersion);
      expect.soft(got.chainId).toBe(want.chainId);
      expect.soft(got.serviceAddress).toBe(want.serviceAddress);
      expect.soft(got.throttles).toEqual(want.throttles);
      if (b.provides("clpr-service:solidity", "ledger")) {
        // The Solidity ClprService also returns when it was configured, and an empty trust anchor.
        expect.soft(got.timestampNanos).toBeGreaterThan(0n);
        expect.soft([got.trustAnchor, got.trustAnchorId]).toEqual(["0x", "0x"]);
      }
    },
    HIERO_QUERY_TIMEOUT_MS,
  );

  b.case("RA2", async () => {
    const service = b.facet<ClprEvmFacet>("ledger", "evm").clprService();
    const cfg = await service.getLedgerConfiguration.staticCall();
    expect(await service.getLedgerConfigurationHash.staticCall()).toBe(ledgerConfigurationHash(cfg));
  });

  b.case(
    "RA3",
    async () => {
      const service = b.facet<ClprEvmFacet>("ledger", "evm").clprService();
      const peer = await hieroLedgerConfiguration(b.facet<HapiFacet>("peer", "hapi").client);
      const channel = h.ledger.channel(h.peer);

      const ch = await service.getChannel.staticCall(channel.id);
      expect.soft(ch.channelId).toBe(channel.id);
      expect.soft(ch.status).toBe(CHANNEL_ACTIVE);
      expect.soft(ch.chainId).toBe(peer.chainId);
      expect.soft(ch.peerServiceAddress).toBe(peer.serviceAddress);
      expect.soft(normalizeThrottles(ch.peerThrottles)).toEqual(peer.throttles);
      expect.soft(await service.getChannelPeerConfigHash.staticCall(channel.id)).toBe(channelPeerConfigHash(ch));
    },
    HIERO_QUERY_TIMEOUT_MS,
  );

  b.case(
    "RA4",
    async () => {
      const service = b.facet<ClprEvmFacet>("ledger", "evm").clprService();
      const peerApi = b.facet<HapiFacet>("peer", "hapi").client;
      const [config, manifest] = await Promise.all([hieroLedgerConfiguration(peerApi), hieroEndpointManifest(peerApi)]);
      expect.soft(manifest.finalized, "the peer's endpoint manifest is finalized").toBe(true);
      expect.soft(manifest.serviceAddress).toBe(config.serviceAddress);

      // The copy's version and endpoints follow the peer's manifest as bundles carry it (clpr/endpoint-manifest EM3).
      const cached = await service.getPeerEndpointManifest.staticCall(h.ledger.channel(h.peer).id);
      expect.soft(cached.serviceAddress).toBe(manifest.serviceAddress);
      expect.soft(cached.version, "the ledger holds a copy").toBeGreaterThan(0n);
    },
    2 * HIERO_QUERY_TIMEOUT_MS,
  );

  b.case("RA5", async () => {
    const evm = b.facet<ClprEvmFacet>("ledger", "evm");
    const service = evm.clprService();
    const own = await service.getEndpointManifest.staticCall();
    expect.soft(own.serviceAddress).toBe(evm.serviceAddress.toLowerCase());
    expect.soft(await service.endpointCount.staticCall()).toBe(BigInt(own.endpoints.length));

    const relay = relayRegistration(h.ledger.network);
    // Setup registered the relay at its Service's address and the owner admitted it.
    const entry = await service.getEndpointEntry.staticCall(relay.address);
    expect.soft(entry.status).toBe(ENDPOINT_LIVE);
    expect.soft(entry.bond).toBe(0n);
    expect.soft(endpointOf(entry.endpoint)).toEqual(relay.endpoint);
    expect.soft(own.endpoints.map(endpointOf)).toContainEqual(relay.endpoint);
    expect.soft((await service.getEndpointEntry.staticCall(randomAddress())).status).toBe(ENDPOINT_NONE);
  });

  b.case("RA6", async () => {
    const service = b.facet<ClprEvmFacet>("ledger", "evm").clprService();
    const { channel, connector } = registeredConnector(h.ledger.network);
    expect(plain(await service.getConnector.staticCall(channel.id, channel.connectorId))).toEqual(connector);
    expect(await service.hasConnector.staticCall(channel.id, channel.connectorId)).toBe(true);

    const unknown = randomBytes32();
    expect(await service.hasConnector.staticCall(channel.id, unknown)).toBe(false);
    expect((await revertOf(service.getConnector.staticCall(channel.id, unknown))).name).toBe("ClprConnectorNotFound");
  });

  b.case("RA7", async () => {
    const evm = b.facet<ClprEvmFacet>("ledger", "evm");
    const service = evm.clprService();
    // Read the counts and the logs at one block: other suites register connectors concurrently.
    const blockTag = (await evm.nextBlock()) - 1;
    const logged = await countChangingLogs(evm, blockTag);
    expect(logged.channels).toBeGreaterThan(0);
    expect(await service.channelCount.staticCall({ blockTag })).toBe(BigInt(logged.channels));
    expect(await service.connectorCount.staticCall({ blockTag })).toBe(BigInt(logged.registered - logged.deregistered - logged.banned));
  });

  b.case(
    "RA8",
    async () => {
      const evm = b.facet<ClprEvmFacet>("ledger", "evm");
      const service = evm.clprService();
      const channel = h.ledger.channel(h.peer);
      // An echo application of the case's own sends, so its receipt names the message it queued.
      const app = await evm.deployFixture("PingPong", "PingPong", [evm.serviceAddress]);
      const data = utf8Hex(`read-apis ${b.tag} ${Date.now()}`);
      const fromBlock = await evm.nextBlock();
      const receipt = await evm.write(app, "serve", [channel.id, channel.connectorId, peerApp.address, data]);

      const id = queuedDataMessage(evm, receipt, channel.id);
      expect(id, "serve queued a DATA message on the channel").toBeDefined();
      const atSend = { blockTag: receipt.blockNumber };
      const inFlight = await service.getMessage.staticCall(channel.id, id, atSend);
      expect(inFlight.payload).toContain(data.slice(2));
      expect(inFlight.connectorIdForReply).toBe(channel.connectorId);
      expect(inFlight.runningHashAfterProcessing).not.toBe(ZERO_HASH);

      const next = (await service.getChannel.staticCall(channel.id, atSend)).nextMessageId;
      expect((await service.getMessage.staticCall(channel.id, next, atSend)).payload, "an unsent id reads empty").toBe("0x");

      await waitForResponse(app, channel.id, undefined, { timeoutMs: roundTripMs, fromBlock });
      const pruned = await service.getMessage.staticCall(channel.id, id);
      expect([pruned.payload, pruned.connectorIdForReply]).toEqual(["0x", ZERO_HASH]);
    },
    // The application's deployment and its send, then the reply.
    2 * TX_CONFIRM_OVERHEAD_MS + roundTripMs,
  );

  b.case("RA9", async () => {
    const service = b.facet<ClprEvmFacet>("ledger", "evm").clprService();
    expect(plain(await service.getEconomicConfig.staticCall())).toEqual(initEconomicConfig(h.ledger.network));
    expect(await service.getFeeToken.staticCall()).toBe(ZERO_ADDRESS);
  });

  b.case(
    "RA10",
    async () => {
      const evm = b.facet<ClprEvmFacet>("ledger", "evm");
      const service = evm.clprService();
      const listed = (await service.getEndpointManifest.staticCall()).endpoints.map(endpointOf);
      const relays = relaysOfLedger(h.ledger.network);
      expect(relays.length, "a relay serves the ledger").toBeGreaterThan(0);
      const channelIds = channelIdsOfLedger(h.ledger.network);
      for (const relay of relays) {
        const { ip, port } = relayEndpointOf(relay);
        const endpoint = seedEndpoint(ip, port);
        const entry = await service.getEndpointEntry.staticCall(ethers.computeAddress(requireEnv(relay.signingKeyKey)));
        expect.soft(entry.status, `${relay.release}'s entry`).toBe(ENDPOINT_LIVE);
        expect.soft(listed, `the manifest lists ${relay.release} at ${ip}:${port}`).toContainEqual(endpoint);
        expect
          .soft(servesEveryChannel(liveRelayYaml(relay.release), evm.serviceAddress, channelIds), `${relay.release} serves every channel`)
          .toBe(true);
      }
    },
    HIERO_QUERY_TIMEOUT_MS,
  );
});
