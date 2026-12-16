/**
 * CLPR bundle-prefix backlog (docs/test-catalog/clpr/adversarial/bundle-prefix-backlog.md).
 *
 * A bundle doesn't have to carry the sender's whole queue: it is capped by maxMessagesPerBundle and
 * maxSyncBytes, and by the relay's own per-bundle batch, while a queue can hold far more. Whenever the
 * backlog exceeds one bundle, each bundle is a PREFIX of the sender's queue.
 *
 * Each binding builds a backlog larger than maxMessagesPerBundle on the `backlog` channel, between
 * recording applications of its own (helpers/recorder-apps.ts), while every relay that submits to the
 * destination is down (helpers/channel-relays.ts, relaysInto). It then restores them and
 * asserts every message is delivered exactly once and answered. If the destination ClprService
 * refuses prefix bundles, its receivedMessageId never advances and the drain wait times out.
 *
 * Env overrides:
 *   BUNDLE_PREFIX_BACKLOG_SIZE      messages to queue (default 120, must exceed maxMessagesPerBundle)
 *   BUNDLE_PREFIX_DRAIN_TIMEOUT_MS  drain wait after relay restore (default 300000)
 */

import { afterAll, beforeAll, expect } from "vitest";
import { DEFAULT_PEER_THROTTLES } from "#clpr/qbft-config-proof.js";
import { bindCases } from "#shared/catalog/runtime.js";
import { SETUP_TIMEOUT_MS } from "../helpers/app-harness.js";
import { BurstSender, tallyErrors } from "../helpers/burst-sender.js";
import { relaysInto, withRelaysDown, type RelayControl } from "../helpers/channel-relays.js";
import { ConnectionStatus } from "../helpers/connection-lifecycle.js";
import { RecorderApps, runToken } from "../helpers/recorder-apps.js";
import { loadRoleHandles, type ClprEndpoint, type ClprEvmFacet } from "../helpers/role-handles.js";

const BACKLOG_SIZE = Number(process.env.BUNDLE_PREFIX_BACKLOG_SIZE ?? 120);
const DRAIN_TIMEOUT_MS = Number(process.env.BUNDLE_PREFIX_DRAIN_TIMEOUT_MS ?? 300_000);

bindCases("clpr/bundle-prefix-backlog", (b) => {
  let apps: RecorderApps;
  let source: ClprEvmFacet;
  /** Every relay into the destination: any of them delivers any channel's bundles (relaysInto). */
  let relays: RelayControl[] = [];

  beforeAll(async () => {
    const h = await loadRoleHandles<{ source: ClprEndpoint; destination: ClprEndpoint }>(b);
    source = b.facet<ClprEvmFacet>("source", "evm");
    const destination = b.facet<ClprEvmFacet>("destination", "evm");
    relays = relaysInto(h.destination);
    apps = await RecorderApps.deploy(source, destination, h.source.channel(h.destination, "backlog"));

    const initial = await apps.state();
    expect(initial.sourceConnectionStatus).toBe(ConnectionStatus.ACTIVE);
    expect(initial.destinationConnectionStatus).toBe(ConnectionStatus.ACTIVE);
    expect(
      initial.sourceNextMessageId - initial.sourceAckedMessageId - 1n,
      "the backlog channel must start with an empty queue (re-run on a fresh environment)",
    ).toBe(0n);

    await apps.arm("PONG:bundle-prefix-backlog");
  }, SETUP_TIMEOUT_MS);

  afterAll(async () => {
    for (const r of relays) {
      await r.scale(1);
      await r.waitReady();
    }
  }, SETUP_TIMEOUT_MS);

  b.case(
    "BP1",
    async () => {
      expect(BACKLOG_SIZE, "backlog must exceed maxMessagesPerBundle so no single bundle can carry the queue").toBeGreaterThan(
        DEFAULT_PEER_THROTTLES.maxMessagesPerBundle,
      );
      const sender = await BurstSender.fund(source, await b.recipient("BP1", "source"));
      const before = await apps.state();
      const from = await apps.counts();
      const prefix = `PING:bundle-prefix-backlog:${runToken()}:`;

      await withRelaysDown(relays, async () => {
        // One sender, consecutive nonces: the sends go out together and mine in a few blocks.
        const outcomes = await apps.sendAll(
          sender,
          Array.from({ length: BACKLOG_SIZE }, (_, index) => `${prefix}${index}`),
        );
        const queued = outcomes.filter((o) => o.ok).length;
        console.log(`[bundle-prefix-backlog] queued ${queued}/${BACKLOG_SIZE} with relay down. Errors: ${tallyErrors(outcomes)}`);
        expect(queued, "every send must be queued at the source").toBe(BACKLOG_SIZE);

        const backlog = await apps.state();
        expect(backlog.destinationReceivedMessageId).toBe(before.destinationReceivedMessageId);
        expect(backlog.sourceNextMessageId - backlog.sourceAckedMessageId - 1n).toBeGreaterThan(
          BigInt(DEFAULT_PEER_THROTTLES.maxMessagesPerBundle),
        );
      });

      console.log(`[bundle-prefix-backlog] relay restored; waiting up to ${DRAIN_TIMEOUT_MS / 1000}s to drain`);
      await apps.waitForDeliveries(from.deliveries + BigInt(BACKLOG_SIZE), DRAIN_TIMEOUT_MS, "bundle-prefix backlog deliveries");
      await apps.waitForReplies(from.replies + BigInt(BACKLOG_SIZE), DRAIN_TIMEOUT_MS, "bundle-prefix backlog responses");

      const after = await apps.state();
      expect(after.destinationDeliveryCount - before.destinationDeliveryCount).toBe(BigInt(BACKLOG_SIZE));
      expect(after.sourceResponseCount - before.sourceResponseCount).toBe(BigInt(BACKLOG_SIZE));
      expect(after.destinationReceivedMessageId - before.destinationReceivedMessageId).toBe(BigInt(BACKLOG_SIZE));
      expect(after.sourceConnectionStatus).toBe(ConnectionStatus.ACTIVE);
      expect(after.destinationConnectionStatus).toBe(ConnectionStatus.ACTIVE);

      const delivered = new Set<string>();
      for (const { payload } of await apps.deliveries(from.deliveries, BACKLOG_SIZE)) {
        expect(payload.startsWith(prefix)).toBe(true);
        delivered.add(payload);
      }
      expect(delivered.size, "each queued message delivered exactly once").toBe(BACKLOG_SIZE);
    },
    DRAIN_TIMEOUT_MS * 2 + 300_000,
  );
});
