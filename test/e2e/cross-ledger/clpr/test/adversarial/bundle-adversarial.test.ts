/**
 * CLPR adversarial bundles (docs/test-catalog/clpr/adversarial/bundle-adversarial.md): bundles a relay
 * never submits, sent to the destination's ClprService by accounts that aren't the relay, on the pair's
 * two adversarial channels. Each binding sends one message on the `adversarial` channel between
 * recording applications of its own (helpers/recorder-apps.ts), captures the relay's submitBundle that
 * carried it, and replays or alters its proof (helpers/adversarial-bundles.ts). Every hostile
 * submission must revert with a name its case allows and leave both channels as they were.
 */

import { beforeAll, expect } from "vitest";
import { bindCases } from "#shared/catalog/runtime.js";
import {
  captureBundle,
  flipLowBit,
  gasCost,
  malformedProofs,
  proofLength,
  REPLAY_ERRORS,
  spreadOffsets,
  structuralErrors,
  submitterOn,
  verificationErrors,
  type CapturedRelayBundle,
  type Submitter,
} from "../helpers/adversarial-bundles.js";
import { SETUP_TIMEOUT_MS, TX_CONFIRM_OVERHEAD_MS } from "../helpers/app-harness.js";
import { expectClprRevert, type ClprRevertObservation } from "../helpers/bundle-capture.js";
import { ConnectionStatus, ReplyStatus } from "../helpers/connection-lifecycle.js";
import { RecorderApps, runToken, type DeliveryState } from "../helpers/recorder-apps.js";
import { loadRoleHandles, type Channel, type ClprEndpoint, type ClprEvmFacet } from "../helpers/role-handles.js";

const EVENT_WAIT_TIMEOUT_MS = 60_000;
const CAPTURE_TIMEOUT_MS = 60_000;
/** One hostile submission, mined, with the channels' state read before and after it. */
const ATTEMPT_OVERHEAD_MS = 60_000;
/** Topping up the case's submitter before its first submission. */
const FUNDING_MS = TX_CONFIRM_OVERHEAD_MS;

/** What a hostile submission must leave unchanged. */
function inertView(state: DeliveryState) {
  return {
    destinationDeliveryCount: state.destinationDeliveryCount,
    sourceResponseCount: state.sourceResponseCount,
    sourceConnectionStatus: state.sourceConnectionStatus,
    destinationConnectionStatus: state.destinationConnectionStatus,
    sourceReceivedMessageId: state.sourceReceivedMessageId,
    destinationReceivedMessageId: state.destinationReceivedMessageId,
  };
}

function assertActive(state: DeliveryState): void {
  expect(state.sourceConnectionStatus, "the source's channel must remain ACTIVE").toBe(ConnectionStatus.ACTIVE);
  expect(state.destinationConnectionStatus, "the destination's channel must remain ACTIVE").toBe(ConnectionStatus.ACTIVE);
}

bindCases("clpr/bundle-adversarial", (b) => {
  let h: { source: ClprEndpoint; destination: ClprEndpoint };
  let destination: ClprEvmFacet;
  /** The applications on the `adversarial` channel, where the bundle is captured. */
  let apps: RecorderApps;
  /** The `adversarial-2` channel, which only AD5 submits to. */
  let other: Channel;
  let captured: CapturedRelayBundle;
  let firstMessageId: bigint;

  /** The captured channel, as both ledgers and the applications see it. */
  const readPrimary = () => apps.state({ minMessageId: firstMessageId });
  /** The second channel, as both ledgers see it, and whatever the applications received on it. */
  const readSecondary = () => apps.state({ channel: other });

  /** The case's own account on the destination, never the relay. */
  const submitter = async (caseId: string): Promise<Submitter> => submitterOn(destination, await b.recipient(caseId, "destination"));

  async function expectInert(opts: {
    label: string;
    submit: () => Promise<unknown>;
    allowed: readonly string[];
    readStates?: Array<() => Promise<DeliveryState>>;
  }): Promise<ClprRevertObservation> {
    const readers = opts.readStates ?? [readPrimary];
    const before = await Promise.all(readers.map((read) => read()));
    let observation: ClprRevertObservation | undefined;
    let rejectionFailure: unknown;
    try {
      observation = await expectClprRevert(opts.submit(), opts.allowed);
    } catch (err) {
      rejectionFailure = err;
    }
    const after = await Promise.all(readers.map((read) => read()));
    expect(after.map(inertView), `${opts.label} changed delivery or channel state`).toEqual(before.map(inertView));
    for (const state of after) assertActive(state);
    if (rejectionFailure) throw rejectionFailure;
    return observation as ClprRevertObservation;
  }

  beforeAll(async () => {
    h = await loadRoleHandles<{ source: ClprEndpoint; destination: ClprEndpoint }>(b);
    const source = b.facet<ClprEvmFacet>("source", "evm");
    destination = b.facet<ClprEvmFacet>("destination", "evm");
    apps = await RecorderApps.deploy(source, destination, h.source.channel(h.destination, "adversarial"));
    other = h.source.channel(h.destination, "adversarial-2");

    // The baseline: one message, dispatched and answered, whose bundle every case replays or alters.
    const token = runToken();
    const ping = `PING:adversarial:baseline:${token}`;
    const pong = `PONG:adversarial:baseline:${token}`;
    await apps.arm(pong);
    const from = await apps.counts();
    const fromBlock = await destination.nextBlock();
    firstMessageId = await apps.send(ping);

    const dispatch = await apps.waitDispatched(firstMessageId, fromBlock, EVENT_WAIT_TIMEOUT_MS);
    expect(dispatch.status, "baseline dispatch status must be SUCCESS").toBe(ReplyStatus.SUCCESS);
    await apps.waitDelivered(ping, from.deliveries, "adversarial baseline destination delivery", EVENT_WAIT_TIMEOUT_MS);
    const reply = await apps.waitReplied(firstMessageId, from.replies, "adversarial baseline source response", EVENT_WAIT_TIMEOUT_MS);
    expect(reply.status, "baseline response status must be SUCCESS").toBe(ReplyStatus.SUCCESS);
    expect(reply.payload).toBe(pong);

    captured = await captureBundle(apps, dispatch, CAPTURE_TIMEOUT_MS);
    expect(captured.txHash, "captured bundle must be the baseline dispatch transaction").toBe(dispatch.txHash);

    assertActive(await readPrimary());
    assertActive(await readSecondary());
    console.log(`[bundle-adversarial] captured consumed bundle ${captured.txHash}; setup complete`);
  }, SETUP_TIMEOUT_MS);

  b.case(
    "AD1",
    async () => {
      const replayer = await submitter("AD1");
      await expectInert({
        label: "AD1 replay",
        allowed: REPLAY_ERRORS,
        submit: () => replayer.submit(apps.channel.id, captured.proofBytes),
      });
    },
    FUNDING_MS + ATTEMPT_OVERHEAD_MS,
  );

  b.case(
    "AD2",
    async () => {
      const replayer = await submitter("AD2");
      const [balanceBefore, creditBefore] = await Promise.all([replayer.balance(), replayer.credit()]);
      const observation = await expectInert({
        label: "AD2 second-account replay",
        allowed: REPLAY_ERRORS,
        submit: () => replayer.submit(apps.channel.id, captured.proofBytes),
      });
      const [balanceAfter, creditAfter] = await Promise.all([replayer.balance(), replayer.credit()]);
      expect(balanceAfter, "replayer must pay gas and receive no direct reward").toBeLessThan(balanceBefore);
      expect(creditAfter, "replayer must receive no deferred reward").toBe(creditBefore);
      expect(observation.receipt, "reverted replay must have a mined receipt").toBeDefined();
      expect(balanceBefore - balanceAfter, "balance delta must equal transaction gas").toBe(gasCost(observation.receipt!));
    },
    FUNDING_MS + ATTEMPT_OVERHEAD_MS,
  );

  // AD3 intentionally excludes replay errors. A failure naming one means the rejection path was
  // ordered differently than expected; investigate check ordering before changing the assertion.
  b.case(
    "AD3",
    async () => {
      const allowed = verificationErrors(h.destination.network, h.source.network);
      const attacker = await submitter("AD3");
      const length = proofLength(captured.proofBytes);
      expect(length).toBeGreaterThan(8);
      const offsets = spreadOffsets(length);
      expect(new Set(offsets).size).toBe(3);
      for (const offset of offsets) {
        console.log(`[bundle-adversarial] AD3 flipping proof byte ${offset}`);
        await expectInert({
          label: `AD3 offset ${offset}`,
          allowed,
          submit: () => attacker.submit(apps.channel.id, flipLowBit(captured.proofBytes, offset)),
        });
      }
    },
    FUNDING_MS + 3 * ATTEMPT_OVERHEAD_MS,
  );

  b.case(
    "AD4",
    async () => {
      const allowed = structuralErrors(h.destination.network, h.source.network);
      const attacker = await submitter("AD4");
      expect(proofLength(captured.proofBytes)).toBeGreaterThan(2);
      for (const variant of malformedProofs(captured.proofBytes)) {
        console.log(`[bundle-adversarial] AD4 submitting ${variant.label} variant`);
        await expectInert({
          label: `AD4 ${variant.label}`,
          allowed,
          submit: () => attacker.submit(apps.channel.id, variant.proof),
        });
      }
    },
    FUNDING_MS + 4 * ATTEMPT_OVERHEAD_MS,
  );

  b.case(
    "AD5",
    async () => {
      const allowed = verificationErrors(h.destination.network, h.source.network);
      const attacker = await submitter("AD5");
      await expectInert({
        label: "AD5 wrong channel",
        allowed,
        readStates: [readPrimary, readSecondary],
        submit: () => attacker.submit(other.id, captured.proofBytes),
      });
    },
    FUNDING_MS + ATTEMPT_OVERHEAD_MS,
  );

  b.case(
    "AD6",
    async () => {
      const before = await readPrimary();
      const from = await apps.counts();
      const token = runToken();
      const ping = `PING:adversarial:recovery:${token}`;
      const pong = `PONG:adversarial:recovery:${token}`;
      await apps.arm(pong);
      const messageId = await apps.send(ping);

      await apps.waitDelivered(ping, from.deliveries, "AD6 destination delivery", EVENT_WAIT_TIMEOUT_MS);
      const reply = await apps.waitReplied(messageId, from.replies, "AD6 source response", EVENT_WAIT_TIMEOUT_MS);
      const after = await readPrimary();
      expect(after.destinationDeliveryCount - before.destinationDeliveryCount).toBe(1n);
      expect(after.sourceResponseCount - before.sourceResponseCount).toBe(1n);
      expect(after.destinationReceivedMessageId - before.destinationReceivedMessageId).toBe(1n);
      assertActive(after);

      expect(reply.messageId).toBe(messageId);
      expect(reply.status, "AD6 response status must be SUCCESS").toBe(ReplyStatus.SUCCESS);
      expect(reply.payload).toBe(pong);
    },
    2 * TX_CONFIRM_OVERHEAD_MS + 2 * EVENT_WAIT_TIMEOUT_MS + ATTEMPT_OVERHEAD_MS,
  );
});
