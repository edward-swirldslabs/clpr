/**
 * The applications the CLPR failure suites deploy for themselves on an endpoint's EVM, and how they
 * read what CLPR did with a message:
 *   - the PingPong fixture as a sender, which sends through any connector and records the status of
 *     each reply it gets;
 *   - the RevertingApp fixture as a target whose onClprMessage always reverts;
 *   - the one-way messaging receiver, called directly, as no CLPR service would.
 *
 * Each is deployed through the endpoint's `evm` facet, so it is the case's own and sends from the
 * track's account.
 */

import { ethers } from "ethers";
import { addressBytes, logsOf, randomAddress, waitForContractEvent } from "./app-harness.js";
import type { ClprEvmFacet } from "./clpr-evm.js";

/** ClprTypes.ReplyStatus. */
export const ReplyStatus = {
  SUCCESS: 0n,
  APPLICATION_ERROR: 1n,
  CONNECTOR_NOT_FOUND: 2n,
  CONNECTOR_UNDERFUNDED: 3n,
  REDACTED: 4n,
  CONNECTION_CLOSED: 5n,
} as const;

/** ClprTypes.MessageType.DATA. */
const DATA = 0n;

/** How a call that may revert ended: the decoded error when it reverted. */
export type CallOutcome = { reverted: false } | { reverted: true; name: string | null; args: ethers.Result | null };

/**
 * Await a call that may revert. A contract-level revert (CALL_EXCEPTION) is returned with its decoded
 * error; anything else (a transport failure, a broken environment) is rethrown, so it can't pass.
 */
export async function outcomeOf(call: Promise<unknown>): Promise<CallOutcome> {
  try {
    await call;
  } catch (err) {
    const e = err as { code?: string; revert?: { name: string; args: ethers.Result } | null };
    if (e.code !== "CALL_EXCEPTION") throw err;
    return { reverted: true, name: e.revert?.name ?? null, args: e.revert?.args ?? null };
  }
  return { reverted: false };
}

/** A random 32-byte id: a channel, connector or salt no one has registered. */
export function randomId(): string {
  return ethers.hexlify(ethers.randomBytes(32));
}

/**
 * A message target with no application behind it: 20 random address bytes. For a message the
 * source or the destination refuses on its connector, which it checks before it looks at the target.
 */
export function randomTarget(): Uint8Array {
  return addressBytes(randomAddress());
}

/** A message sent by a SendingApp. */
export interface SentMessage {
  /** Its id, from the MessageQueued (DATA) the source's ClprService emitted; undefined on Hiero, whose service emits none. */
  readonly messageId?: bigint;
  /** Wait for the reply to it, up to `timeoutMs` (default EVENT_WAIT_TIMEOUT_MS): its ReplyStatus. */
  replyStatus(timeoutMs?: number): Promise<bigint>;
}

/** A PingPong fixture on one endpoint, sending through its CLPR service. */
export interface SendingApp {
  readonly address: string;
  /** Send `data` (hex) to `target` on `channelId` through `connectorId`. */
  send(channelId: string, connectorId: string, target: Uint8Array, data: string): Promise<SentMessage>;
}

/** The DATA message id in a send's receipt, from the Solidity ClprService's MessageQueued. */
function queuedDataMessage(evm: ClprEvmFacet, receipt: ethers.TransactionReceipt): bigint | undefined {
  const queued = logsOf(receipt, evm.clprService(), "MessageQueued").find((log) => BigInt(log.args.messageType) === DATA);
  return queued ? BigInt(queued.args.messageId) : undefined;
}

/**
 * Deploy a PingPong fixture on `evm`'s endpoint, bound to its CLPR service. It is new, so the first
 * reply it records on a channel after a send is the reply to that send; on a Solidity endpoint the
 * reply is matched to the send's message id as well.
 */
export async function sendingApp(evm: ClprEvmFacet): Promise<SendingApp> {
  const app = await evm.deployFixture("PingPong", "PingPong", [evm.serviceAddress]);
  const address = await app.getAddress();
  return {
    address,
    async send(channelId, connectorId, target, data) {
      const fromBlock = await evm.nextBlock();
      const receipt = await evm.write(app, "serve", [channelId, connectorId, target, data]);
      const messageId = evm.service === "solidity" ? queuedDataMessage(evm, receipt) : undefined;
      const channel = channelId.toLowerCase();
      return {
        messageId,
        async replyStatus(timeoutMs) {
          const reply = await waitForContractEvent(
            app,
            "ResponseReceived",
            fromBlock,
            (log) =>
              String(log.args.connectionId).toLowerCase() === channel &&
              (messageId === undefined || BigInt(log.args.messageId) === messageId),
            timeoutMs,
          );
          return BigInt(reply.args.status);
        },
      };
    },
  };
}

/** Deploy a RevertingApp fixture on `evm`'s endpoint: an application whose onClprMessage always reverts. Its address. */
export async function revertingApp(evm: ClprEvmFacet): Promise<string> {
  return (await evm.deployFixture("RevertingApp")).getAddress();
}

/** Deploy a one-way messaging receiver on `evm`'s endpoint, bound to its CLPR service. */
export function oneWayReceiver(evm: ClprEvmFacet): Promise<ethers.Contract> {
  return evm.deployFixture("OneWayMessaging", "SimpleMessageReceiver", [evm.serviceAddress]);
}

/** How a forged onClprMessage ended. */
export type ForgedCall =
  /** A static call, and how it ended. */
  | { kind: "call"; outcome: CallOutcome }
  /** A transaction, and the status it was mined with. */
  | { kind: "mined"; status: number | null };

/**
 * Call `receiver.onClprMessage(...args)` from the track's account, as no CLPR service would. On a
 * Solidity endpoint it is a static call, and its decoded revert comes back. Hiero's JSON-RPC relay
 * doesn't return revert data reliably through an EVM call, so there it is sent as a transaction, and
 * the status it was mined with comes back.
 */
export async function forgeOnClprMessage(evm: ClprEvmFacet, receiver: ethers.Contract, args: readonly unknown[]): Promise<ForgedCall> {
  const method = receiver.getFunction("onClprMessage");
  if (evm.service === "solidity") return { kind: "call", outcome: await outcomeOf(method.staticCall(...args)) };
  const attempt = await evm.client.attempt(method, args, { gas: "appCall" });
  return { kind: "mined", status: attempt.ok ? attempt.receipt.status : (attempt.receipt?.status ?? null) };
}
