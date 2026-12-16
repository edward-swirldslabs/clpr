/**
 * Reads of a Hiero network's Mirror Node REST API, which stage 2 forwards (MIRROR_REST_URL): what an
 * account paid for, as the records Hiero wrote say.
 *
 * Mirror Node imports each block a few seconds after consensus, so a read of a time window first waits
 * until it has imported a block that ends after the window.
 */

import { mirrorRestUrl } from "#shared/chains.js";
import type { HieroHapiClient } from "#shared/chains/hiero-hapi.js";
import { sleep } from "#shared/retry.js";

/** The account `client`'s node pays its own transactions from: the node account its HAPI connection names. */
export function nodeAccountOf(client: HieroHapiClient): string {
  return client.hapi.nodeAccountId;
}

/** A transaction as Mirror Node lists it. */
export interface MirrorTransaction {
  /** `<seconds>.<nanoseconds>` */
  consensusTimestamp: string;
  /** The transaction type, upper case: `CLPRSUBMITBUNDLE`. */
  name: string;
  /** Its response code: `CLPR_NO_PROGRESS`. */
  result: string;
  /** Tinybars. */
  chargedFee: number;
  /** The account that paid for it. */
  payer: string;
}

interface TransactionsPage {
  transactions: { consensus_timestamp: string; name: string; result: string; charged_tx_fee: number; transaction_id: string }[];
  links: { next: string | null };
}

/** A wall-clock time in Mirror Node's timestamp form. */
export function mirrorTimestamp(ms: number): string {
  const seconds = Math.floor(ms / 1000);
  return `${seconds}.${String((ms - seconds * 1000) * 1_000_000).padStart(9, "0")}`;
}

/** `<seconds>.<nanoseconds>` as nanoseconds, to compare. */
function nanos(timestamp: string): bigint {
  const [seconds, fraction = "0"] = timestamp.split(".");
  return BigInt(seconds) * 1_000_000_000n + BigInt(fraction.padEnd(9, "0"));
}

async function get<T>(url: string): Promise<T> {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`[mirror-rest] GET ${url}: HTTP ${response.status}`);
  return (await response.json()) as T;
}

/** Wait until Mirror Node has imported a block that ends at or after `ms`. */
export async function waitForImport(ms: number, timeoutMs = 60_000): Promise<void> {
  const want = nanos(mirrorTimestamp(ms));
  const deadline = Date.now() + timeoutMs;
  let last = "none";
  for (;;) {
    try {
      const { blocks } = await get<{ blocks: { timestamp: { to: string } }[] }>(`${mirrorRestUrl()}/blocks?order=desc&limit=1`);
      last = blocks[0]?.timestamp.to ?? "none";
      if (blocks[0] && nanos(blocks[0].timestamp.to) >= want) return;
    } catch (err) {
      last = (err as Error).message;
    }
    if (Date.now() > deadline) {
      throw new Error(`[mirror-rest] Mirror Node imported no block ending after ${mirrorTimestamp(ms)} within ${timeoutMs}ms (last: ${last})`);
    }
    await sleep(2_000);
  }
}

/** The failed transactions `payer` paid for, reached consensus in [fromMs, toMs), oldest first. */
export async function failedTransactionsPaidBy(payer: string, fromMs: number, toMs: number): Promise<MirrorTransaction[]> {
  await waitForImport(toMs);
  const query =
    `account.id=${payer}&result=fail&order=asc&limit=100` +
    `&timestamp=gte:${mirrorTimestamp(fromMs)}&timestamp=lt:${mirrorTimestamp(toMs)}`;
  const found: MirrorTransaction[] = [];
  let url: string | null = `${mirrorRestUrl()}/transactions?${query}`;
  while (url) {
    const page: TransactionsPage = await get<TransactionsPage>(url);
    for (const tx of page.transactions) {
      // account.id matches every transaction the account takes part in; keep the ones it paid for.
      const txPayer = tx.transaction_id.split("-")[0];
      if (txPayer !== payer) continue;
      found.push({ consensusTimestamp: tx.consensus_timestamp, name: tx.name, result: tx.result, chargedFee: tx.charged_tx_fee, payer: txPayer });
    }
    url = page.links.next ? new URL(page.links.next, mirrorRestUrl()).toString() : null;
  }
  return found;
}
