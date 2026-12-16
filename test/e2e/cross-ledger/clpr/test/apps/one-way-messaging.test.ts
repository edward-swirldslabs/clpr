/**
 * CLPR one-way messaging (docs/test-catalog/clpr/apps/one-way-messaging.md): a SimpleMessageSender on
 * the source sends through its CLPR service to a SimpleMessageReceiver on the destination, which stores
 * the message and replies with empty bytes. The sender has no onClprResponse, so the SUCCESS reply is
 * acknowledged and dropped. Each binding of a source and a destination deploys its own sender and
 * receiver (fixtures/contracts/src/OneWayMessaging.sol) on the pair's main channel; OW4, bound to a
 * destination alone, deploys a receiver of its own.
 */

import { beforeAll, expect } from "vitest";
import { bindCases } from "#shared/catalog/runtime.js";
import {
  deliveryWaitMs,
  roundTripTimeoutMs,
  SETUP_TIMEOUT_MS,
  addressBytes,
  pollUntil,
  revertOf,
  sameAddress,
  utf8Hex,
  waitForContractEvent,
} from "../helpers/app-harness.js";
import { callAsService, unusedChannelId, type Contract } from "../helpers/apps.js";
import { loadRoleHandles, type Channel, type ClprEndpoint, type ClprEvmFacet } from "../helpers/role-handles.js";

const FILE = "OneWayMessaging";

bindCases("clpr/one-way-messaging", (b) => {
  // Waits for messages between the binding's networks: as long as the slowest of them takes to deliver.
  const eventWaitMs = deliveryWaitMs(...Object.values(b.roles));
  const roundTripMs = roundTripTimeoutMs(...Object.values(b.roles));
  let dst: ClprEvmFacet;
  // A binding with a source: the pair's main channel, and the sender and receiver deployed for it.
  let src: ClprEvmFacet;
  let channel: Channel;
  let receiver: Contract;
  let sender: Contract;
  let senderAddress: string;

  beforeAll(async () => {
    const h = await loadRoleHandles<{ source?: ClprEndpoint; destination: ClprEndpoint }>(b);
    dst = b.facet<ClprEvmFacet>("destination", "evm");
    if (!h.source) return;
    src = b.facet<ClprEvmFacet>("source", "evm");
    channel = h.source.channel(h.destination);
    receiver = await dst.deployFixture(FILE, "SimpleMessageReceiver", [dst.serviceAddress]);
    sender = await src.deployFixture(FILE, "SimpleMessageSender", [
      src.serviceAddress,
      channel.id,
      channel.connectorId,
      addressBytes(await receiver.getAddress()),
    ]);
    senderAddress = await sender.getAddress();
  }, SETUP_TIMEOUT_MS);

  async function sendAndAwaitDelivery(payload: string, expectedCount: bigint): Promise<void> {
    const fromBlock = await dst.nextBlock();
    await src.write(sender, "sendMessage", [payload]);
    await waitForContractEvent(receiver, "MessageReceived", fromBlock, (log) => log.args.messageData === payload, eventWaitMs);
    // A read can trail the receipt that emitted the event.
    await pollUntil(
      `${dst.network} receiver messageCount >= ${expectedCount}`,
      () => receiver.messageCount() as Promise<bigint>,
      (count) => count >= expectedCount,
      eventWaitMs,
    );
  }

  b.case(
    "OW1",
    async () => {
      const before = (await receiver.messageCount()) as bigint;
      const payload = utf8Hex(`one-way hello ${b.tag} ${Date.now()}`);

      await sendAndAwaitDelivery(payload, before + 1n);

      const stored = await receiver.getMessage(before);
      expect(stored.connectionId).toBe(channel.id);
      expect(sameAddress(stored.sender, senderAddress), `stored sender ${stored.sender} != ${senderAddress}`).toBe(true);
      expect(stored.messageData).toBe(payload);
      expect(stored.timestamp).toBeGreaterThan(0n);

      const latest = await receiver.getLatestMessage();
      expect(latest.messageData).toBe(payload);
      expect(await receiver.messageCount()).toBe(before + 1n);
    },
    roundTripMs,
  );

  b.case(
    "OW2",
    async () => {
      const before = (await receiver.messageCount()) as bigint;
      const first = utf8Hex(`one-way first ${b.tag} ${Date.now()}`);
      const second = utf8Hex(`one-way second ${b.tag} ${Date.now()}`);

      await sendAndAwaitDelivery(first, before + 1n);
      await sendAndAwaitDelivery(second, before + 2n);

      expect((await receiver.getMessage(before)).messageData).toBe(first);
      expect((await receiver.getMessage(before + 1n)).messageData).toBe(second);
      expect((await receiver.getLatestMessage()).messageData).toBe(second);
    },
    2 * roundTripMs,
  );

  b.case(
    "OW3",
    async () => {
      const service = src.clprService();
      const depth = async (): Promise<bigint> => (await service.getQueueDepth.staticCall(channel.id)).queueDepth as bigint;
      const before = await depth();
      const beforeCount = (await receiver.messageCount()) as bigint;

      await sendAndAwaitDelivery(utf8Hex(`one-way ack ${b.tag} ${Date.now()}`), beforeCount + 1n);

      // The message leaves the outbound queue only once the peer's reply/ack has been processed.
      await pollUntil(`${src.network} outbound queue back to its pre-send depth`, depth, (d) => d <= before, eventWaitMs);
    },
    2 * roundTripMs,
  );

  b.case(
    "OW4",
    async () => {
      // A receiver of the case's own: it has stored nothing, so its first index is already past the end.
      const fresh = await dst.deployFixture(FILE, "SimpleMessageReceiver", [dst.serviceAddress]);
      const reply = await callAsService(dst, fresh, "onClprMessage", [unusedChannelId(), "0x", utf8Hex("one-way probe")]);
      expect(reply).toBe("0x");

      const count = (await fresh.messageCount()) as bigint;
      expect((await revertOf(fresh.getMessage.staticCall(count))).name).toBe("IndexOutOfBounds");
      expect((await revertOf(fresh.getLatestMessage.staticCall())).name).toBe("NoMessages");
    },
    SETUP_TIMEOUT_MS,
  );
});
