/**
 * ClprService reverts that a user, an application, a connector admin or the owner can trigger
 * through the public API (docs/test-catalog/clpr/failure/service-reverts.md): the source's
 * ClprService, on the bound pair's main channel.
 *
 * Each case is an eth_call (`staticCall`): it costs no gas or nonce, can't change state, and must
 * revert with the custom error the contracts raise for that precondition. The cases that need a
 * verifier or a live connector of their own first set one up with mined transactions, on random ids
 * only this file uses, and the connector, backed by a connector contract of this file's own, is
 * deleted again at the end.
 *
 * Not reachable in this deployment, so not covered:
 *   - ClprInsufficientBond: minEndpointBond is 0.
 *   - ClprEndpointManifestFull: maxLocalEndpoints is 0, i.e. no limit.
 *   - ClprQueueQuotaExceeded: needs hundreds of unacknowledged messages from one connector.
 *   - ClprTooManyChannels / ClprTooManyConnectors: maxChannels and maxConnectors are 0 (no limit).
 */

import { beforeAll, expect } from "vitest";
import { deriveChannelId } from "#shared/clpr-ids.js";
import { sleep } from "#shared/retry.js";
import { bindCases } from "#shared/catalog/runtime.js";
import { deliveryWaitMs, randomAddress, revertOf, SETUP_TIMEOUT_MS, TX_CONFIRM_OVERHEAD_MS } from "../helpers/app-harness.js";
import { randomId, randomTarget } from "../helpers/failure-apps.js";
import {
  connectorIdentity,
  createConnectorArgs,
  endpointAt,
  OperatorKey,
  relayEndpointAccount,
  serviceReader,
  stakeOutlivingASlash,
  ZERO_ADDRESS,
  ZERO_HASH,
  type ConnectorCreation,
} from "../helpers/failure-connectors.js";
import { loadRoleHandles, type Channel, type ClprEndpoint, type ClprEvmFacet } from "../helpers/role-handles.js";


/** An account that holds nothing and registered nothing. */
const stranger = randomAddress();

bindCases("clpr/service-reverts", (b) => {
  /** The in-flight count drains with the reply: a message to the destination and its reply back. */
  const INFLIGHT_DRAIN_TIMEOUT_MS = deliveryWaitMs(b.roles.source) + deliveryWaitMs(b.roles.destination);
  let h: { source: ClprEndpoint; destination: ClprEndpoint };
  let evm: ClprEvmFacet;
  /** The source's ClprService, sending mined transactions from the track's account. */
  let clpr: ReturnType<ClprEvmFacet["clprService"]>;
  /** The same service over the provider: eth_call with an explicit `from`. */
  let reader: typeof clpr;
  let me: string;
  let channel: Channel;

  const expectRevert = async (call: Promise<unknown>, error: string) => expect((await revertOf(call)).name).toBe(error);

  // SR24 and SR25 open channels, as eth_calls, on a verifier of this file's own that reports a
  // made-up peer, whose own verifier is `peerVerifier`.
  const peer = { chainId: "clpr-e2e:service-reverts", serviceAddress: randomAddress() };
  const peerVerifier = randomAddress();
  let verifier: string;
  let localChainId: string;

  // A connector of this file's own on the main channel: refused (SR9, SR11, SR12), created (SR13, or SR14
  // and SR15 where it isn't live yet) and deleted (SR15).
  const connector = connectorIdentity();
  let connectorContract: string;
  let stake: bigint;

  beforeAll(async () => {
    h = await loadRoleHandles(b);
    evm = b.facet<ClprEvmFacet>("source", "evm");
    clpr = evm.clprService();
    reader = serviceReader(evm);
    me = evm.sender;
    channel = h.source.channel(h.destination);

    const config = await reader.getLedgerConfiguration.staticCall();
    localChainId = config.chainId;
    [verifier, connectorContract, stake] = await Promise.all([
      evm.deployClprContract("E2EVerifier").then(async (e2eVerifier) => {
        // ethers can't re-encode a returned (frozen) Result, so the throttles go as a plain array.
        await evm.write(e2eVerifier, "configure", [peer.chainId, peer.serviceAddress, 0, [...config.throttles], "0x", "0x", []]);
        return e2eVerifier.getAddress();
      }),
      // It authorises every send unless a case flips its switches.
      evm.deployClprContract("MockClprConnector").then((mock) => mock.getAddress()),
      // SR15's reply slashes the connector; the stake outlives that, so its admin can delete it.
      stakeOutlivingASlash(evm),
    ]);
  }, SETUP_TIMEOUT_MS);

  // ─── Sending a message ──────────────────────────────────────────────────────

  const send = (id: string, payload: Uint8Array | string) =>
    reader.sendMessage.staticCall(id, channel.connectorId, randomTarget(), payload, { from: me });

  b.case("SR1", async () => {
    await expectRevert(send(randomId(), "0x01"), "ClprChannelNotFound");
  });

  b.case("SR2", async () => {
    const { peerThrottles } = await reader.getChannel.staticCall(channel.id);
    await expectRevert(send(channel.id, new Uint8Array(Number(peerThrottles.maxMessagePayloadBytes) + 1)), "ClprPayloadTooLarge");
  });

  // ─── Connector stake top-up ─────────────────────────────────────────────────

  const topUp = (amount: bigint) => reader.topUpConnectorStake.staticCall(channel.id, channel.connectorId, amount, { from: me });

  b.case("SR3", async () => {
    await expectRevert(topUp(0n), "ClprInsufficientStake");
  });

  b.case("SR4", async () => {
    await expectRevert(topUp(1n), "ClprNativeValueMismatch");
  });

  // ─── Opening a channel ──────────────────────────────────────────────────────

  /** The id the source derives for a channel on `verifier` to `peer`, with `salt`. */
  const channelIdFor = (salt: string) =>
    deriveChannelId({
      a: { chainId: localChainId, serviceAddress: evm.serviceAddress, verifier },
      b: { chainId: peer.chainId, serviceAddress: peer.serviceAddress, verifier: peerVerifier },
      salt,
    });
  const createChannel = (id: string, o: { salt?: string; verifier?: string; peerVerifier?: string } = {}) =>
    reader.createChannel.staticCall(id, o.salt ?? ZERO_HASH, o.verifier ?? verifier, o.peerVerifier ?? peerVerifier, "0x", "0x", { from: me });

  b.case("SR5", async () => {
    await expectRevert(createChannel(channel.id, { verifier: stranger }), "ClprChannelAlreadyExists");
  });

  b.case("SR8", async () => {
    await expectRevert(createChannel(randomId(), { verifier: stranger }), "ClprInvalidVerifierContract");
  });

  b.case("SR24", async () => {
    const salt = randomId();
    const id = channelIdFor(salt);
    // With the salt the id was derived from, the same call opens the channel.
    await createChannel(id, { salt });
    await expectRevert(createChannel(id, { salt: randomId() }), "ClprInvalidChannelId");
  });

  b.case("SR25", async () => {
    const salt = randomId();
    await expectRevert(createChannel(channelIdFor(salt), { salt, peerVerifier: randomAddress() }), "ClprInvalidChannelId");
  });

  // ─── Connector creation and deletion ────────────────────────────────────────

  /** createConnector's arguments for the connector, with `o` in place of what the cases vary. */
  const creation = (o: Partial<ConnectorCreation> = {}) =>
    createConnectorArgs(evm, { channelId: channel.id, connector, contract: connectorContract, stake, ...o });
  const createConnector = async (o: Partial<ConnectorCreation> = {}) =>
    reader.createConnector.staticCall(...(await creation(o)), { from: me, value: o.stake ?? stake });
  const deleteConnector = (from: string) => reader.deleteConnector.staticCall(channel.id, connector.id, me, { from });

  b.case("SR9", async () => {
    await expectRevert(createConnector({ connector: { ...connector, salt: randomId() } }), "ClprInvalidConnectorId");
  });

  b.case("SR11", async () => {
    await expectRevert(createConnector({ contract: stranger }), "ClprInvalidConnectorContract");
  });

  b.case("SR12", async () => {
    await expectRevert(createConnector({ signer: new OperatorKey() }), "ClprInvalidSignature");
    expect(await reader.hasConnector.staticCall(channel.id, connector.id)).toBe(false);
  });

  /** Creates the connector: a mined transaction. */
  const create = async () => evm.write(clpr, "createConnector", await creation(), { value: stake });
  /** The connector live, as SR13 leaves it: a case that acts on it doesn't depend on SR13 running before it. */
  const connectorLive = async () => {
    if (!(await reader.hasConnector.staticCall(channel.id, connector.id))) await create();
  };

  b.case("SR13", async () => {
    await create();
    await expectRevert(createConnector(), "ClprConnectorAlreadyExists");
  });

  b.case("SR14", async () => {
    await connectorLive();
    await expectRevert(deleteConnector(stranger), "ClprConnectorUnauthorized");
  });

  b.case(
    "SR15",
    async () => {
      await connectorLive();
      // The destination has no such connector, so the message comes back as a CONNECTOR_NOT_FOUND reply.
      await evm.write(clpr, "sendMessage", [channel.id, connector.id, randomTarget(), "0x01"]);
      await expectRevert(deleteConnector(me), "ClprConnectorHasInflightMessages");

      // The reply clears the in-flight count; then the admin can delete the connector.
      const inflight = () => revertOf(deleteConnector(me)).then(({ name }) => name === "ClprConnectorHasInflightMessages", () => false);
      const deadline = Date.now() + INFLIGHT_DRAIN_TIMEOUT_MS;
      while (await inflight()) {
        if (Date.now() > deadline) throw new Error(`the reply never came back to ${evm.network}`);
        await sleep(2_000);
      }
      await evm.write(clpr, "deleteConnector", [channel.id, connector.id, me]);
      expect(await reader.hasConnector.staticCall(channel.id, connector.id)).toBe(false);
    },
    TX_CONFIRM_OVERHEAD_MS + INFLIGHT_DRAIN_TIMEOUT_MS + 60_000,
  );

  // ─── Endpoints ──────────────────────────────────────────────────────────────

  /** The relay that submits the destination's bundles to the source: one of the source's registered endpoints. */
  const relay = () => relayEndpointAccount(h.source.network, h.destination.network);
  const registerEndpoint = (ip: string, from: string) => reader.registerEndpoint.staticCall(endpointAt(ip, 9545), { from });

  b.case("SR16", async () => {
    expect((await reader.getEndpointEntry.staticCall(relay())).status).not.toBe(0n);
    await expectRevert(registerEndpoint("127.0.0.1", relay()), "ClprEndpointAlreadyRegistered");
  });

  b.case("SR17", async () => {
    await expectRevert(registerEndpoint("256.0.0.1", stranger), "ClprInvalidEndpointAddress");
  });

  b.case("SR18", async () => {
    await expectRevert(reader.removeEndpoint.staticCall(stranger, { from: stranger }), "ClprEndpointNotRegistered");
  });

  b.case("SR19", async () => {
    await expectRevert(reader.removeEndpoint.staticCall(relay(), { from: stranger }), "ClprEndpointUnauthorized");
  });

  // ─── Owner and pull payments ────────────────────────────────────────────────

  b.case("SR20", async () => {
    const { name, args } = await revertOf(reader.setClprEnabled.staticCall(false, { from: stranger }));
    expect(name).toBe("OwnableUnauthorizedAccount");
    expect(args?.[0]).toBe(stranger);
  });

  b.case("SR21", async () => {
    const owner: string = await reader.owner();
    const config = await reader.getLedgerConfiguration.staticCall();
    const econ = await reader.getEconomicConfig.staticCall();
    await expectRevert(
      // ethers can't re-encode a returned (frozen) Result, so pass the flat tuples as plain arrays.
      reader.initialize.staticCall(config.serviceAddress, [...config.throttles], "0x", "0x", [...econ], { from: owner }),
      "ClprAlreadyInitialized",
    );
  });

  b.case("SR22", async () => {
    await expectRevert(reader.collectPending.staticCall({ from: stranger }), "ClprNothingToCollect");
  });

  b.case("SR23", async () => {
    await expectRevert(reader.collectPendingTo.staticCall(ZERO_ADDRESS, { from: stranger }), "ClprZeroRecipient");
  });
});
