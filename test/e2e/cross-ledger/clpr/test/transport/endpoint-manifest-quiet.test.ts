/**
 * EM4 of CLPR endpoint manifest propagation (docs/test-catalog/clpr/transport/endpoint-manifest.md): once the
 * channel has carried a round trip and gone quiet, the Hiero source's node pays for no CLPR transaction that
 * fails. A file of its own, so its suite gates or not on EM4 alone, apart from EM1 to EM3.
 *
 * The round trip runs between applications the binding deploys for itself (ClprEndpoint.pingPong).
 */

import { beforeAll, expect } from "vitest";
import { bindCases } from "#shared/catalog/runtime.js";
import { sleep } from "#shared/retry.js";
import { deliveryWaitMs, SETUP_TIMEOUT_MS, TX_CONFIRM_OVERHEAD_MS } from "../helpers/app-harness.js";
import { failedTransactionsPaidBy, nodeAccountOf } from "../helpers/mirror-rest.js";
import { loadRoleHandles, type ClprEndpoint, type HapiFacet, type PingPong } from "../helpers/role-handles.js";

// After the round trip, the time the channel's last acknowledgements take to settle before the quiet window opens.
const QUIET_SETTLE_MS = 20_000;
// A stale side syncs on every tick of about a second, so a minute of quiet holds dozens of its failed submissions.
const QUIET_WINDOW_MS = 60_000;
// Mirror Node imports a block a few seconds after consensus.
const MIRROR_IMPORT_MS = 60_000;

/** One round trip from the source's application to the destination's, asserted as PP1 asserts it. */
async function roundTrip(pp: PingPong, tag: string, id: string): Promise<void> {
  const ping = `PING:${tag}:${id}:${Date.now()}`;
  const pong = await pp.remote.replyTo(ping);
  const sent = await pp.local.send(pp.remote, ping);
  expect(await sent.delivered()).toEqual({ channelId: pp.channelId, payload: ping });
  expect(await sent.reply()).toEqual({ channelId: pp.channelId, status: "SUCCESS", payload: pong });
}

bindCases("clpr/endpoint-manifest", (b) => {
  let h: { source: ClprEndpoint; destination: ClprEndpoint };
  let pp: PingPong;
  const roundTripMs = deliveryWaitMs(b.roles.source, b.roles.destination);

  beforeAll(async () => {
    h = await loadRoleHandles(b);
    pp = await h.source.pingPong(h.destination);
  }, SETUP_TIMEOUT_MS);

  b.case(
    "EM4",
    async () => {
      const node = nodeAccountOf(b.facet<HapiFacet>("source", "hapi").client);
      // A round trip, so the channel has carried traffic and any manifest a bundle carries has been applied.
      await roundTrip(pp, b.tag, "EM4");
      await sleep(QUIET_SETTLE_MS);

      const from = Date.now();
      await sleep(QUIET_WINDOW_MS);
      const to = Date.now();
      const failed = (await failedTransactionsPaidBy(node, from, to)).filter((tx) => tx.name.startsWith("CLPR"));
      const tinybars = failed.reduce((sum, tx) => sum + tx.chargedFee, 0);
      console.log(
        `[manifest-quiet] in ${QUIET_WINDOW_MS / 1000}s of quiet, node ${node} paid for ${failed.length} failed CLPR transaction(s), ` +
          `${tinybars} tinybars: ${failed.map((tx) => `${tx.consensusTimestamp} ${tx.name} ${tx.result}`).join(", ") || "none"}`,
      );
      expect(failed.map((tx) => `${tx.name} ${tx.result}`), "the failed CLPR transactions the source's node paid for").toEqual([]);
    },
    // The round trip, the settling and the quiet window, then Mirror Node importing the window's last block.
    2 * TX_CONFIRM_OVERHEAD_MS + 2 * roundTripMs + QUIET_SETTLE_MS + QUIET_WINDOW_MS + MIRROR_IMPORT_MS,
  );
});
