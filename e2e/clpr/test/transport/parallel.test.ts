/**
 * CLPR parallel connections (docs/test-catalog/clpr/transport/parallel.md): two channels between the
 * same two CLPR services, the pair's `main` and its dedicated `parallel` (`channel:parallel`), each with a
 * ping-pong in flight at the same time. Each message must arrive on its own channel at its own
 * application, and each reply must come back to its own sender: the relays multiplex the two channels
 * without cross-talk.
 *
 * Each binding drives applications of its own on both channels (helpers/channel-apps.ts), so it shares
 * only the channels with other suites. Payloads are distinct per channel, binding and run.
 */

import { beforeAll, expect } from "vitest";
import { bindCases } from "#shared/catalog/runtime.js";
import { EVENT_WAIT_TIMEOUT_MS, SETUP_TIMEOUT_MS, TX_CONFIRM_OVERHEAD_MS } from "../helpers/app-harness.js";
import { channelPingPong } from "../helpers/channel-apps.js";
import { MAIN_CHANNEL } from "../helpers/channels.js";
import type { SentMessage } from "../helpers/pingpong-apps.js";
import { loadRoleHandles, type ClprEndpoint, type PingPong } from "../helpers/role-handles.js";

const CHANNELS = [MAIN_CHANNEL, "parallel"];

bindCases("clpr/parallel", (b) => {
  let legs: { name: string; pp: PingPong }[];

  beforeAll(async () => {
    const h = await loadRoleHandles<{ source: ClprEndpoint; destination: ClprEndpoint }>(b);
    legs = await Promise.all(CHANNELS.map(async (name) => ({ name, pp: await channelPingPong(h.source, h.destination, name) })));
  }, SETUP_TIMEOUT_MS);

  b.case(
    "PC1",
    async () => {
      // Arm every destination, then send every ping back to back, so both channels have a message in flight at once.
      const pings = legs.map(({ name }) => `PING:${b.tag}:${name}:${Date.now()}`);
      const pongs: string[] = [];
      for (const [i, { pp }] of legs.entries()) pongs.push(await pp.remote.replyTo(pings[i]));
      const sent: SentMessage[] = [];
      for (const [i, { pp }] of legs.entries()) sent.push(await pp.local.send(pp.remote, pings[i]));

      // Only then wait, on both channels at once: each message and reply stays on its own channel and applications.
      await Promise.all(
        legs.map(async ({ name, pp }, i) => {
          expect(await sent[i].delivered(), `${name}: the delivery`).toEqual({ channelId: pp.channelId, payload: pings[i] });
          expect(await sent[i].reply(), `${name}: the reply`).toEqual({ channelId: pp.channelId, status: "SUCCESS", payload: pongs[i] });
        }),
      );
    },
    // Two channels' arming and sends one after another, then each channel's delivery and reply, the channels at once.
    2 * CHANNELS.length * TX_CONFIRM_OVERHEAD_MS + 2 * EVENT_WAIT_TIMEOUT_MS,
  );
});
