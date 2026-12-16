/**
 * CLPR connection lifecycle (docs/test-catalog/clpr/transport/lifecycle.md): a close submitted on one
 * EVM ledger with a message still queued, through both real relays. The queued message is delivered and
 * answered, both ledgers converge to CLOSED, and the source then refuses a send on the channel.
 *
 * The cases run on the pair's dedicated `lifecycle` channel (`channel:lifecycle`), which no other area
 * uses, so closing it never disturbs another suite's channel. Each binding drives applications of its own
 * on that channel (helpers/channel-apps.ts). Closing is permanent, so the cases run in order: LC2 checks
 * the channel LC1 closed, and a second run needs a fresh channel (setup from `deploy`).
 */

import { beforeAll, expect } from "vitest";
import { bindCases } from "#shared/catalog/runtime.js";
import { EVENT_WAIT_TIMEOUT_MS, SETUP_TIMEOUT_MS, TX_CONFIRM_OVERHEAD_MS } from "../helpers/app-harness.js";
import { channelPingPong } from "../helpers/channel-apps.js";
import { evmChannelStatus, waitForEvmChannelStatus } from "../helpers/channel-close.js";
import { loadRoleHandles, type Channel, type ClprEndpoint, type ClprEvmFacet, type PingPong } from "../helpers/role-handles.js";

const LIFECYCLE = "lifecycle";
// A close converges its status on both ledgers over several relay sync rounds: a ceiling for a stuck
// close, not an expected duration.
const STATUS_WAIT_TIMEOUT_MS = 60_000;
const FRESH = "the channel must be ACTIVE before the close: an earlier run closed it, and only setup from `deploy` opens a fresh one";

bindCases("clpr/lifecycle", (b) => {
  let channel: Channel;
  let pp: PingPong;
  /** A payload unique to this binding, case and moment. */
  const payload = (label: string) => `PING:${b.tag}:${label}:${Date.now()}`;

  beforeAll(async () => {
    const h = await loadRoleHandles<{ source: ClprEndpoint; destination: ClprEndpoint }>(b);
    channel = h.source.channel(h.destination, LIFECYCLE);
    pp = await channelPingPong(h.source, h.destination, LIFECYCLE);
  }, SETUP_TIMEOUT_MS);

  b.case(
    "LC1",
    async () => {
      const source = b.facet<ClprEvmFacet>("source", "evm");
      const destination = b.facet<ClprEvmFacet>("destination", "evm");
      expect(await evmChannelStatus(source, channel.id), `source: ${FRESH}`).toBe("ACTIVE");
      expect(await evmChannelStatus(destination, channel.id), `destination: ${FRESH}`).toBe("ACTIVE");

      // Arm the destination, queue one message while the channel is ACTIVE, then close it from the source.
      const ping = payload("LC1");
      const pong = await pp.remote.replyTo(ping);
      const sent = await pp.local.send(pp.remote, ping);
      await source.write(source.clprService(), "deleteChannel", [channel.id]);
      expect(["CLOSING", "DRAINED", "CLOSED"], "the source leaves ACTIVE on deleteChannel").toContain(
        await evmChannelStatus(source, channel.id),
      );

      // A graceful close still delivers what was queued before it, and the reply still comes back.
      expect(await sent.delivered()).toEqual({ channelId: channel.id, payload: ping });
      expect(await sent.reply()).toEqual({ channelId: channel.id, status: "SUCCESS", payload: pong });

      // Both ledgers converge to CLOSED, each learning the other's status through the relays.
      await waitForEvmChannelStatus(source, channel.id, ["CLOSED"], STATUS_WAIT_TIMEOUT_MS);
      await waitForEvmChannelStatus(destination, channel.id, ["CLOSED"], STATUS_WAIT_TIMEOUT_MS);
    },
    // Arming, the send and the close, then the delivery, the reply and each ledger's CLOSED, one after the other.
    3 * TX_CONFIRM_OVERHEAD_MS + 2 * EVENT_WAIT_TIMEOUT_MS + 2 * STATUS_WAIT_TIMEOUT_MS,
  );

  b.case(
    "LC2",
    async () => {
      const source = b.facet<ClprEvmFacet>("source", "evm");
      expect(await evmChannelStatus(source, channel.id), "LC1 closed the channel").not.toBe("ACTIVE");
      // sendMessage takes ACTIVE channels only, so the application's send is refused at the source.
      await expect(pp.local.send(pp.remote, payload("LC2"))).rejects.toThrow();
    },
    EVENT_WAIT_TIMEOUT_MS,
  );
});
