/**
 * Recording applications of a test's own on one channel between two endpoints whose CLPR service is
 * the Solidity ClprService: an E2EApplication (clpr-smart-contracts) on each side, deployed through
 * the side's `evm` facet, which records every onClprMessage and onClprResponse call. The source's
 * application sends to the destination's, and the destination's answers every message with the reply
 * it was last armed with.
 *
 * A test file deploys its own pair per binding, so no other suite sends to them or from them, and
 * their records move only with its own traffic. Payloads are UTF-8 strings. The channel-level state,
 * each ledger's view of the channel through getChannel, is the channel's, whoever sends on it.
 */

import { ethers } from "ethers";
import { waitForCount, waitForEvent } from "#shared/wait-for-response.js";
import { EVENT_WAIT_TIMEOUT_MS, utf8Hex } from "./app-harness.js";
import { readDeliveryState, type DeliveryState } from "./bundle-capture.js";
import { queuedMessageId, type BurstSender, type SendOutcome } from "./burst-sender.js";
import type { Channel } from "./channels.js";
import type { ClprEvmFacet } from "./clpr-evm.js";
import { getClprServiceAt } from "./contracts.js";
import type { PingPongChain } from "./pingpong-fixture.js";

export type { DeliveryState } from "./bundle-capture.js";

/** A message as the destination's application recorded it. */
export interface RecordedMessage {
  channelId: string;
  payload: string;
}

/** A reply as the source's application recorded it. Its status is a ClprTypes.ReplyStatus. */
export interface RecordedReply {
  channelId: string;
  messageId: bigint;
  status: number;
  payload: string;
}

/** A MessageDispatched event on the destination's ClprService. Its status is a ClprTypes.ReplyStatus. */
export interface Dispatch {
  messageId: bigint;
  status: number;
  blockNumber: number;
  txHash: string;
}

/** What each side's application has recorded so far. */
export interface RecordCounts {
  /** Messages the destination's application has received. */
  deliveries: bigint;
  /** Replies the source's application has received. */
  replies: bigint;
}

function decode(data: string): string {
  try {
    return ethers.toUtf8String(data);
  } catch {
    return data;
  }
}

const sameId = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** A token unique to this moment, for payloads that must not match an earlier run's. */
export function runToken(): string {
  return `${Date.now()}-${ethers.hexlify(ethers.randomBytes(4)).slice(2)}`;
}

export class RecorderApps {
  private constructor(
    readonly channel: Channel,
    readonly source: ClprEvmFacet,
    readonly destination: ClprEvmFacet,
    private readonly sourceApp: ethers.Contract,
    private readonly destinationApp: ethers.Contract,
    private readonly sourceAppAddress: string,
    private readonly destinationAppAddress: string,
  ) {}

  /** Deploy an E2EApplication on each side for `channel`. */
  static async deploy(source: ClprEvmFacet, destination: ClprEvmFacet, channel: Channel): Promise<RecorderApps> {
    for (const side of [source, destination]) {
      if (side.service !== "solidity") throw new Error(`[clpr] ${side.network}: recording applications need the Solidity ClprService`);
    }
    const [sourceApp, destinationApp] = await Promise.all([
      source.deployClprContract("E2EApplication"),
      destination.deployClprContract("E2EApplication"),
    ]);
    const [sourceAddress, destinationAddress] = await Promise.all([sourceApp.getAddress(), destinationApp.getAddress()]);
    console.log(`[recorder-apps] ${source.network} -> ${destination.network} on channel "${channel.name}" (${channel.id})`);
    return new RecorderApps(channel, source, destination, sourceApp, destinationApp, sourceAddress, destinationAddress);
  }

  /** Arm the destination's application with the reply it gives every message from now on. */
  async arm(reply: string): Promise<void> {
    await this.destination.write(this.destinationApp, "setResponse", [utf8Hex(reply)]);
  }

  /** Send `payload` from the track to the destination's application: the id of the DATA message the source queued. */
  async send(payload: string): Promise<bigint> {
    const receipt = await this.source.write(this.sourceApp, "send", this.sendArgs(payload));
    const messageId = queuedMessageId(receipt);
    if (messageId === undefined) throw new Error(`[recorder-apps] the send of "${payload}" was mined without a DATA MessageQueued (tx ${receipt.hash})`);
    return messageId;
  }

  /** Send each of `payloads` at once from `sender`: how each send ended, in order. */
  sendAll(sender: BurstSender, payloads: readonly string[]): Promise<SendOutcome[]> {
    return sender.sendAll(this.sourceApp, "send", payloads.map((payload) => this.sendArgs(payload)));
  }

  async counts(): Promise<RecordCounts> {
    const [deliveries, replies] = await Promise.all([
      this.destinationApp.getMessageCallCount() as Promise<bigint>,
      this.sourceApp.getResponseCallCount() as Promise<bigint>,
    ]);
    return { deliveries, replies };
  }

  /** Wait until the destination's application has received at least `target` messages in all. */
  waitForDeliveries(target: bigint, timeoutMs: number, label: string): Promise<bigint> {
    return waitForCount(() => this.destinationApp.getMessageCallCount() as Promise<bigint>, target, timeoutMs, label);
  }

  /** Wait until the source's application has received at least `target` replies in all. */
  waitForReplies(target: bigint, timeoutMs: number, label: string): Promise<bigint> {
    return waitForCount(() => this.sourceApp.getResponseCallCount() as Promise<bigint>, target, timeoutMs, label);
  }

  /** The messages the destination's application recorded at indexes [from, from + count). */
  async deliveries(from: bigint, count: number): Promise<RecordedMessage[]> {
    const calls = await Promise.all(Array.from({ length: count }, (_, i) => this.destinationApp.messageCalls(from + BigInt(i))));
    return calls.map((call) => ({ channelId: String(call.channelId), payload: decode(call.messageData) }));
  }

  /** The replies the source's application recorded from index `from` on. */
  async replies(from = 0n): Promise<RecordedReply[]> {
    const total = (await this.sourceApp.getResponseCallCount()) as bigint;
    const calls = await Promise.all(Array.from({ length: Number(total - from) }, (_, i) => this.sourceApp.responseCalls(from + BigInt(i))));
    return calls.map((call) => ({
      channelId: String(call.channelId),
      messageId: call.messageId as bigint,
      status: Number(call.status),
      payload: decode(call.responseData),
    }));
  }

  /** Wait until the destination's application has recorded `payload` on the channel, at an index from `from` on: that index. */
  async waitDelivered(payload: string, from: bigint, label: string, timeoutMs = EVENT_WAIT_TIMEOUT_MS): Promise<bigint> {
    let found = -1n;
    await waitForCount(
      async () => {
        const count = (await this.destinationApp.getMessageCallCount()) as bigint;
        for (let index = from; index < count; index++) {
          const call = await this.destinationApp.messageCalls(index);
          if (sameId(String(call.channelId), this.channel.id) && decode(call.messageData) === payload) {
            found = index;
            return 1n;
          }
        }
        return 0n;
      },
      1n,
      timeoutMs,
      label,
    );
    return found;
  }

  /** Wait until the source's application has the reply to `messageId` on the channel, at an index from `from` on. */
  async waitReplied(messageId: bigint, from: bigint, label: string, timeoutMs = EVENT_WAIT_TIMEOUT_MS): Promise<RecordedReply> {
    let found: RecordedReply | undefined;
    await waitForCount(
      async () => {
        const count = (await this.sourceApp.getResponseCallCount()) as bigint;
        for (let index = from; index < count; index++) {
          const call = await this.sourceApp.responseCalls(index);
          if (sameId(String(call.channelId), this.channel.id) && (call.messageId as bigint) === messageId) {
            found = { channelId: String(call.channelId), messageId, status: Number(call.status), payload: decode(call.responseData) };
            return 1n;
          }
        }
        return 0n;
      },
      1n,
      timeoutMs,
      label,
    );
    return found!;
  }

  /** The destination ClprService's MessageDispatched events for the channel, from block `fromBlock` on. */
  async dispatches(fromBlock: number): Promise<Dispatch[]> {
    const service = this.destinationService();
    const toBlock = await this.destination.client.provider.getBlockNumber();
    const logs = (await service.queryFilter(service.filters.MessageDispatched(this.channel.id), fromBlock, toBlock)) as ethers.EventLog[];
    return logs.map((log) => ({
      messageId: log.args[1] as bigint,
      status: Number(log.args[2]),
      blockNumber: log.blockNumber,
      txHash: log.transactionHash,
    }));
  }

  /** Wait for the destination ClprService's MessageDispatched for `messageId` on the channel, from block `fromBlock` on. */
  async waitDispatched(messageId: bigint, fromBlock: number, timeoutMs = EVENT_WAIT_TIMEOUT_MS): Promise<Dispatch> {
    const log = await waitForEvent(
      this.destinationService(),
      "MessageDispatched",
      (l) => sameId(String(l.args[0]), this.channel.id) && (l.args[1] as bigint) === messageId,
      { fromBlock, timeoutMs },
    );
    return { messageId, status: Number(log.args[2]), blockNumber: log.blockNumber, txHash: log.transactionHash };
  }

  /**
   * Both ledgers' view of `channel` (by default the applications' own) from getChannel, and these
   * applications' records on it: the destination's deliveries, and the source's replies to messages
   * from `minMessageId` on.
   */
  state(opts: { channel?: Channel; minMessageId?: bigint } = {}): Promise<DeliveryState> {
    const channel = opts.channel ?? this.channel;
    return readDeliveryState({
      connectionId: channel.id,
      source: this.chain(this.source, this.sourceApp, this.sourceAppAddress, channel),
      destination: this.chain(this.destination, this.destinationApp, this.destinationAppAddress, channel),
      minMessageId: opts.minMessageId ?? 0n,
    });
  }

  private sendArgs(payload: string): unknown[] {
    return [this.source.serviceAddress, this.channel.id, this.channel.connectorId, this.destinationAppAddress, utf8Hex(payload)];
  }

  private destinationService(): ethers.Contract {
    return getClprServiceAt(this.destination.serviceAddress, this.destination.client.provider);
  }

  /** One side as bundle-capture reads it. */
  private chain(facet: ClprEvmFacet, app: ethers.Contract, appAddress: string, channel: Channel): PingPongChain {
    return {
      name: facet.network,
      provider: facet.client.provider,
      signer: facet.client.trackSigner(),
      serviceAddress: facet.serviceAddress,
      appAddress,
      app,
      connectionId: channel.id,
      connectorId: channel.connectorId,
    };
  }
}
