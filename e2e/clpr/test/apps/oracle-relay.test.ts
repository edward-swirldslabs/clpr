/**
 * CLPR oracle relay (docs/test-catalog/clpr/apps/oracle-relay.md): OracleRelay.publishPrice(price) on
 * the source sends abi.encode(price, block.timestamp); OracleReceiver on the destination stores it, and
 * rejects any price whose timestamp isn't strictly newer than the stored one (StalePrice). Each binding
 * deploys its own relay and receiver (fixtures/contracts/src/OracleRelay.sol) on the pair's main
 * channel, and its cases run in order on them: each starts from the price the one before it stored.
 */

import { beforeAll, expect } from "vitest";
import { bindCases } from "#shared/catalog/runtime.js";
import {
  deliveryWaitMs,
  roundTripTimeoutMs,
  ReplyStatus,
  SETUP_TIMEOUT_MS,
  TX_CONFIRM_OVERHEAD_MS,
  addressBytes,
  logsOf,
  pollUntil,
  revertOf,
  waitForContractEvent,
} from "../helpers/app-harness.js";
import { callAsService, pricePayload, type Contract } from "../helpers/apps.js";
import { loadRoleHandles, type Channel, type ClprEndpoint, type ClprEvmFacet } from "../helpers/role-handles.js";

const FILE = "OracleRelay";

interface StoredPrice {
  price: bigint;
  timestamp: bigint;
  receivedAt: bigint;
}

bindCases("clpr/oracle-relay", (b) => {
  // Waits for messages between the binding's networks: as long as the slowest of them takes to deliver.
  const eventWaitMs = deliveryWaitMs(...Object.values(b.roles));
  const roundTripMs = roundTripTimeoutMs(...Object.values(b.roles));
  let src: ClprEvmFacet;
  let dst: ClprEvmFacet;
  let channel: Channel;
  let receiver: Contract;
  let relay: Contract;

  beforeAll(async () => {
    const h = await loadRoleHandles<{ source: ClprEndpoint; destination: ClprEndpoint }>(b);
    src = b.facet<ClprEvmFacet>("source", "evm");
    dst = b.facet<ClprEvmFacet>("destination", "evm");
    channel = h.source.channel(h.destination);
    receiver = await dst.deployFixture(FILE, "OracleReceiver", [dst.serviceAddress]);
    relay = await src.deployFixture(FILE, "OracleRelay", [
      src.serviceAddress,
      channel.id,
      channel.connectorId,
      addressBytes(await receiver.getAddress()),
    ]);
  }, SETUP_TIMEOUT_MS);

  async function storedPrice(): Promise<StoredPrice> {
    const p = await receiver.getPrice();
    return { price: p.price as bigint, timestamp: p.timestamp as bigint, receivedAt: p.receivedAt as bigint };
  }

  /** Wait until the receiver holds `price`: a read can trail the receipt that emitted PriceUpdated. */
  function priceStored(price: bigint): Promise<StoredPrice> {
    return pollUntil(`${dst.network} OracleReceiver price ${price}`, storedPrice, (p) => p.price === price, eventWaitMs);
  }

  /** Publish `price`: the source timestamp and message id the relay reported. */
  async function publish(price: bigint): Promise<{ timestamp: bigint; messageId: bigint }> {
    const receipt = await src.write(relay, "publishPrice", [price]);
    const [published] = logsOf(receipt, relay, "PricePublished");
    expect(published, "OracleRelay must emit PricePublished").toBeDefined();
    return { timestamp: published!.args.timestamp as bigint, messageId: published!.args.messageId as bigint };
  }

  b.case(
    "OR1",
    async () => {
      const price = 4_200_000_000n;
      const dstFrom = await dst.nextBlock();
      const srcFrom = await src.nextBlock();

      const { timestamp, messageId } = await publish(price);

      const updated = await waitForContractEvent(receiver, "PriceUpdated", dstFrom, (log) => log.args.price === price, eventWaitMs);
      expect(updated.args.timestamp).toBe(timestamp);

      const stored = await priceStored(price);
      expect(stored.timestamp, "the stored timestamp is the source's block.timestamp").toBe(timestamp);
      expect(stored.receivedAt).toBeGreaterThan(0n);

      const reply = await waitForContractEvent(relay, "ResponseObserved", srcFrom, (log) => log.args.messageId === messageId, eventWaitMs);
      expect(reply.args.status).toBe(ReplyStatus.SUCCESS);
    },
    roundTripMs,
  );

  b.case(
    "OR2",
    async () => {
      const previous = await storedPrice();
      const price = 4_300_000_000n;
      const dstFrom = await dst.nextBlock();

      const { timestamp } = await publish(price);
      expect(timestamp).toBeGreaterThan(previous.timestamp);

      await waitForContractEvent(receiver, "PriceUpdated", dstFrom, (log) => log.args.price === price, eventWaitMs);
      const stored = await priceStored(price);
      expect(stored.timestamp).toBe(timestamp);
    },
    roundTripMs,
  );

  b.case(
    "OR3",
    async () => {
      const first = 4_400_000_000n;
      const second = 4_500_000_000n;
      const twice = await src.deployFixture(FILE, "OraclePublishTwice");
      const previous = await storedPrice();
      const srcFrom = await src.nextBlock();

      // Both publishes land in one transaction, hence one block.timestamp: the second one can never
      // be strictly newer than the first once the first is stored.
      const receipt = await src.write(twice, "publishTwice", [await relay.getAddress(), first, second]);
      const published = logsOf(receipt, relay, "PricePublished");
      expect(published).toHaveLength(2);
      const [a, c] = published.map((p) => ({ timestamp: p.args.timestamp as bigint, messageId: p.args.messageId as bigint }));
      expect(c!.timestamp).toBe(a!.timestamp);
      expect(a!.timestamp).toBeGreaterThan(previous.timestamp);

      const firstReply = await waitForContractEvent(relay, "ResponseObserved", srcFrom, (log) => log.args.messageId === a!.messageId, eventWaitMs);
      const secondReply = await waitForContractEvent(relay, "ResponseObserved", srcFrom, (log) => log.args.messageId === c!.messageId, eventWaitMs);
      expect(firstReply.args.status).toBe(ReplyStatus.SUCCESS);
      expect(secondReply.args.status, "the stale price must be answered with an application error").toBe(
        ReplyStatus.APPLICATION_ERROR,
      );

      const stored = await priceStored(first);
      expect(stored.timestamp).toBe(a!.timestamp);
      expect(stored.price).not.toBe(second);
    },
    TX_CONFIRM_OVERHEAD_MS + roundTripMs,
  );

  b.case(
    "OR4",
    async () => {
      const price = 7_700_000_000n;
      const dstFrom = await dst.nextBlock();

      const { timestamp } = await publish(price);
      await waitForContractEvent(receiver, "PriceUpdated", dstFrom, (log) => log.args.price === price, eventWaitMs);
      const stored = await priceStored(price);
      expect(stored.timestamp).toBe(timestamp);

      // As the ClprService, by eth_call: no state change, exactly the call a delivered message makes.
      const relayBytes = addressBytes(await relay.getAddress());
      const deliver = (ts: bigint) => callAsService(dst, receiver, "onClprMessage", [channel.id, relayBytes, pricePayload(1n, ts)]);
      for (const stale of [timestamp, timestamp - 1n]) {
        const revert = await revertOf(deliver(stale));
        expect(revert.name).toBe("StalePrice");
        expect(revert.args?.[0]).toBe(stale);
        expect(revert.args?.[1]).toBe(timestamp);
      }
      expect(await deliver(timestamp + 1n), "a strictly newer timestamp is accepted").toBe("0x");
    },
    roundTripMs,
  );
});
