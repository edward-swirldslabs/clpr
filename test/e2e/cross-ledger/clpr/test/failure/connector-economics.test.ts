/**
 * Connector economics and connector failure paths on the Solidity ClprService
 * (docs/test-catalog/clpr/failure/connector-economics.md), from the source to the destination.
 *
 * Every case uses connectors this file creates on the pair's main channel, each backed by its own
 * MockClprConnector, so no slash, fault switch or top-up touches a connector another suite sends
 * through. Messages go from the track's account on the source to an E2EApplication this file deploys
 * on the destination: the destination's ClprService charges or slashes its connector while it
 * dispatches the bundle, and the reply comes back to the source (helpers/failure-connectors.ts).
 *
 * Runs alone, from the service's owner: updateEconomicConfiguration is owner-only and changes the
 * source's configuration for every suite.
 */

import { beforeAll, expect } from "vitest";
import { bindCases } from "#shared/catalog/runtime.js";
import { addressBytes, deliveryWaitMs, logsOf, randomAddress, revertOf, sameAddress, utf8Hex } from "../helpers/app-harness.js";
import { ReplyStatus } from "../helpers/failure-apps.js";
import {
  connectorIdentity,
  connectorKey,
  createConnectorOn,
  deliver,
  endpointAt,
  ether,
  fundedAccount,
  serviceReader,
  ZERO_ADDRESS,
  type Delivery,
} from "../helpers/failure-connectors.js";
import { loadRoleHandles, type ClprEndpoint, type ClprEvmFacet } from "../helpers/role-handles.js";

const STAKE = ether("0.5");
const FUNDING = ether("1");
const PING = utf8Hex("connector-economics");

const SETUP_TIMEOUT_MS = 180_000;

type Contract = ReturnType<ClprEvmFacet["clprService"]>;

/** A connector created on both ends of the channel, each end backed by its own MockClprConnector. */
interface ConnectorPair {
  id: string;
  /** keccak256(channelId || connectorId): the connectorKey the connector events carry. */
  key: string;
  /** The source's MockClprConnector. */
  source: Contract;
  /** The destination's MockClprConnector. */
  destination: Contract;
}

bindCases("clpr/connector-economics", (b) => {
  /** The setup, then one delivery: the message from the source and its reply from the destination. */
  const CASE_TIMEOUT_MS = SETUP_TIMEOUT_MS + deliveryWaitMs(b.roles.source) + deliveryWaitMs(b.roles.destination);
  let src: ClprEvmFacet;
  let dst: ClprEvmFacet;
  let srcService: Contract;
  let dstService: Contract;
  let channelId: string;
  let target: Uint8Array;
  let healthy: ConnectorPair;

  /** Create a new connector on both ends of the channel; `funding` is what the destination's can pay. */
  async function createConnectorPair(funding: bigint): Promise<ConnectorPair> {
    const connector = connectorIdentity();
    const create = async (evm: ClprEvmFacet) => {
      const mock = await evm.deployClprContract("MockClprConnector");
      await createConnectorOn(evm, channelId, connector, { contract: await mock.getAddress(), stake: STAKE });
      return mock;
    };
    const [source, destination] = await Promise.all([create(src), create(dst)]);
    if (funding > 0n) await dst.client.fund(await destination.getAddress(), funding);
    return { id: connector.id, key: connectorKey(channelId, connector.id), source, destination };
  }

  /** Send one message from the source to the destination through `connectorId`, and wait for its reply. */
  async function deliverThrough(connectorId: string): Promise<Delivery> {
    const delivery = await deliver(src, dst, channelId, connectorId, target, PING);
    expect(delivery.replyStatus, "the source's ReplyDelivered carries the dispatch status").toBe(delivery.status);
    return delivery;
  }

  function connectorLogs(receipt: Delivery["dispatched"], service: Contract, event: string, key: string) {
    return logsOf(receipt, service, event).filter((log) => log.args.connectorKey === key);
  }

  /** The bundle in `receipt` slashed `pair`'s connector on `service` for its first offence. */
  async function expectFirstSlash(receipt: Delivery["dispatched"], service: Contract, pair: ConnectorPair) {
    const econ = await service.getEconomicConfig.staticCall();
    const penalty = econ.basePenalty < STAKE ? econ.basePenalty : STAKE;
    const banned = econ.slashBanThreshold <= 1n || penalty === STAKE;

    const slashes = connectorLogs(receipt, service, "ConnectorSlashed", pair.key);
    expect(slashes, "one ConnectorSlashed for the connector").toHaveLength(1);
    expect(slashes[0].args.penalty).toBe(penalty);
    expect(slashes[0].args.newSlashCount).toBe(1n);
    expect(slashes[0].args.banned).toBe(banned);

    expect(await service.hasConnector.staticCall(channelId, pair.id)).toBe(!banned);
    if (!banned) {
      const connector = await service.getConnector.staticCall(channelId, pair.id);
      expect(connector.lockedStake).toBe(STAKE - penalty);
      expect(connector.slashCount).toBe(1n);
    }
  }

  beforeAll(async () => {
    const h = await loadRoleHandles<{ source: ClprEndpoint; destination: ClprEndpoint }>(b);
    src = b.facet<ClprEvmFacet>("source", "evm");
    dst = b.facet<ClprEvmFacet>("destination", "evm");
    srcService = src.clprService();
    dstService = dst.clprService();
    channelId = h.source.channel(h.destination).id;

    const app = await dst.deployClprContract("E2EApplication");
    target = addressBytes(await app.getAddress());

    const econ = await dstService.getEconomicConfig.staticCall();
    expect(econ.messageExecutionCost, "the destination must charge connectors for execution").toBeGreaterThan(0n);
    expect(econ.connectorInboundGasStipend, "the destination must notify connectors of inbound messages").toBeGreaterThan(0n);

    healthy = await createConnectorPair(FUNDING);
  }, SETUP_TIMEOUT_MS);

  // ─── Charging and slashing ──────────────────────────────────────────────────

  b.case(
    "CE1",
    async () => {
      const mock = await healthy.destination.getAddress();
      const balanceBefore = await dst.client.nativeBalance(mock);

      const delivery = await deliverThrough(healthy.id);

      expect(delivery.status).toBe(ReplyStatus.SUCCESS);
      const charges = connectorLogs(delivery.dispatched, dstService, "ConnectorCharged", healthy.key);
      expect(charges).toHaveLength(1);
      const { amount, recipient } = charges[0].args;
      expect(amount).toBeGreaterThan(0n);
      expect(sameAddress(String(recipient), delivery.dispatched.from), "the charge is paid to the bundle's submitter").toBe(true);
      expect(await dst.client.nativeBalance(mock)).toBe(balanceBefore - amount);
      expect(connectorLogs(delivery.dispatched, dstService, "ConnectorSlashed", healthy.key)).toHaveLength(0);
    },
    CASE_TIMEOUT_MS,
  );

  b.case(
    "CE2",
    async () => {
      const broke = await createConnectorPair(0n);

      const delivery = await deliverThrough(broke.id);

      expect(delivery.status).toBe(ReplyStatus.CONNECTOR_UNDERFUNDED);
      await expectFirstSlash(delivery.dispatched, dstService, broke);
      // The source slashes its own connector when a CONNECTOR_UNDERFUNDED reply comes back.
      await expectFirstSlash(delivery.replied, srcService, broke);
    },
    CASE_TIMEOUT_MS,
  );

  b.case(
    "CE3",
    async () => {
      // A funded connector whose payment reverts, then one whose payment falls one unit short.
      for (const fault of ["setPayReverts", "setPayShortfall"]) {
        const faulty = await createConnectorPair(FUNDING);
        await dst.write(faulty.destination, fault, [true]);

        const delivery = await deliverThrough(faulty.id);

        expect(delivery.status, fault).toBe(ReplyStatus.SUCCESS);
        expect(connectorLogs(delivery.dispatched, dstService, "ConnectorCharged", faulty.key), fault).toHaveLength(0);
        await expectFirstSlash(delivery.dispatched, dstService, faulty);
      }
    },
    2 * CASE_TIMEOUT_MS,
  );

  b.case(
    "CE4",
    async () => {
      await dst.write(healthy.destination, "setInboundReverts", [true]);
      try {
        const delivery = await deliverThrough(healthy.id);

        expect(delivery.status).toBe(ReplyStatus.SUCCESS);
        expect(connectorLogs(delivery.dispatched, dstService, "ConnectorCharged", healthy.key)).toHaveLength(1);
        const failed = logsOf(delivery.dispatched, dstService, "ConnectorInboundCallbackFailed").filter(
          (log) => String(log.args.channelId).toLowerCase() === channelId && BigInt(log.args.receivedMessageId) === delivery.messageId,
        );
        expect(failed).toHaveLength(1);
      } finally {
        await dst.write(healthy.destination, "setInboundReverts", [false]);
      }
    },
    CASE_TIMEOUT_MS,
  );

  // ─── Outbound authorization ─────────────────────────────────────────────────

  const sendArgs = (connectorId: string) => [channelId, connectorId, target, PING] as const;

  b.case(
    "CE5",
    async () => {
      await src.write(healthy.source, "setAuthorize", [false]);
      try {
        const { name } = await revertOf(srcService.sendMessage.staticCall(...sendArgs(healthy.id)));
        expect(name).toBe("ClprConnectorUnauthorized");
      } finally {
        await src.write(healthy.source, "setAuthorize", [true]);
      }
    },
    CASE_TIMEOUT_MS,
  );

  b.case(
    "CE6",
    async () => {
      await src.write(healthy.source, "setAuthorizeReverts", [true]);
      try {
        const { name, args } = await revertOf(srcService.sendMessage.staticCall(...sendArgs(healthy.id)));
        expect(name).toBe("Error");
        expect(args?.[0]).toBe("authorize revert");
      } finally {
        await src.write(healthy.source, "setAuthorizeReverts", [false]);
      }
    },
    CASE_TIMEOUT_MS,
  );

  // ─── Stake, pending withdrawals and the economic configuration ──────────────

  b.case(
    "CE7",
    async () => {
      const amount = ether("0.05");
      const before = (await srcService.getConnector.staticCall(channelId, healthy.id)).lockedStake as bigint;

      const receipt = await src.write(srcService, "topUpConnectorStake", [channelId, healthy.id, amount], { value: amount });

      const [toppedUp] = connectorLogs(receipt, srcService, "ConnectorStakeToppedUp", healthy.key);
      expect(toppedUp.args.amount).toBe(amount);
      expect(toppedUp.args.newStake).toBe(before + amount);
      expect((await srcService.getConnector.staticCall(channelId, healthy.id)).lockedStake).toBe(before + amount);

      const topUp = srcService.topUpConnectorStake.staticCall;
      expect((await revertOf(topUp(channelId, healthy.id, 0n, { value: 0n }))).name).toBe("ClprInsufficientStake");
      expect((await revertOf(topUp(channelId, healthy.id, amount, { value: amount - 1n }))).name).toBe("ClprNativeValueMismatch");
    },
    CASE_TIMEOUT_MS,
  );

  b.case(
    "CE8",
    async () => {
      // A removed endpoint registration's bond is the public path that credits pendingWithdrawals:
      // charges and slash penalties are only credited when both the submitter and the owner refuse them.
      const econ = await srcService.getEconomicConfig.staticCall();
      const bond = (econ.minEndpointBond as bigint) + ether("0.01");
      const registrant = await fundedAccount(src, ether("1"));
      const service = registrant.service;
      const creditBond = async () => {
        await src.write(service, "registerEndpoint", [endpointAt("127.0.0.1", 9545)], { value: bond });
        await src.write(service, "removeEndpoint", [registrant.address]);
        expect(await service.pendingWithdrawals.staticCall(registrant.address)).toBe(bond);
      };

      await creditBond();
      const recipient = randomAddress();
      await src.write(service, "collectPendingTo", [recipient]);
      expect(await src.client.nativeBalance(recipient)).toBe(bond);
      expect(await service.pendingWithdrawals.staticCall(registrant.address)).toBe(0n);
      expect((await revertOf(service.collectPending.staticCall())).name).toBe("ClprNothingToCollect");

      await creditBond();
      const balanceBefore = await src.client.nativeBalance(registrant.address);
      const receipt = await src.write(service, "collectPending");
      expect(await src.client.nativeBalance(registrant.address)).toBe(balanceBefore + bond - receipt.fee);
      expect((await revertOf(service.collectPending.staticCall())).name).toBe("ClprNothingToCollect");
      expect((await revertOf(service.collectPendingTo.staticCall(ZERO_ADDRESS))).name).toBe("ClprZeroRecipient");
    },
    CASE_TIMEOUT_MS,
  );

  b.case(
    "CE9",
    async () => {
      const original = (await srcService.getEconomicConfig.staticCall()).toObject();
      const raised = { ...original, minEndpointBond: original.minEndpointBond + ether("1") };
      // A signer-bound contract rejects a `from` override, so calls as someone else go through the provider.
      const asOutsider = serviceReader(src);

      const outsider = randomAddress();
      const unauthorized = await revertOf(asOutsider.updateEconomicConfiguration.staticCall(raised, { from: outsider }));
      expect(unauthorized.name).toBe("OwnableUnauthorizedAccount");
      expect(unauthorized.args?.[0]).toBe(outsider);
      expect((await revertOf(srcService.updateEconomicConfiguration.staticCall({ ...original, connectorQueueQuotaPct: 100 }))).name).toBe(
        "ClprInvalidConfiguration",
      );

      try {
        const receipt = await src.write(srcService, "updateEconomicConfiguration", [raised]);
        expect(logsOf(receipt, srcService, "EconomicConfigurationUpdated")).toHaveLength(1);
        expect((await srcService.getEconomicConfig.staticCall()).toObject()).toEqual(raised);
        const register = asOutsider.registerEndpoint.staticCall(endpointAt("127.0.0.1", 9545), {
          from: outsider,
          value: original.minEndpointBond,
        });
        expect((await revertOf(register)).name).toBe("ClprInsufficientBond");
      } finally {
        await src.write(srcService, "updateEconomicConfiguration", [original]);
      }
      expect((await srcService.getEconomicConfig.staticCall()).toObject()).toEqual(original);
    },
    CASE_TIMEOUT_MS,
  );

  // ─── Reentrancy ─────────────────────────────────────────────────────────────

  // Last: setReentrancy stays armed until a send succeeds, so `healthy` can't send after this.
  b.case(
    "CE10",
    async () => {
      const reenter = srcService.interface.encodeFunctionData("sendMessage", sendArgs(healthy.id));
      await src.write(healthy.source, "setReentrancy", [src.serviceAddress, reenter]);

      const { name, args } = await revertOf(srcService.sendMessage.staticCall(...sendArgs(healthy.id)));
      expect(name).toBe("Error");
      expect(args?.[0]).toBe("reentrant call failed");
    },
    CASE_TIMEOUT_MS,
  );
});
