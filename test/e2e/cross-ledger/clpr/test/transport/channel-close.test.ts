/**
 * CLPR channel close between an EVM ledger and Hiero (docs/test-catalog/clpr/transport/channel-close.md),
 * and the channel's status lifecycle on both ledgers.
 *
 *   CC1 — close from Hiero (ClprCloseChannel): Hiero leaves ACTIVE and its peer follows to CLOSED.
 *   CC2 — close from the EVM ledger (ClprService.deleteChannel) with a message in flight each way: both are
 *         delivered and answered, Hiero follows to CLOSED and the closer drains.
 *   CC3 — no traffic after close: on the channel the binding's closer closed, sends on both ledgers and a
 *         second close on the peer are refused.
 *
 * Closing is permanent, so each side closes a channel of its own that no other area uses
 * (`close-from-hiero`, `close-from-besu`; helpers/channel-close.ts), and a second run needs fresh
 * channels (setup from `deploy`). Each binding runs its close, then CC3 on the channel it closed.
 *
 * The EVM ledger's statuses come from its ChannelStatusChanged events, one per hop. Hiero has no channel
 * query, so its statuses come from its block stream (HieroChannelWatch). Each Hiero write is a snapshot,
 * so one transaction can skip a hop (CLOSING → DRAINED), but never move backwards.
 */

import { beforeAll, expect } from "vitest";
import { bindCases } from "#shared/catalog/runtime.js";
import { EVENT_WAIT_TIMEOUT_MS, pollUntil, SETUP_TIMEOUT_MS, TX_CONFIRM_OVERHEAD_MS } from "../helpers/app-harness.js";
import { channelPingPong } from "../helpers/channel-apps.js";
import {
  CHANNEL_LIFECYCLE,
  closeAgain,
  closedChannel,
  closeOverHapi,
  evmChannelStatus,
  evmStatusHops,
  sendOnChannel,
  statusHopsIn,
  waitForEvmChannelStatus,
} from "../helpers/channel-close.js";
import { HieroChannelWatch } from "../helpers/hiero-channel.js";
import {
  loadRoleHandles,
  type Channel,
  type ClprEndpoint,
  type ClprEvmFacet,
  type HapiFacet,
  type PingPong,
} from "../helpers/role-handles.js";

// A healthy close handshake converges in seconds: a few relay sync rounds each way.
const CLOSE_TIMEOUT_MS = 90_000;
// A ClprCloseChannel through yahcli: a JVM start and a transaction to consensus.
const HIERO_TXN_TIMEOUT_MS = 60_000;
const FRESH = "the channel must be ACTIVE before the close: an earlier run closed it, and only setup from `deploy` opens a fresh one";

/** Hiero's statuses for the channel only ever move forward through the lifecycle. */
function expectMovesForward(watch: HieroChannelWatch, channelId: string): void {
  const statuses = watch.statuses(channelId);
  const order = statuses.map((s) => CHANNEL_LIFECYCLE.indexOf(s));
  expect(order, `Hiero's statuses ${statuses.join(" → ")}`).toEqual([...order].sort((x, y) => x - y));
}

bindCases("clpr/channel-close", (b) => {
  /** The channel this binding's closer closes, and the applications on it. */
  let channel: Channel;
  let pp: PingPong;
  let h: { closer: ClprEndpoint; peer: ClprEndpoint };
  /** Whether this binding's close (CC1 or CC2) closed the channel: CC3 acts only on a channel that is closed. */
  let closed = false;
  /** A payload unique to this binding, case and moment. */
  const payload = (label: string) => `${label}:${b.tag}:${Date.now()}`;

  beforeAll(async () => {
    h = await loadRoleHandles(b);
    channel = closedChannel(h.closer, h.peer);
    pp = await channelPingPong(h.closer, h.peer, channel.name);
  }, SETUP_TIMEOUT_MS);

  b.case(
    "CC1",
    async () => {
      const peerEvm = b.facet<ClprEvmFacet>("peer", "evm");
      const closerApi = b.facet<HapiFacet>("closer", "hapi");
      expect(await evmChannelStatus(peerEvm, channel.id), FRESH).toBe("ACTIVE");
      const watch = HieroChannelWatch.start();
      const fromBlock = await peerEvm.nextBlock();

      const close = await closeOverHapi(closerApi.client, channel, "cc1-close-channel");
      expect(close.code, close.output.slice(-2000)).toBe("SUCCESS");
      closed = true;

      // The close moves Hiero out of ACTIVE: straight to DRAINED with nothing unacknowledged, else to CLOSING.
      const leftActive = async () => watch.statuses(channel.id).find((s) => s !== "ACTIVE");
      expect(["CLOSING", "DRAINED"]).toContain(await pollUntil("the closer to leave ACTIVE", leftActive, Boolean));

      await waitForEvmChannelStatus(peerEvm, channel.id, ["CLOSED"], CLOSE_TIMEOUT_MS);
      expect(await evmStatusHops(peerEvm, channel.id, fromBlock), "the peer emits every hop").toEqual(["CLOSING", "DRAINED", "CLOSED"]);
      expectMovesForward(watch, channel.id);
    },
    // The close, Hiero leaving ACTIVE, then the peer reaching CLOSED.
    HIERO_TXN_TIMEOUT_MS + EVENT_WAIT_TIMEOUT_MS + CLOSE_TIMEOUT_MS,
  );

  b.case(
    "CC2",
    async () => {
      const closerEvm = b.facet<ClprEvmFacet>("closer", "evm");
      expect(await evmChannelStatus(closerEvm, channel.id), FRESH).toBe("ACTIVE");
      const watch = HieroChannelWatch.start();
      const fromBlock = await closerEvm.nextBlock();

      // One message each way, both sent before the close.
      const out = payload("close-in-flight out");
      const back = payload("close-in-flight back");
      const [outReply, backReply] = await Promise.all([pp.remote.replyTo(out), pp.local.replyTo(back)]);
      const [sentOut, sentBack] = await Promise.all([pp.local.send(pp.remote, out), pp.remote.send(pp.local, back)]);
      const close = await closerEvm.write(closerEvm.clprService(), "deleteChannel", [channel.id]);
      expect(statusHopsIn(closerEvm, close)[0], "deleteChannel moves an ACTIVE channel to CLOSING").toBe("CLOSING");
      closed = true;

      // A closing channel still delivers what was queued before the close, and the replies come back.
      const [atPeer, atCloser, replyOut, replyBack] = await Promise.all([
        sentOut.delivered(),
        sentBack.delivered(),
        sentOut.reply(),
        sentBack.reply(),
      ]);
      expect(atPeer).toEqual({ channelId: channel.id, payload: out });
      expect(atCloser).toEqual({ channelId: channel.id, payload: back });
      expect(replyOut).toEqual({ channelId: channel.id, status: "SUCCESS", payload: outReply });
      expect(replyBack).toEqual({ channelId: channel.id, status: "SUCCESS", payload: backReply });

      await watch.waitForStatus(channel.id, "CLOSED", CLOSE_TIMEOUT_MS);
      expectMovesForward(watch, channel.id);
      await waitForEvmChannelStatus(closerEvm, channel.id, ["DRAINED", "CLOSED"], CLOSE_TIMEOUT_MS);
      expect((await evmStatusHops(closerEvm, channel.id, fromBlock)).slice(0, 2), "the closer emits every hop").toEqual(["CLOSING", "DRAINED"]);
    },
    // Arming and the sends, the close, then the deliveries and replies at once, and each ledger's status.
    3 * TX_CONFIRM_OVERHEAD_MS + EVENT_WAIT_TIMEOUT_MS + 2 * CLOSE_TIMEOUT_MS,
  );

  b.case(
    "CC3",
    async () => {
      // On an open channel the sends below would be queued, and the peer's second close would close it.
      expect(closed, "CC1 or CC2 closed the channel on this binding").toBe(true);
      // Neither ledger queues anything on the closed channel. Where the ledger names the reason, it is the
      // channel's status: Hiero's revert reaches its caller without data.
      const sides = [
        { role: "closer", endpoint: h.closer, app: pp.local, target: pp.remote },
        { role: "peer", endpoint: h.peer, app: pp.remote, target: pp.local },
      ] as const;
      for (const { role, endpoint, app, target } of sides) {
        const sent = await sendOnChannel(endpoint, channel, app, target);
        expect(sent.refused, `${role}: a send on the closed channel`).toBe(true);
        if (b.provides("clpr-service:solidity", role)) expect(sent.code, `${role}: why the send was refused`).toBe("ClprInvalidChannelStatus");
      }

      // A second close is refused on the peer, which followed the closer to CLOSED.
      const second = await closeAgain(h.peer, channel, "cc3-close-again");
      expect(second).toBe(b.provides("clpr-service:solidity", "peer") ? "ClprInvalidChannelStatus" : "CLPR_INVALID_CHANNEL_STATUS");
    },
    // A send on each ledger, then the second close.
    2 * TX_CONFIRM_OVERHEAD_MS + HIERO_TXN_TIMEOUT_MS,
  );
});
