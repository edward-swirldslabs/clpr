/**
 * CLPR stress (docs/test-catalog/clpr/load/stress.md): the pair's `main` channel kept busy for
 * minutes, with the number of messages in flight held below the relay's bundle batch. Each binding
 * sends between PingPong applications of its own (helpers/load-drive.ts), each case from a sender of
 * its own on the source, and counts the replies.
 *
 * The durations below are the load under test (sustained sending for N seconds, a drain window sized
 * to the message count), not waits for something that should be near-instant, so they are generous.
 * A hard rejection in the relay logs still fails a wait for replies at once.
 *
 * Every delivered message is charged to the channel's connector on the destination, which setup funds
 * for hundreds of deliveries. A ClprConnectorNotFound part-way through means it ran dry and was banned:
 * fund it more, or set up again.
 */

import { beforeAll, expect } from "vitest";
import { bindCases } from "#shared/catalog/runtime.js";
import { SETUP_TIMEOUT_MS } from "../helpers/app-harness.js";
import { BurstSender } from "../helpers/burst-sender.js";
import { drive, LoadApps } from "../helpers/load-drive.js";
import { computeStats } from "../helpers/metrics.js";
import { summarizeErrors } from "../helpers/relay-drive.js";
import { loadRoleHandles, type ClprEndpoint, type ClprEvmFacet } from "../helpers/role-handles.js";

// The most messages queued at the source and not yet answered. It stays small, so no backlog forms: a
// backlog larger than a bundle is BP1's (adversarial/bundle-prefix-backlog), and one that can't drain
// wedges the channel for good. STRESS_MAX_IN_FLIGHT=1 mirrors the round-trip cases.
const MAX_IN_FLIGHT = Number(process.env.STRESS_MAX_IN_FLIGHT ?? 6);

// ST2's message count. With the window above, delivery is relay-bound (~1 msg/s).
const BURST_SIZE = Number(process.env.STRESS_BURST_SIZE ?? 100);

bindCases("clpr/stress", (b) => {
  let apps: LoadApps;
  let source: ClprEvmFacet;

  /** The case's own sender on the source. */
  const senderFor = async (caseId: string) => BurstSender.fund(source, await b.recipient(caseId, "source"));

  beforeAll(async () => {
    const h = await loadRoleHandles<{ source: ClprEndpoint; destination: ClprEndpoint }>(b);
    source = b.facet<ClprEvmFacet>("source", "evm");
    const destination = b.facet<ClprEvmFacet>("destination", "evm");
    apps = await LoadApps.deploy(source, destination, h.source.channel(h.destination));
  }, SETUP_TIMEOUT_MS);

  b.case(
    "ST1",
    async () => {
      const sender = await senderFor("ST1");
      const fromBlock = await apps.nextBlock();
      const durationMs = 60_000;
      const deadline = Date.now() + durationMs;
      console.log(`[stress:throughput] Sending for 60s with in-flight window max = ${MAX_IN_FLIGHT}`);

      const { attempted, sent, errors, firstMessageId } = await drive(apps, sender, {
        fromBlock,
        maxInFlight: MAX_IN_FLIGHT,
        keepGoing: () => Date.now() < deadline,
      });
      console.log(`[stress:throughput] Send complete — attempted: ${attempted}, queued: ${sent}, errors: ${summarizeErrors(errors)}`);
      console.log(`[stress:throughput] Send rate: ${((sent / durationMs) * 1_000).toFixed(1)} msg/s`);

      const waitMs = 120_000;
      console.log(`[stress:throughput] Waiting up to ${waitMs / 1_000}s for responses…`);
      const received = await apps.waitForReplies(fromBlock, firstMessageId, sent, waitMs);
      console.log(`[stress:throughput] Received: ${received} / ${sent} (${sent > 0 ? ((received / sent) * 100).toFixed(1) : "0.0"}%)`);

      expect(sent).toBeGreaterThan(0);
      expect(received).toBeGreaterThan(sent * 0.5);
    },
    600_000,
  );

  b.case(
    "ST2",
    async () => {
      const sender = await senderFor("ST2");
      const fromBlock = await apps.nextBlock();
      console.log(`[stress:burst] Sending ${BURST_SIZE} messages (in-flight window max = ${MAX_IN_FLIGHT})`);

      const sendStart = Date.now();
      const { attempted, sent, errors, firstMessageId } = await drive(apps, sender, {
        fromBlock,
        maxInFlight: MAX_IN_FLIGHT,
        keepGoing: ({ attempted: a }) => a < BURST_SIZE,
        maxAttempts: BURST_SIZE,
      });
      console.log(`[stress:burst] Sent ${sent}/${attempted} messages in ${Date.now() - sendStart}ms. Errors: ${summarizeErrors(errors)}`);

      const waitMs = 300_000;
      console.log(`[stress:burst] Waiting up to ${waitMs / 1_000}s for ${sent} responses…`);
      const received = await apps.waitForReplies(fromBlock, firstMessageId, sent, waitMs);
      const totalDurationMs = Date.now() - sendStart;
      console.log(`[stress:burst] Total time (send + receive): ${totalDurationMs}ms`);
      console.log(`[stress:burst] End-to-end throughput: ${(totalDurationMs > 0 ? (sent / totalDurationMs) * 1_000 : 0).toFixed(1)} msg/s`);
      console.log(`[stress:burst] Received: ${received} / ${sent}`);

      // Every send must be accepted: a shortfall means the connector ran dry and was banned part-way.
      expect(sent).toBe(BURST_SIZE);
      expect(received).toBe(sent);
    },
    600_000,
  );

  b.case(
    "ST3",
    async () => {
      const DURATION_SEC = 300;
      const sender = await senderFor("ST3");
      const fromBlock = await apps.nextBlock();
      console.log(`[stress:sustained] Sending for ${DURATION_SEC}s (in-flight window max = ${MAX_IN_FLIGHT})`);

      const endTs = Date.now() + DURATION_SEC * 1_000;
      const { attempted, sent, errors, sendTimes, firstMessageId } = await drive(apps, sender, {
        fromBlock,
        maxInFlight: MAX_IN_FLIGHT,
        keepGoing: () => Date.now() < endTs,
      });
      const errorCount = attempted - sent;
      const errorRate = attempted > 0 ? errorCount / attempted : 0;
      console.log(
        `[stress:sustained] Send phase complete — queued: ${sent}, errors: ${errorCount} ` +
          `(${(errorRate * 100).toFixed(2)}%) [${summarizeErrors(errors)}], effective rate: ${(sent / DURATION_SEC).toFixed(1)} msg/s`,
      );

      const waitMs = 120_000;
      console.log(`[stress:sustained] Waiting up to ${waitMs / 1_000}s for responses…`);
      const received = await apps.waitForReplies(fromBlock, firstMessageId, sent, waitMs);

      const latencies = await apps.replyLatencies(fromBlock, firstMessageId, sendTimes);
      console.log(`[stress:sustained] Received: ${received} / ${sent} (${sent > 0 ? ((received / sent) * 100).toFixed(1) : "0.0"}%)`);
      if (latencies.length > 0) {
        const stats = computeStats(latencies);
        console.log(
          `[stress:sustained] Latency percentiles (ms) — min: ${stats.min}, median: ${stats.median}, p95: ${stats.p95}, ` +
            `p99: ${stats.p99}, max: ${stats.max}, samples: ${stats.samples}`,
        );
      } else {
        console.log("[stress:sustained] Insufficient data for latency percentiles");
      }

      expect(sent).toBeGreaterThan(0);
      expect(errorRate).toBeLessThan(0.01); // < 1% refused sends
      expect(received).toBeGreaterThan(sent * 0.95); // > 95% completion
    },
    900_000,
  );
});
