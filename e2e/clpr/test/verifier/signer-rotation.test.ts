/**
 * Signer rotation (docs/test-catalog/clpr/verifier/signer-rotation.md): the source changes the set that
 * signs its proofs, and the destination's trust anchor for the channel must follow it. The cases are
 * chain-agnostic: they require `signers:rotatable` and use only the source's handle (signer-rotation.ts).
 *
 *   VR1 — one rotation, then a round trip: the anchor commits to the new set at or after the change.
 *         invariant: inv-qbft-anchor-follows-rotation
 *   VR2 — two changes while the relays into the destination are down: one bundle proves both, and the anchor
 *         ends on the second set.
 *   VR3 — more rotations than one bundle proves, while the relays into the destination are down: the catch-up
 *         spans several bundles.
 *         invariant: inv-qbft-catch-up-chunks-by-hop-cap
 *   VR7 — a channel opened from a config proof taken before more rotations than one bundle proves: the
 *         new channel's first anchor is already behind, and its catch-up spans several bundles.
 *         invariant: inv-qbft-catch-up-chunks-by-hop-cap
 *   VR4 — one rotation and no message: a content-less bundle still moves the anchor.
 *         invariant: inv-qbft-rotation-without-messages
 *   VR6 — a change and its undo while the relays into the destination are down: the anchor stays on the starting
 *         set, and the bundles prove both changes or neither. Runs after VR4, from the anchor VR4 left caught up.
 *   VR5 — the bundle that proved one rotation, resubmitted after a second: the destination refuses it against the
 *         anchor it now holds, and the channel keeps working.
 *
 * A case binds only where the destination's verifier follows the source's set (`rotation:followed` on its
 * `out` leg), so each fails at the start when the source's handle can't follow the anchor the destination
 * holds. The destination is a Solidity ClprService or, for VR1 and VR4, Hiero's native service, seen through
 * its view (signer-rotation.ts).
 */

import { afterAll, beforeAll, beforeEach, expect } from "vitest";
import { bindCases } from "#shared/catalog/runtime.js";
import { EVENT_WAIT_TIMEOUT_MS, pollUntil, ROUND_TRIP_TIMEOUT_MS, rotationWaitMs, SETUP_TIMEOUT_MS } from "../helpers/app-harness.js";
import { loadRoleHandles, type ClprEndpoint, type ClprEvmFacet, type PingPong, type RotatableSigners } from "../helpers/role-handles.js";
import { MAIN_CHANNEL } from "../helpers/channels.js";
import { relayInto, relaysInto, withRelaysDown } from "../helpers/channel-relays.js";
import { pingPongOn } from "../helpers/channel-apps.js";
import { openFreshChannel } from "../helpers/wire-connection.js";
import { submitterOn } from "../helpers/adversarial-bundles.js";
import { expectClprRevert } from "../helpers/bundle-capture.js";
import { nativeRotationView, solidityRotationView, type Rotation, type RotationView, type TrustAnchor } from "../helpers/signer-rotation.js";

// A rotation-only bundle waits for the relay's next cycle toward the destination: a few seconds each, so
// the event budget leaves room for several.
const ANCHOR_TIMEOUT_MS = EVENT_WAIT_TIMEOUT_MS;
// restore() takes at most this many changes on any handle so far (QBFT adds back up to three of four validators).
const RESTORE_CHANGES = 3;
// VR3's and VR7's catch-up: more changes than one bundle proves, so the source's relay hop cap must be at
// most 1 (catalog/networks.ts relayHopCap; the production default is 25). At cap 1 a header-mode bundle
// proves 2 changes, so 3 is the fewest that shows a cut: bundles proving 2, then 1. The changes come from
// diverge(), not rotate(): a bundle skips a change the head undoes, so cycle steps that end one member from
// where they started catch up in one bundle.
const CATCH_UP_CHANGES = 3;
// VR2's changes: two, which one bundle proves whenever the relay's hop cap is at least 1.
const HOP_CHANGES = 2;
// What a QBFT verifier refuses a bundle from before its anchor with, before any replay check (clpr-smart-contracts
// QbftVerifierBase): its trusted set isn't the one the anchor commits to, or, were the set the same, its current
// header is no later than the anchor block.
const STALE_ANCHOR_ERRORS = ["WrongSetCommitment", "CurrentHeaderBehindWalk"];

bindCases("clpr/signer-rotation", (b) => {
  // vitest takes a case's timeout before the handle exists, so it comes from the source's network fact
  // (rotationLatencyMs), the same one its handle's timeoutMs is.
  const ROTATION_BUDGET_MS = rotationWaitMs(b.roles.source);
  let h: { source: ClprEndpoint; destination: ClprEndpoint };
  let signers: RotatableSigners;
  let pp: PingPong;
  let channelId: string;
  let view: RotationView;
  /** The destination's anchor when the case starts. */
  let before: TrustAnchor;
  const payload = (label: string) => `PING:${b.tag}:${label}:${Date.now()}`;
  const anchorAt = (rotation: Rotation, channel = channelId) =>
    pollUntil(`the anchor to reach position ${rotation.position}`, () => view.trustAnchor(channel), (a) => signers.positionOf(a.id) >= rotation.position, ANCHOR_TIMEOUT_MS);

  /** A message from the source's application on `on`, delivered and answered. */
  async function roundTrip(label: string, on: PingPong = pp): Promise<void> {
    const ping = payload(label);
    const pong = await on.remote.replyTo(ping);
    expect(await (await on.local.send(on.remote, ping)).reply()).toEqual({ channelId: on.channelId, status: "SUCCESS", payload: pong });
  }

  beforeAll(async () => {
    h = await loadRoleHandles(b);
    if (!h.source.signers) throw new Error(`${h.source.network} has no rotation handle`);
    signers = h.source.signers;
    pp = await h.source.pingPong(h.destination);
    channelId = pp.channelId;
    if (h.destination.service === "solidity") {
      view = solidityRotationView(b.facet<ClprEvmFacet>("destination", "evm"));
    } else {
      // Hiero shows the channel only through the writes it makes once the view exists: a round trip makes one.
      view = nativeRotationView();
      await roundTrip("view");
    }
  }, SETUP_TIMEOUT_MS + ROUND_TRIP_TIMEOUT_MS);

  // Not a case: return the source to its starting set, best effort, so later suites and a re-run on this
  // cluster see every signer again. Each case leaves the set changed.
  afterAll(async () => {
    try {
      await signers?.restore();
    } catch (e) {
      console.warn(`[signer-rotation] could not restore ${h.source.network}'s signers: ${(e as Error).message}`);
    }
  }, RESTORE_CHANGES * ROTATION_BUDGET_MS + SETUP_TIMEOUT_MS);

  beforeEach(async () => {
    await view.sync();
    before = await view.trustAnchor(channelId);
    if (!(await signers.anchor(before.anchor, before.id))) {
      throw new Error(
        `${h.source.network}'s rotations don't move the trust anchor ${h.destination.network} holds for channel ${channelId} ` +
          `(id ${before.id}): ${before.anchor.slice(0, 66)}…`,
      );
    }
  });

  /** The destination's anchor is at or after the rotation, and is what the source implies at that block. */
  async function expectAnchorFollows(rotation: Rotation, channel = channelId): Promise<void> {
    const after = await anchorAt(rotation, channel);
    // `before` is the main channel's anchor: the same source code hash any channel's anchor carries.
    expect(after.anchor, `the anchor with id ${after.id}`).toBe(await signers.anchor(before.anchor, after.id));
  }

  /**
   * Run `fn` with no bundle reaching the destination: every relay into it stopped, not just the channel's, as
   * any of them delivers any channel's bundles (relaysInto). Each is restored afterwards, whatever `fn` does.
   */
  function withNothingInto<T>(fn: () => Promise<T>): Promise<T> {
    return withRelaysDown(relaysInto(h.destination), fn);
  }

  /** The source's own relay builds its bundles: the cap the case plans for must be the one it runs with. */
  function expectRelayRunsCap(): void {
    const config = relayInto(h.source, h.destination, MAIN_CHANNEL).config();
    expect(signers.rotationsPerBundleUnder(config), "the rotations per bundle the source's relay runs with").toBe(signers.rotationsPerBundle);
  }

  /**
   * The bundles on `channel` since `fromBlock` catch up over `changes` in full chunks of rotationsPerBundle
   * (the hop cap plus the change block a cut bundle is proven at), then the rest: in header mode,
   * ceil(k / (cap + 1)) bundles. Each chunk but the last anchors the destination at its last change block.
   */
  async function expectChunkedCatchUp(channel: string, fromBlock: number, changes: Rotation[]): Promise<void> {
    const per = signers.rotationsPerBundle;
    const chunks = Array.from({ length: Math.ceil(changes.length / per) }, (_, i) => Math.min(per, changes.length - i * per));
    const bundles = (await view.processedBundles(channel, fromBlock, signers)).filter((x) => x.rotations > 0);
    expect(bundles.map((x) => x.rotations), "the rotations each catch-up bundle proves").toEqual(chunks);
    for (const [i, bundle] of bundles.slice(0, -1).entries()) {
      const anchor = await view.trustAnchor(channel, bundle.block);
      expect(signers.positionOf(anchor.id), `the anchor after catch-up bundle ${i + 1}`).toBe(changes[(i + 1) * per - 1].position);
    }
  }

  b.case(
    "VR1",
    async () => {
      const fromBlock = await view.nextBlock();
      const rotation = await signers.rotate();
      await roundTrip("VR1");

      await expectAnchorFollows(rotation);
      const rotations = (await view.processedBundles(channelId, fromBlock, signers)).map((x) => x.rotations).filter((n) => n > 0);
      expect(rotations, "the bundles since the vote prove the one rotation once").toEqual([1]);
    },
    ROTATION_BUDGET_MS + ROUND_TRIP_TIMEOUT_MS + ANCHOR_TIMEOUT_MS,
  );

  b.case(
    "VR2",
    async () => {
      expect(signers.rotationsPerBundle, "the rotations one bundle proves leave room for VR2's two").toBeGreaterThanOrEqual(HOP_CHANGES);
      expectRelayRunsCap();
      const fromBlock = await view.nextBlock();
      // diverge, not rotate: two cycle steps can end one member from where they started, which a bundle proves as one.
      const changes = await withNothingInto(() => signers.diverge(HOP_CHANGES));

      await expectAnchorFollows(changes.at(-1)!);
      // One bundle proves both, each against the set before it.
      await expectChunkedCatchUp(channelId, fromBlock, changes);
      await roundTrip("VR2");
    },
    HOP_CHANGES * ROTATION_BUDGET_MS + 2 * SETUP_TIMEOUT_MS + ANCHOR_TIMEOUT_MS + ROUND_TRIP_TIMEOUT_MS,
  );

  b.case(
    "VR3",
    async () => {
      expect(signers.rotationsPerBundle, "the source's relay hop cap leaves VR3's catch-up to one bundle").toBeLessThan(CATCH_UP_CHANGES);
      expectRelayRunsCap();
      const fromBlock = await view.nextBlock();
      // With the relays into the destination down, the destination's anchor falls CATCH_UP_CHANGES behind:
      // what a relay starting on the channel, or first serving it, meets.
      const changes = await withNothingInto(() => signers.diverge(CATCH_UP_CHANGES));

      await expectAnchorFollows(changes.at(-1)!);
      await expectChunkedCatchUp(channelId, fromBlock, changes);
      await roundTrip("VR3");
    },
    CATCH_UP_CHANGES * ROTATION_BUDGET_MS + 2 * SETUP_TIMEOUT_MS + ANCHOR_TIMEOUT_MS + ROUND_TRIP_TIMEOUT_MS,
  );

  b.case(
    "VR4",
    async () => {
      // The channel must have carried a message: a relay may hold a rotation-only bundle until it has.
      await roundTrip("VR4-before");
      await view.sync();
      const { receivedMessageId } = await view.trustAnchor(channelId);
      const fromBlock = await view.nextBlock();
      const rotation = await signers.rotate();

      await expectAnchorFollows(rotation);
      expect((await view.trustAnchor(channelId)).receivedMessageId, "no message was delivered").toBe(receivedMessageId);
      const proving = (await view.processedBundles(channelId, fromBlock, signers)).filter((x) => x.rotations > 0);
      expect(proving, "one bundle with no message proves the rotation").toEqual([expect.objectContaining({ messageCount: 0n, rotations: 1 })]);
    },
    ROUND_TRIP_TIMEOUT_MS + ROTATION_BUDGET_MS + ANCHOR_TIMEOUT_MS,
  );

  b.case(
    "VR6",
    async () => {
      if (!signers.leaveAndReturn) throw new Error(`${h.source.network}'s rotation handle can't make an undone change`);
      const undo = () => signers.leaveAndReturn!();
      const fromBlock = await view.nextBlock();
      const [away, back] = await withNothingInto(undo);

      await roundTrip("VR6");
      await view.sync();

      // On the starting set: where the anchor was (both changes skipped), or at or after the undo (both proven).
      const after = await view.trustAnchor(channelId);
      const at = signers.positionOf(after.id);
      expect(at === signers.positionOf(before.id) || at >= back.position, `the anchor at ${at}, against the changes at ${away.position} and ${back.position}`).toBe(true);
      expect(after.anchor, `the anchor with id ${after.id}`).toBe(await signers.anchor(before.anchor, after.id));
      const proven = (await view.processedBundles(channelId, fromBlock, signers)).reduce((n, x) => n + x.rotations, 0);
      expect([0, 2], "the changes the bundles since the stop prove: both or neither").toContain(proven);
    },
    2 * ROTATION_BUDGET_MS + 2 * SETUP_TIMEOUT_MS + ROUND_TRIP_TIMEOUT_MS,
  );

  b.case(
    "VR5",
    async () => {
      const fromBlock = await view.nextBlock();
      const first = await signers.rotate();
      await roundTrip("VR5-first");
      await anchorAt(first);
      const [stale] = (await view.processedBundles(channelId, fromBlock, signers)).filter((x) => x.rotations > 0);
      expect(stale?.proof, "the bundle that proved the first rotation, as the relay submitted it").toBeDefined();
      // A second rotation moves the anchor past it.
      const second = await signers.rotate();
      await expectAnchorFollows(second);

      const submitter = await submitterOn(b.facet<ClprEvmFacet>("destination", "evm"), await b.recipient("VR5", "destination"));
      const held = await view.trustAnchor(channelId);
      const { receipt } = await expectClprRevert(submitter.submit(channelId, stale.proof!), STALE_ANCHOR_ERRORS);
      expect(await view.trustAnchor(channelId, receipt!.blockNumber), "the anchor and the messages received, after the resubmission").toEqual(held);
      await roundTrip("VR5-after");
    },
    2 * ROTATION_BUDGET_MS + 2 * ROUND_TRIP_TIMEOUT_MS + 2 * ANCHOR_TIMEOUT_MS + SETUP_TIMEOUT_MS,
  );

  b.case(
    "VR7",
    async () => {
      expect(signers.rotationsPerBundle, "the source's relay hop cap leaves VR7's catch-up to one bundle").toBeLessThan(CATCH_UP_CHANGES);
      expectRelayRunsCap();
      // The block the destination's config proof of the source is built at: before every rotation, so the
      // new channel's first anchor is CATCH_UP_CHANGES changes behind the moment it opens.
      const proofBlock = await b.facet<ClprEvmFacet>("source", "evm").client.provider.getBlockNumber();
      const changes = await signers.diverge(CATCH_UP_CHANGES);

      const fromBlock = await view.nextBlock();
      const channel = await openFreshChannel(h.source.network, h.destination.network, `vr7-${Date.now()}`, { [h.source.network]: proofBlock });
      // The relays discover the channel on-chain; a round trip makes sure they serve it.
      await roundTrip("VR7", await pingPongOn(h.source, h.destination, channel));

      await expectAnchorFollows(changes.at(-1)!, channel.id);
      await expectChunkedCatchUp(channel.id, fromBlock, changes);
    },
    CATCH_UP_CHANGES * ROTATION_BUDGET_MS + SETUP_TIMEOUT_MS + ROUND_TRIP_TIMEOUT_MS + ANCHOR_TIMEOUT_MS,
  );
});
