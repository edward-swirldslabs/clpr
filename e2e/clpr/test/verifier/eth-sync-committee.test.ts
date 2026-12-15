/**
 * CLPR proofs of an Ethereum endpoint across its sync committees (docs/test-catalog/clpr/verifier/eth-sync-committee.md):
 * a delivery after the destination's committee window moved on, a catch-up across several periods after the
 * channel's relays were down, and a delivery signed without the whole committee. Each binding drives its pair's
 * ping-pong applications (helpers/pingpong-apps.ts), so it shares only the channel with other suites.
 */

import { beforeAll, expect } from "vitest";
import { bindCases } from "#shared/catalog/runtime.js";
import { deliveryWaitMs, pollUntil, SETUP_TIMEOUT_MS, TX_CONFIRM_OVERHEAD_MS } from "../helpers/app-harness.js";
import { relaysOfChannel, withRelaysDown } from "../helpers/channel-relays.js";
import { MAIN_CHANNEL } from "../helpers/channels.js";
import type { SentMessage } from "../helpers/pingpong-apps.js";
import {
  loadRoleHandles,
  type BeaconFacet,
  type ClprEndpoint,
  type PingPong,
  type SyncCommitteeView,
} from "../helpers/role-handles.js";
import { anchorPeriod, type Participation } from "../helpers/eth-sync-committee.js";

/**
 * The longest sync-committee period the cases wait through. eth1's is 128 s: 64 slots of 2 s (shared/charts/eth),
 * with room for a devnet that misses slots. Bounds the case timeouts, which are fixed before the beacon API can be read.
 */
const MAX_PERIOD_MS = 300_000;
/** The periods past the destination's window start that make a delivery need one rotation (SC1) or two (SC2). */
const PERIODS_FOR_ONE_ROTATION = 2n;
const PERIODS_FOR_TWO_ROTATIONS = 3n;
/** The longest the source's finalized checkpoint takes to advance `periods` periods: those, plus finality's lag. */
const finalityWaitMs = (periods: bigint): number => (Number(periods) + 1) * MAX_PERIOD_MS;
/** How long the destination's state can lag the reply the source saw: a few Hiero blocks reach the block stream. */
const ANCHOR_READ_MS = 60_000;

bindCases("clpr/eth-sync-committee", (b) => {
  let h: { source: ClprEndpoint; destination: ClprEndpoint };
  let pp: PingPong;
  let committees: SyncCommitteeView;
  const payload = (label: string) => `PING:${b.tag}:${label}:${Date.now()}`;
  const roundTripMs = deliveryWaitMs(b.roles.source, b.roles.destination);
  const caseRoundTripMs = 2 * TX_CONFIRM_OVERHEAD_MS + deliveryWaitMs(b.roles.source) + roundTripMs;

  beforeAll(async () => {
    h = await loadRoleHandles<{ source: ClprEndpoint; destination: ClprEndpoint }>(b);
    pp = await h.source.pingPong(h.destination);
    committees = b.facet<BeaconFacet>("source", "beacon").syncCommittees;
  }, SETUP_TIMEOUT_MS);

  /** Send a ping from the source and wait for its delivery and its reply. */
  async function roundTrip(label: string): Promise<void> {
    const ping = payload(label);
    const pong = await pp.remote.replyTo(ping);
    await expectRoundTrip(await pp.local.send(pp.remote, ping), ping, pong);
  }

  async function expectRoundTrip(sent: SentMessage, ping: string, pong: string): Promise<void> {
    expect(await sent.delivered()).toEqual({ channelId: pp.channelId, payload: ping });
    expect(await sent.reply()).toEqual({ channelId: pp.channelId, status: "SUCCESS", payload: pong });
  }

  /** The period the destination's trust anchor for the source starts at, once it holds one. */
  const anchorPeriodOf = (read: () => Promise<string | undefined>): Promise<bigint> =>
    pollUntil(`${b.roles.destination}'s trust anchor for ${b.roles.source}`, read, (id) => id !== undefined, ANCHOR_READ_MS).then((id) =>
      anchorPeriod(id!),
    );

  // SC1: once the source finalizes two periods past the destination's trusted window, a message still gets through,
  // its bundle carrying one rotation, and the destination's trust anchor moves forward.
  b.case(
    "SC1",
    async () => {
      const anchorIdRead = h.destination.peerTrustAnchorIdOf(h.source);
      await roundTrip("SC1-before");
      const before = await anchorPeriodOf(anchorIdRead);

      await committees.waitForFinalizedPeriod(before + PERIODS_FOR_ONE_ROTATION, finalityWaitMs(PERIODS_FOR_ONE_ROTATION));
      await roundTrip("SC1-after");

      const after = await pollUntil(`${b.roles.destination}'s trust anchor to advance past period ${before}`, () => anchorPeriodOf(anchorIdRead), (p) => p > before, ANCHOR_READ_MS);
      expect(after, "the trust anchor must have rotated to a later period").toBeGreaterThan(before);
    },
    2 * caseRoundTripMs + finalityWaitMs(PERIODS_FOR_ONE_ROTATION) + 2 * ANCHOR_READ_MS,
  );

  // SC2: a message sent while the channel's relays are down for three periods is delivered once they return, one
  // catch-up bundle rotating the destination's trust anchor across at least two periods.
  b.case(
    "SC2",
    async () => {
      const anchorIdRead = h.destination.peerTrustAnchorIdOf(h.source);
      await roundTrip("SC2-before");
      const before = await anchorPeriodOf(anchorIdRead);

      const ping = payload("SC2-outage");
      const pong = await pp.remote.replyTo(ping);
      const sent = await withRelaysDown(relaysOfChannel(h.source, h.destination, MAIN_CHANNEL), async () => {
        const sentDuringOutage = await pp.local.send(pp.remote, ping);
        await committees.waitForFinalizedPeriod(before + PERIODS_FOR_TWO_ROTATIONS, finalityWaitMs(PERIODS_FOR_TWO_ROTATIONS));
        return sentDuringOutage;
      });
      await expectRoundTrip(sent, ping, pong);

      const after = await pollUntil(
        `${b.roles.destination}'s trust anchor to advance two periods past ${before}`,
        () => anchorPeriodOf(anchorIdRead),
        (p) => p >= before + 2n,
        ANCHOR_READ_MS,
      );
      expect(after, "one catch-up must have rotated the trust anchor across at least two periods").toBeGreaterThanOrEqual(before + 2n);
    },
    2 * caseRoundTripMs + finalityWaitMs(PERIODS_FOR_TWO_ROTATIONS) + 2 * ANCHOR_READ_MS + SETUP_TIMEOUT_MS,
  );

  // SC3: a message is delivered when the sync aggregate proving it lacks some of the committee (offline validators).
  b.case(
    "SC3",
    async () => {
      expectPartial(await committees.participation(), "before the send");
      await roundTrip("SC3");
      expectPartial(await committees.participation(), "after the reply");
    },
    caseRoundTripMs,
  );
});

/**
 * A sync aggregate some of the committee didn't sign, but enough to prove a header: offline members never sign,
 * so every aggregate of its period lacks them too.
 */
function expectPartial(p: Participation, when: string): void {
  expect(p.signers, `the newest sync aggregate ${when} (period ${p.period}) must lack some of the committee`).toBeLessThan(p.committeeSize);
  expect(3 * p.signers, `the newest sync aggregate ${when} (period ${p.period}) must hold two thirds of the committee`).toBeGreaterThanOrEqual(
    2 * p.committeeSize,
  );
}
