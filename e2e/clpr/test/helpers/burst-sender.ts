/**
 * Sends that must be in flight together: a burst that queues at a source faster than its relay drains
 * it, or a window of sends kept full. The track's signers send one transaction at a time, each mined
 * before the next, so a burst goes out from an account of the case's own instead: a fresh identity
 * (`b.recipient`) on the source, funded by the track, whose sends take consecutive nonces and so can
 * all land in one block. No other process sends from it, so its nonces need no lock.
 *
 * Also how a send's message is found: the id of the DATA message the source's Solidity ClprService
 * queued for it, from the MessageQueued event in its receipt.
 */

import { ethers } from "ethers";
import type { Identity } from "#shared/chains/types.js";
import { withGasHeadroom } from "#shared/gas-headroom.js";
import type { ClprEvmFacet } from "./clpr-evm.js";
import { clprServiceMergedAbi } from "./contracts.js";
import { decodeError, summarizeErrors } from "./relay-drive.js";

/** How one send of a burst ended: the DATA message it queued, or why it didn't. */
export interface SendOutcome {
  ok: boolean;
  messageId?: bigint;
  error?: string;
}

/** ClprTypes.MessageType.DATA: a config update can queue a CONTROL message in the same receipt. */
const DATA = 0n;

let serviceInterface: ethers.Interface | undefined;

/** The id of the DATA message a Solidity ClprService queued in `receipt`, or undefined when it queued none. */
export function queuedMessageId(receipt: ethers.TransactionReceipt): bigint | undefined {
  serviceInterface ??= new ethers.Interface(clprServiceMergedAbi());
  for (const log of receipt.logs) {
    let parsed: ethers.LogDescription | null = null;
    try {
      parsed = serviceInterface.parseLog({ topics: [...log.topics], data: log.data });
    } catch {
      parsed = null;
    }
    if (parsed?.name === "MessageQueued" && (parsed.args[2] as bigint) === DATA) return parsed.args[1] as bigint;
  }
  return undefined;
}

/** The failed sends' errors, tallied most frequent first. */
export function tallyErrors(outcomes: readonly SendOutcome[]): string {
  const errors = new Map<string, number>();
  for (const { ok, error = "unknown" } of outcomes) if (!ok) errors.set(error, (errors.get(error) ?? 0) + 1);
  return summarizeErrors(errors);
}

/** Top `identity` up from the track to at least `funds` of the EVM's native unit, so it can pay for its own sends. */
export async function topUp(facet: ClprEvmFacet, identity: Identity, funds: bigint): Promise<void> {
  const balance = await facet.client.nativeBalance(identity);
  if (balance < funds) await facet.client.fund(identity, funds - balance);
}

export class BurstSender {
  private constructor(
    private readonly facet: ClprEvmFacet,
    private readonly signer: ethers.Wallet,
  ) {}

  /**
   * `identity` on `facet`'s network, topped up by the track to `coins` whole native coins: at the gas
   * prices of the local chains, one pays for thousands of CLPR sends.
   */
  static async fund(facet: ClprEvmFacet, identity: Identity, coins = 1): Promise<BurstSender> {
    await topUp(facet, identity, ethers.parseUnits(String(coins), facet.client.nativeDecimals));
    return new BurstSender(facet, facet.client.signerFor(identity));
  }

  get address(): string {
    return this.signer.address;
  }

  /**
   * `contract.method(...args)` for each of `calls`, sent from this account at once: every call is
   * estimated first, so one that would revert takes no nonce and reports its decoded revert, and the
   * rest go out back to back on consecutive nonces. Each is then awaited: the DATA message it queued,
   * or why it failed, in the order of `calls`.
   */
  async sendAll(contract: ethers.Contract, method: string, calls: readonly (readonly unknown[])[]): Promise<SendOutcome[]> {
    const { client } = this.facet;
    const fn = (contract.connect(this.signer) as ethers.Contract).getFunction(method);
    const fixed = client.gasOverrides("appCall");
    // A CLPR send costs more as the queue grows inside the block, so an estimated limit gets headroom.
    const limits = await Promise.allSettled(
      calls.map(async (args) => (fixed.gasLimit != null ? BigInt(fixed.gasLimit) : withGasHeadroom(await fn.estimateGas(...args)))),
    );
    let nonce = await this.nextNonce();
    const outcomes: Promise<SendOutcome>[] = [];
    for (const [i, args] of calls.entries()) {
      const limit = limits[i];
      if (limit.status === "rejected") {
        outcomes.push(Promise.resolve({ ok: false, error: decodeError(limit.reason) }));
        continue;
      }
      let tx: ethers.ContractTransactionResponse;
      try {
        tx = (await fn(...args, { ...fixed, gasLimit: limit.value, nonce })) as ethers.ContractTransactionResponse;
      } catch (err) {
        outcomes.push(Promise.resolve({ ok: false, error: decodeError(err) }));
        // Whether the node took it is unknown: ask, so the next send neither reuses its nonce nor leaves a gap.
        nonce = await this.nextNonce();
        continue;
      }
      nonce += 1;
      outcomes.push(
        client.waitFinal(tx).then(
          (receipt): SendOutcome => {
            if (!receipt.ok) return { ok: false, error: `reverted on chain (tx ${tx.hash})` };
            const messageId = queuedMessageId(receipt.raw);
            return messageId === undefined ? { ok: false, error: "mined without a DATA MessageQueued" } : { ok: true, messageId };
          },
          (err): SendOutcome => ({ ok: false, error: decodeError(err) }),
        ),
      );
    }
    return Promise.all(outcomes);
  }

  /** The next nonce: Besu's pending count can lag a transaction it has just accepted, so the larger of the two counts. */
  private async nextNonce(): Promise<number> {
    const provider = this.facet.client.provider;
    const [mined, pending] = await Promise.all([
      provider.getTransactionCount(this.signer.address, "latest"),
      provider.getTransactionCount(this.signer.address, "pending"),
    ]);
    return Math.max(mined, pending);
  }
}
