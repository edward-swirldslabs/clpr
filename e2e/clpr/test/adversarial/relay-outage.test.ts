/**
 * CLPR relay outage (docs/test-catalog/clpr/adversarial/relay-outage.md): the relay that submits
 * bundles to the destination on the `adversarial-2` channel is scaled to zero while the source sends,
 * and back. Each binding sends between recording applications of its own (helpers/recorder-apps.ts),
 * and reaches the relay by the channel, through the wiring tables (helpers/channel-relays.ts).
 *
 * The cases build on each other, in order: QR2 re-reads the batch QR1 sent, and QR4 re-checks it.
 *
 * The channel must be one setup wired: a relay syncs only the channels its Helm config lists, so
 * nothing sent on a channel opened at test time is ever delivered.
 */

import { afterAll, beforeAll, expect } from "vitest";
import { bindCases } from "#shared/catalog/runtime.js";
import { scanForNewRejection, snapshotLogCursors } from "#shared/wait-for-response.js";
import { SETUP_TIMEOUT_MS } from "../helpers/app-harness.js";
import { relayInto, relaysInto, withRelaysDown, type RelayControl, type RelayReplicaState } from "../helpers/channel-relays.js";
import { ConnectionStatus, ReplyStatus } from "../helpers/connection-lifecycle.js";
import { RecorderApps, runToken, type DeliveryState } from "../helpers/recorder-apps.js";
import { loadRoleHandles, type ClprEndpoint, type ClprEvmFacet } from "../helpers/role-handles.js";

const EVENT_WAIT_TIMEOUT_MS = 90_000;
const OUTAGE_OBSERVATION_MS = 15_000;
const DUPLICATE_OBSERVATION_MS = 20_000;
const OBSERVATION_POLL_INTERVAL_MS = 1_000;
const OBSERVATION_HEARTBEAT_MS = 5_000;
const RESTORE_TIMEOUT_MS = 180_000;
const QR1_MESSAGE_COUNT = 5;

interface SentMessage {
  id: bigint;
  payload: string;
}

function expectReadyAtOne(relay: RelayReplicaState, when: string): void {
  expect(relay.desired, `the destination's relay must be configured at one replica ${when}`).toBe(1);
  expect(relay.ready, `the destination's relay must be ready ${when}`).toBe(1);
  expect(relay.available, `the destination's relay must be available ${when}`).toBe(1);
  expect(relay.updated, `the destination's relay must be fully updated ${when}`).toBe(1);
  expect(relay.unavailable).toBe(0);
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

bindCases("clpr/relay-outage", (b) => {
  let apps: RecorderApps;
  let relay: RelayControl | undefined;
  /** Every relay into the destination: any of them delivers any channel's bundles (relaysInto). */
  let relays: RelayControl[] = [];
  let destination: ClprEvmFacet;
  let qr1Before: DeliveryState;
  let qr1After: DeliveryState;
  let qr1Messages: SentMessage[] = [];
  let qr1MinMessageId = 0n;
  let qr1DestinationFromBlock = 0;
  let deliveriesBeforeQr1 = 0n;

  const readState = (minMessageId: bigint) => apps.state({ minMessageId });

  /** Poll for `durationMs`: what `check` asserts must hold at every poll, and no hard rejection may be logged. */
  async function holdFor(durationMs: number, label: string, check: (current: DeliveryState) => void, minMessageId: bigint): Promise<void> {
    const startedAt = Date.now();
    const deadline = startedAt + durationMs;
    const rejectionCursors = snapshotLogCursors();
    let nextHeartbeatAt = startedAt + OBSERVATION_HEARTBEAT_MS;
    let polls = 0;
    while (Date.now() < deadline) {
      check(await readState(minMessageId));
      polls++;
      const rejection = scanForNewRejection(rejectionCursors);
      if (rejection) throw new Error(`[relay-outage] ${label}: hard rejection observed: ${rejection}`);
      if (Date.now() >= nextHeartbeatAt) {
        console.log(`[relay-outage] ${label}: unchanged after ${polls} polls, ${Math.round((Date.now() - startedAt) / 1000)}s elapsed`);
        nextHeartbeatAt = Date.now() + OBSERVATION_HEARTBEAT_MS;
      }
      const remainingMs = deadline - Date.now();
      if (remainingMs > 0) await sleep(Math.min(OBSERVATION_POLL_INTERVAL_MS, remainingMs));
    }
  }

  /** Nothing is delivered or answered for `durationMs`, and both ledgers stay ACTIVE. */
  const assertNoDeliveryForWindow = (baseline: DeliveryState, minMessageId: bigint, durationMs: number, label: string) =>
    holdFor(
      durationMs,
      label,
      (current) => {
        expect(current.destinationDeliveryCount, `${label}: destination delivery changed during the observation window`).toBe(
          baseline.destinationDeliveryCount,
        );
        expect(current.sourceResponseCount, `${label}: source response changed during the observation window`).toBe(
          baseline.sourceResponseCount,
        );
        expect(
          current.destinationReceivedMessageId,
          `${label}: destination receive cursor advanced during the observation window`,
        ).toBe(baseline.destinationReceivedMessageId);
        expect(current.sourceConnectionStatus).toBe(ConnectionStatus.ACTIVE);
        expect(current.destinationConnectionStatus).toBe(ConnectionStatus.ACTIVE);
      },
      minMessageId,
    );

  /** The counts and both cursors stay exactly at `expected` for `durationMs`, and both ledgers stay ACTIVE. */
  const assertCountsRemainStable = (expected: DeliveryState, minMessageId: bigint, durationMs: number) =>
    holdFor(
      durationMs,
      "duplicate guard",
      (current) => {
        expect(current.destinationDeliveryCount).toBe(expected.destinationDeliveryCount);
        expect(current.sourceResponseCount).toBe(expected.sourceResponseCount);
        expect(current.destinationReceivedMessageId).toBe(expected.destinationReceivedMessageId);
        expect(current.sourceReceivedMessageId).toBe(expected.sourceReceivedMessageId);
        expect(current.sourceConnectionStatus).toBe(ConnectionStatus.ACTIVE);
        expect(current.destinationConnectionStatus).toBe(ConnectionStatus.ACTIVE);
      },
      minMessageId,
    );

  /** The destination recorded exactly `messages`, on the channel, at the indexes from `firstDeliveryIndex`. */
  async function assertDeliveredSet(messages: SentMessage[], firstDeliveryIndex: bigint): Promise<void> {
    const payloadToId = new Map(messages.map((message) => [message.payload, message.id]));
    const delivered = await apps.deliveries(firstDeliveryIndex, messages.length);
    const deliveredIds = delivered.map((call, i) => {
      expect(call.channelId.toLowerCase()).toBe(apps.channel.id);
      const id = payloadToId.get(call.payload);
      expect(id, `unexpected delivered payload at destination index ${firstDeliveryIndex + BigInt(i)}`).toBeDefined();
      return id as bigint;
    });
    expect(deliveredIds.map(String).sort(), "delivered message-id set must equal the sent set").toEqual(
      messages.map((message) => String(message.id)).sort(),
    );
  }

  /** Every one of `messages` has a SUCCESS reply at the source. */
  async function assertSuccessfulResponses(messages: SentMessage[]): Promise<void> {
    const wanted = new Set(messages.map((message) => message.id.toString()));
    const observed = new Set<string>();
    for (const reply of await apps.replies()) {
      const id = reply.messageId.toString();
      if (!wanted.has(id)) continue;
      expect(reply.status, `response ${id} must be SUCCESS`).toBe(ReplyStatus.SUCCESS);
      observed.add(id);
    }
    expect([...observed].sort()).toEqual([...wanted].sort());
  }

  /** The destination dispatched exactly `messages` on the channel from `fromBlock` on, each with SUCCESS. */
  async function assertDispatchedMessageIds(messages: SentMessage[], fromBlock: number): Promise<void> {
    const wanted = new Set(messages.map((message) => message.id.toString()));
    const matching = (await apps.dispatches(fromBlock)).filter((d) => wanted.has(d.messageId.toString()));
    expect(
      matching.map((d) => d.messageId.toString()).sort(),
      "destination MessageDispatched ids must equal the sent set",
    ).toEqual([...wanted].sort());
    for (const d of matching) expect(d.status, `destination message ${d.messageId} must be SUCCESS`).toBe(ReplyStatus.SUCCESS);
  }

  beforeAll(async () => {
    const h = await loadRoleHandles<{ source: ClprEndpoint; destination: ClprEndpoint }>(b);
    relay = relayInto(h.destination, h.source, "adversarial-2");
    relays = relaysInto(h.destination);
    for (const r of relays) {
      await r.waitReady();
      expectReadyAtOne(r.replicas(), `before the outage suite (${r.release})`);
    }

    const source = b.facet<ClprEvmFacet>("source", "evm");
    destination = b.facet<ClprEvmFacet>("destination", "evm");
    apps = await RecorderApps.deploy(source, destination, h.source.channel(h.destination, "adversarial-2"));

    const initial = await readState(0n);
    expect(initial.sourceConnectionStatus).toBe(ConnectionStatus.ACTIVE);
    expect(initial.destinationConnectionStatus).toBe(ConnectionStatus.ACTIVE);

    // A health round trip, before the relay is touched.
    const from = await apps.counts();
    await apps.arm("PONG:relay-outage:health");
    const healthMessageId = await apps.send("PING:relay-outage:health");
    await apps.waitForDeliveries(from.deliveries + 1n, EVENT_WAIT_TIMEOUT_MS, "relay-outage health delivery");
    const reply = await apps.waitReplied(healthMessageId, from.replies, "relay-outage health response", EVENT_WAIT_TIMEOUT_MS);
    expect(reply.status, "health response must be SUCCESS").toBe(ReplyStatus.SUCCESS);
    console.log("[relay-outage] relay and dedicated channel passed the health gate");
  }, SETUP_TIMEOUT_MS);

  afterAll(async () => {
    const failures: string[] = [];
    for (const r of relays) {
      try {
        await r.scale(1);
        await r.waitReady();
        expectReadyAtOne(r.replicas(), `after the outage suite (${r.release})`);
      } catch (err) {
        failures.push(`${r.release}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    if (failures.length) throw new Error(`Failed to restore the destination's relays: ${failures.join("; ")}`);
    if (relays.length) console.log("[relay-outage] afterAll backstop verified every relay into the destination ready");
  }, RESTORE_TIMEOUT_MS);

  b.case(
    "QR1",
    async () => {
      qr1MinMessageId = (await readState(0n)).sourceNextMessageId;
      qr1Before = await readState(qr1MinMessageId);
      qr1DestinationFromBlock = await destination.nextBlock();
      const from = await apps.counts();
      deliveriesBeforeQr1 = from.deliveries;
      const token = runToken();

      await withRelaysDown(relays, async () => {
        const sent: SentMessage[] = [];
        for (let index = 0; index < QR1_MESSAGE_COUNT; index++) {
          const payload = `PING:relay-outage:${token}:${index}`;
          sent.push({ id: await apps.send(payload), payload });
        }
        expect(new Set(sent.map((message) => message.id.toString())).size).toBe(QR1_MESSAGE_COUNT);
        expect(sent[0].id, "first queued DATA id must match the pre-outage cursor").toBe(qr1MinMessageId);
        qr1Messages = sent;
        await assertNoDeliveryForWindow(qr1Before, qr1MinMessageId, OUTAGE_OBSERVATION_MS, "QR1 outage window");
      });

      await apps.waitForDeliveries(
        from.deliveries + BigInt(QR1_MESSAGE_COUNT),
        EVENT_WAIT_TIMEOUT_MS,
        "QR1 destination deliveries after restore",
      );
      await apps.waitForReplies(from.replies + BigInt(QR1_MESSAGE_COUNT), EVENT_WAIT_TIMEOUT_MS, "QR1 source responses after restore");

      qr1After = await readState(qr1MinMessageId);
      expect(qr1After.destinationDeliveryCount - qr1Before.destinationDeliveryCount).toBe(BigInt(QR1_MESSAGE_COUNT));
      expect(qr1After.sourceResponseCount - qr1Before.sourceResponseCount).toBe(BigInt(QR1_MESSAGE_COUNT));
      expect(qr1After.destinationReceivedMessageId - qr1Before.destinationReceivedMessageId).toBe(BigInt(QR1_MESSAGE_COUNT));
      expect(qr1After.sourceConnectionStatus).toBe(ConnectionStatus.ACTIVE);
      expect(qr1After.destinationConnectionStatus).toBe(ConnectionStatus.ACTIVE);
      await assertDeliveredSet(qr1Messages, deliveriesBeforeQr1);
      await assertDispatchedMessageIds(qr1Messages, qr1DestinationFromBlock);
      await assertSuccessfulResponses(qr1Messages);
    },
    420_000,
  );

  b.case(
    "QR2",
    async () => {
      expect(qr1Messages).toHaveLength(QR1_MESSAGE_COUNT);
      await assertCountsRemainStable(qr1After, qr1MinMessageId, DUPLICATE_OBSERVATION_MS);
      const afterWindow = await readState(qr1MinMessageId);
      expect(afterWindow.destinationDeliveryCount - qr1Before.destinationDeliveryCount).toBe(BigInt(QR1_MESSAGE_COUNT));
      await assertDispatchedMessageIds(qr1Messages, qr1DestinationFromBlock);
    },
    DUPLICATE_OBSERVATION_MS + 30_000,
  );

  b.case(
    "QR4",
    async () => {
      // QR4 carries traffic after QR1's outage, and re-checks its batch: without that batch it would pass as a plain round trip.
      expect(qr1Messages, "QR1's batch on this binding").toHaveLength(QR1_MESSAGE_COUNT);
      const before = await readState(qr1MinMessageId);
      const from = await apps.counts();
      const messageId = await apps.send(`PING:relay-outage:recovery:${runToken()}`);

      await apps.waitForDeliveries(from.deliveries + 1n, EVENT_WAIT_TIMEOUT_MS, "QR4 destination delivery");
      const reply = await apps.waitReplied(messageId, from.replies, "QR4 source response", EVENT_WAIT_TIMEOUT_MS);
      const after = await readState(qr1MinMessageId);
      expect(after.destinationDeliveryCount - before.destinationDeliveryCount).toBe(1n);
      expect(after.sourceResponseCount - before.sourceResponseCount).toBe(1n);
      expect(after.destinationReceivedMessageId - before.destinationReceivedMessageId).toBe(1n);
      expect(after.sourceConnectionStatus).toBe(ConnectionStatus.ACTIVE);
      expect(after.destinationConnectionStatus).toBe(ConnectionStatus.ACTIVE);

      expect(reply.messageId).toBe(messageId);
      expect(reply.status, "QR4 response status must be SUCCESS").toBe(ReplyStatus.SUCCESS);
      await assertDeliveredSet(qr1Messages, deliveriesBeforeQr1);
      await assertDispatchedMessageIds(qr1Messages, qr1DestinationFromBlock);
      await assertSuccessfulResponses(qr1Messages);
    },
    2 * EVENT_WAIT_TIMEOUT_MS + 30_000,
  );
});
