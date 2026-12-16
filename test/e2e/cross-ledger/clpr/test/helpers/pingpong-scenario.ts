/**
 * Shared helper for the Ping-Pong CLPR transport scenario.
 *
 * Drives one ping -> pong round-trip between two chains over real CLPR:
 *   1. Configure the destination E2EApplication to reply with `pong`.
 *   2. Source E2EApplication.send(ping) -> ClprService.sendMessage.
 *   3. Relay ferries the DATA bundle; destination `onClprMessage` records `ping`
 *      and returns `pong`.
 *   4. Relay ferries the REPLY bundle; source `onClprResponse` records `pong`.
 */

import { expect } from "vitest";
import { waitTx } from "#shared/evm-signer.js";
import { waitForCount } from "#shared/wait-for-response.js";
import type { PingPongChain } from "./pingpong-fixture.js";

/** ClprTypes.ReplyStatus.SUCCESS */
const REPLY_STATUS_SUCCESS = 0;

// Single-node, on-demand-block devnets (Besu solo chains) — a healthy
// round-trip finishes in low single-digit seconds, so this is a ceiling for a
// stuck-but-not-yet-detected case, not an expected duration. The active
// rejection watcher in waitForCount already fails fast the moment a hard
// infra rejection appears in the logs.
const DEFAULT_EVENT_TIMEOUT_MS = 30_000;

export interface PingPongScenarioOpts {
  source: PingPongChain;
  destination: PingPongChain;
  /** Ping payload (hex `0x…` bytes). */
  ping: string;
  /** Pong payload the destination echoes back (hex `0x…` bytes). */
  pong: string;
  /** Per-event poll timeout. */
  timeoutMs?: number;
}

export async function runPingPongScenario(opts: PingPongScenarioOpts): Promise<void> {
  const { source, destination, ping, pong } = opts;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_EVENT_TIMEOUT_MS;
  const tag = `[pingpong ${source.name}->${destination.name}]`;

  // 1. Destination replies with `pong` to any inbound message.
  console.log(`${tag} arming ${destination.name} to reply with pong...`);
  await waitTx(destination.app.setResponse(pong));

  const dstMsgBefore = (await destination.app.getMessageCallCount()) as bigint;
  const srcRespBefore = (await source.app.getResponseCallCount()) as bigint;

  // 2. Source sends the ping through CLPR. targetApplication is the destination
  //    E2EApplication address (20 bytes); the connector authorises the send.
  console.log(`${tag} sending ping from ${source.name}...`);
  const sendTx = await source.app.send(
    source.serviceAddress,
    source.connectionId,
    source.connectorId,
    destination.appAddress,
    ping,
  );
  await waitTx(sendTx);

  // 3. Destination records the inbound ping.
  console.log(`${tag} waiting for ${destination.name} to receive the ping...`);
  const dstMsgCount = await waitForCount(
    () => destination.app.getMessageCallCount() as Promise<bigint>,
    dstMsgBefore + 1n,
    timeoutMs,
    `${destination.name} onClprMessage`,
  );
  const lastMsg = await destination.app.messageCalls(dstMsgCount - 1n);
  expect(String(lastMsg.messageData).toLowerCase(), "delivered ping payload must match").toBe(
    ping.toLowerCase(),
  );
  console.log(`${tag} ping received on ${destination.name}.`);

  // 4. Source records the pong response with SUCCESS status.
  console.log(`${tag} waiting for ${source.name} to receive the pong reply...`);
  const srcRespCount = await waitForCount(
    () => source.app.getResponseCallCount() as Promise<bigint>,
    srcRespBefore + 1n,
    timeoutMs,
    `${source.name} onClprResponse`,
  );
  const lastResp = await source.app.responseCalls(srcRespCount - 1n);
  expect(Number(lastResp.status), "response status must be SUCCESS").toBe(REPLY_STATUS_SUCCESS);
  expect(String(lastResp.responseData).toLowerCase(), "returned pong payload must match").toBe(
    pong.toLowerCase(),
  );
  console.log(`${tag} pong received on ${source.name}. Scenario complete.`);
}
