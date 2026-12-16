/**
 * CLPR ping-pong round trips (docs/test-catalog/clpr/transport/pingpong.md), on every direct pair the
 * run provides, in both directions: a message from the source's application to the destination's,
 * delivered on the pair's channel, and its reply back to the sender. Each binding drives the two
 * applications its pair's endpoints host for the run (helpers/pingpong-apps.ts), so it shares only the
 * channel with other suites.
 */

import { beforeAll, expect } from "vitest";
import { bindCases } from "#shared/catalog/runtime.js";
import { deliveryWaitMs, SETUP_TIMEOUT_MS, TX_CONFIRM_OVERHEAD_MS } from "../helpers/app-harness.js";
import { loadRoleHandles, type ClprEndpoint, type PingPong } from "../helpers/role-handles.js";

const SEQUENTIAL_MESSAGES = 3;

bindCases("clpr/pingpong", (b) => {
  let pp: PingPong;
  /** A payload unique to this binding, case and moment. */
  const payload = (label: string) => `PING:${b.tag}:${label}:${Date.now()}`;
  /** The wait for a message from the source, and for a round trip from it. */
  const oneWay = deliveryWaitMs(b.roles.source);
  const roundTrip = deliveryWaitMs(b.roles.source, b.roles.destination);

  beforeAll(async () => {
    const h = await loadRoleHandles<{ source: ClprEndpoint; destination: ClprEndpoint }>(b);
    pp = await h.source.pingPong(h.destination);
  }, SETUP_TIMEOUT_MS);

  b.case(
    "PP1",
    async () => {
      const ping = payload("PP1");
      const pong = await pp.remote.replyTo(ping);
      const sent = await pp.local.send(pp.remote, ping);
      if (b.provides("clpr-service:solidity", "source")) {
        expect(sent.queued, "the source service must queue the message").toBe(true);
      }
      expect(await sent.delivered()).toEqual({ channelId: pp.channelId, payload: ping });
      expect(await sent.reply()).toEqual({ channelId: pp.channelId, status: "SUCCESS", payload: pong });
    },
    // Arming the destination and the send, then the delivery and the reply, one after the other.
    2 * TX_CONFIRM_OVERHEAD_MS + oneWay + roundTrip,
  );

  b.case(
    "PP2",
    async () => {
      const out = payload("PP2-out");
      const back = payload("PP2-back");
      const [outReply, backReply] = await Promise.all([pp.remote.replyTo(out), pp.local.replyTo(back)]);
      const [sentOut, sentBack] = await Promise.all([pp.local.send(pp.remote, out), pp.remote.send(pp.local, back)]);
      const [repliedOut, repliedBack] = await Promise.all([sentOut.reply(), sentBack.reply()]);
      expect(repliedOut, "the source must get the reply to its own message").toEqual({
        channelId: pp.channelId,
        status: "SUCCESS",
        payload: outReply,
      });
      expect(repliedBack, "the destination must get the reply to its own message").toEqual({
        channelId: pp.channelId,
        status: "SUCCESS",
        payload: backReply,
      });
    },
    // Both sides arm and send at once, then both replies are awaited together.
    2 * TX_CONFIRM_OVERHEAD_MS + roundTrip,
  );

  b.case(
    "PP3",
    async () => {
      for (let i = 1; i <= SEQUENTIAL_MESSAGES; i++) {
        const ping = payload(`PP3-${i}`);
        const pong = await pp.remote.replyTo(ping);
        const sent = await pp.local.send(pp.remote, ping);
        expect(await sent.reply(), `message ${i} of ${SEQUENTIAL_MESSAGES}`).toEqual({
          channelId: pp.channelId,
          status: "SUCCESS",
          payload: pong,
        });
      }
    },
    SEQUENTIAL_MESSAGES * (2 * TX_CONFIRM_OVERHEAD_MS + roundTrip),
  );
});
