/**
 * Load through one channel (clpr/stress): a PingPong application
 * (clpr/test/fixtures/contracts) of the test's own on each side, the source's sending through its
 * Solidity ClprService and the destination's echoing every message as its reply, and a sender of the
 * case's own on the source (burst-sender.ts) that puts a batch of sends in flight at once.
 *
 * Replies are counted by the source application's ResponseReceived events on the channel, from a
 * case's first message id up: message ids rise per channel, so replies to earlier sends don't count.
 * While a wait for replies runs, a hard rejection in the relay logs fails it at once.
 */

import { ethers } from "ethers";
import { isBlockLagError } from "#shared/evm-signer.js";
import { scanForNewRejection, snapshotLogCursors } from "#shared/wait-for-response.js";
import { utf8Hex } from "./app-harness.js";
import type { BurstSender, SendOutcome } from "./burst-sender.js";
import type { Channel } from "./channels.js";
import type { ClprEvmFacet } from "./clpr-evm.js";

const HEARTBEAT_MS = 15_000;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export class LoadApps {
  private constructor(
    readonly channel: Channel,
    readonly source: ClprEvmFacet,
    private readonly sourceApp: ethers.Contract,
    private readonly targetAddress: string,
  ) {}

  /** Deploy a PingPong on each side for `channel`: the source's sends through its Solidity ClprService. */
  static async deploy(source: ClprEvmFacet, destination: ClprEvmFacet, channel: Channel): Promise<LoadApps> {
    if (source.service !== "solidity") throw new Error(`[load] ${source.network}: the sending application needs the Solidity ClprService`);
    const [sourceApp, targetApp] = await Promise.all([
      source.deployFixture("PingPong", "PingPong", [source.serviceAddress]),
      destination.deployFixture("PingPong", "PingPong", [destination.serviceAddress]),
    ]);
    console.log(`[load] ${source.network} -> ${destination.network} on channel "${channel.name}" (${channel.id})`);
    return new LoadApps(channel, source, sourceApp, await targetApp.getAddress());
  }

  /** The first source block a send made next can land in. */
  nextBlock(): Promise<number> {
    return this.source.nextBlock();
  }

  /** `count` pings to the destination's application, sent at once from `sender`: how each ended. */
  send(sender: BurstSender, count: number): Promise<SendOutcome[]> {
    const args = [this.channel.id, this.channel.connectorId, this.targetAddress, utf8Hex("ping")];
    return sender.sendAll(this.sourceApp, "serve", Array.from({ length: count }, () => args));
  }

  /** The source application's replies on the channel since `fromBlock`, to messages from `minMessageId` up. */
  async replyLogs(fromBlock: number, minMessageId: bigint): Promise<ethers.EventLog[]> {
    const toBlock = await this.source.client.provider.getBlockNumber();
    if (toBlock < fromBlock) return [];
    const logs = (await this.sourceApp.queryFilter(this.sourceApp.filters.ResponseReceived(this.channel.id), fromBlock, toBlock)) as ethers.EventLog[];
    return logs.filter((log) => (log.args[1] as bigint) >= minMessageId);
  }

  async replies(fromBlock: number, minMessageId: bigint): Promise<number> {
    return (await this.replyLogs(fromBlock, minMessageId)).length;
  }

  /**
   * Wait until the replies since `fromBlock` to messages from `minMessageId` up reach `target`, or
   * `timeoutMs` passes: the count reached either way. A hard rejection in the relay logs throws.
   */
  async waitForReplies(fromBlock: number, minMessageId: bigint, target: number, timeoutMs: number, pollIntervalMs = 3_000): Promise<number> {
    const startedAt = Date.now();
    const deadline = startedAt + timeoutMs;
    const rejectionCursors = snapshotLogCursors();
    let nextHeartbeatAt = startedAt + HEARTBEAT_MS;
    let count = 0;
    // A node a block behind its own head has no new replies yet: keep the last count.
    const poll = () =>
      this.replies(fromBlock, minMessageId).catch((err: unknown) => {
        if (isBlockLagError(err)) return count;
        throw err;
      });
    while (Date.now() < deadline) {
      count = await poll();
      if (count >= target) return count;
      const rejection = scanForNewRejection(rejectionCursors);
      if (rejection) {
        throw new Error(
          `Hard infra rejection detected while waiting for ${target} replies on channel ${this.channel.id} ` +
            `(received ${count}/${target}, ${Math.round((Date.now() - startedAt) / 1000)}s elapsed):\n` +
            `  ${rejection}\n` +
            `  This is a live log signal, not a polling timeout: delivery has stalled for real.`,
        );
      }
      if (Date.now() >= nextHeartbeatAt) {
        console.log(
          `[load] still waiting for replies on channel ${this.channel.id}: ${count}/${target}, ` +
            `${Math.round((Date.now() - startedAt) / 1000)}s elapsed`,
        );
        nextHeartbeatAt = Date.now() + HEARTBEAT_MS;
      }
      await sleep(pollIntervalMs);
    }
    return poll();
  }

  /**
   * Approximate latencies, in ms: the i-th send time paired with the block time of the reply to the
   * i-th message, in message-id order.
   */
  async replyLatencies(fromBlock: number, minMessageId: bigint, sendTimes: readonly number[]): Promise<number[]> {
    const logs = (await this.replyLogs(fromBlock, minMessageId)).sort((a, b) => Number((a.args[1] as bigint) - (b.args[1] as bigint)));
    const provider = this.source.client.provider;
    const latencies: number[] = [];
    for (let i = 0; i < Math.min(logs.length, sendTimes.length); i++) {
      const block = await provider.getBlock(logs[i].blockNumber);
      if (!block) continue;
      const latencyMs = Number(block.timestamp) * 1_000 - sendTimes[i];
      if (latencyMs > 0) latencies.push(latencyMs);
    }
    return latencies;
  }
}

export interface DriveResult {
  attempted: number;
  sent: number;
  /** Each error a refused send gave, with how many sends gave it. */
  errors: Map<string, number>;
  /** When each accepted send was confirmed queued. */
  sendTimes: number[];
  /** The lowest message id the drive queued: the floor its replies are counted from. */
  firstMessageId: bigint;
}

/**
 * Send pings while `keepGoing` holds, with at most `maxInFlight` queued and unanswered at once. Each
 * round sends as many at once as the window has room for (and `maxAttempts` allows); when the window
 * is full, it polls for replies every `backpressurePollMs` and waits instead of sending, so a slow
 * relay throttles the rate rather than inflating the error count.
 */
export async function drive(
  apps: LoadApps,
  sender: BurstSender,
  opts: {
    fromBlock: number;
    maxInFlight: number;
    keepGoing: (state: { attempted: number; sent: number }) => boolean;
    maxAttempts?: number;
    backpressurePollMs?: number;
  },
): Promise<DriveResult> {
  const { fromBlock, maxInFlight, keepGoing, maxAttempts, backpressurePollMs = 1_000 } = opts;
  const errors = new Map<string, number>();
  const sendTimes: number[] = [];
  let attempted = 0;
  let sent = 0;
  let firstMessageId: bigint | undefined;

  while (keepGoing({ attempted, sent })) {
    const answered = firstMessageId === undefined ? 0 : await apps.replies(fromBlock, firstMessageId);
    let room = maxInFlight - (sent - answered);
    if (maxAttempts !== undefined) room = Math.min(room, maxAttempts - attempted);
    if (room <= 0) {
      await sleep(backpressurePollMs);
      continue;
    }
    for (const outcome of await apps.send(sender, room)) {
      attempted++;
      if (outcome.ok && outcome.messageId !== undefined) {
        sent++;
        sendTimes.push(Date.now());
        if (firstMessageId === undefined || outcome.messageId < firstMessageId) firstMessageId = outcome.messageId;
      } else {
        const error = outcome.error ?? "unknown";
        errors.set(error, (errors.get(error) ?? 0) + 1);
      }
    }
  }
  return { attempted, sent, errors, sendTimes, firstMessageId: firstMessageId ?? 0n };
}
