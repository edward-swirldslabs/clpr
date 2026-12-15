import { ethers } from "ethers";
import { gasSendContext } from "./gas-headroom.js";
import {
  NONCE_RETRY_ATTEMPTS,
  NONCE_RETRY_DELAY_MS,
  TX_TIMEOUT_RECHECK_ATTEMPTS,
  TX_TIMEOUT_RECHECK_DELAY_MS,
  TX_WAIT_TIMEOUT_MS,
} from "./timeouts.js";

/**
 * Creates an EVM signer pair for back-to-back transactions.
 *
 * Returns a raw Wallet alongside a NonceManager-wrapped signer. Use `wallet`
 * for ECDSA signing key operations (.signingKey.sign, .address); use `txSigner`
 * for all Contract deployments and sendTransaction calls. The NonceManager
 * tracks nonces locally so consecutive sends don't collide — Besu's
 * eth_getTransactionCount("pending") can lag receipt visibility and return a
 * stale nonce for the next tx, causing NONCE_EXPIRED.
 */
export function makeEvmSigner(
  pk: string,
  provider: ethers.JsonRpcProvider,
): { wallet: ethers.Wallet; txSigner: ethers.NonceManager } {
  const wallet = new ethers.Wallet(pk, provider);
  return { wallet, txSigner: new ethers.NonceManager(wallet) };
}

/** True for the nonce/sequence desync shapes emitted by EVM nodes and ethers. */
export function isNonceError(err: unknown): boolean {
  const e = err as { code?: string; message?: string; info?: unknown; error?: unknown };
  if (e?.code === "NONCE_EXPIRED" || e?.code === "REPLACEMENT_UNDERPRICED") return true;
  // JSON.stringify throws "Do not know how to serialize a BigInt" on the BigInt values
  // ethers v6 embeds in err.info/err.error; a BigInt-safe replacer keeps this predicate
  // from crashing and masking the real underlying transaction error.
  const safe = (v: unknown): string =>
    JSON.stringify(v ?? "", (_k, val) => (typeof val === "bigint" ? val.toString() : val));
  const haystack = `${e?.message ?? ""} ${safe(e?.info)} ${safe(e?.error)}`;
  return /nonce (?:too low|has already been used|below sender)|incorrect account sequence/i.test(
    haystack,
  );
}

/**
 * True when a JSON-RPC node hands back a not-yet-finalized ("pending") block
 * for `"latest"` — ethers' block formatter requires a non-null `hash` and
 * throws BAD_DATA instead. Observed against Besu immediately after a chain
 * comes up: the RPC endpoint starts accepting requests fractionally before
 * the node has a real head block to report.
 */
export function isPendingHeadBlockError(err: unknown): boolean {
  const e = err as { code?: string; shortMessage?: string; message?: string } | undefined;
  return e?.code === "BAD_DATA" && /value\.hash/i.test(e?.shortMessage ?? e?.message ?? "");
}

/**
 * The node refused a read for a block it hasn't caught up to yet in either shape seen in CI:
 * - "requested height 3239 is not yet available; safe latest is 3238";
 * - eth_getLogs refused with -32602 Invalid params for a range that starts one block past its end: the
 *   head the caller read is a block behind the block it scans from, so there is nothing new yet.
 * The chain is fine; the same read succeeds a moment later.
 */
export function isBlockLagError(err: unknown): boolean {
  const e = err as { message?: string; info?: unknown; error?: { code?: unknown }; payload?: { method?: string; params?: unknown[] } };
  const safe = (v: unknown): string =>
    JSON.stringify(v ?? "", (_k, val) => (typeof val === "bigint" ? val.toString() : val));
  if (/requested height \d+ is not yet available/i.test(`${e?.message ?? ""} ${safe(e?.info)} ${safe(e?.error)}`)) return true;
  if (e?.error?.code !== -32602 || e.payload?.method !== "eth_getLogs") return false;
  const { fromBlock, toBlock } = (e.payload.params?.[0] ?? {}) as { fromBlock?: unknown; toBlock?: unknown };
  const quantity = (v: unknown) => (typeof v === "string" && /^0x[0-9a-f]+$/i.test(v) ? BigInt(v) : undefined);
  const [from, to] = [quantity(fromBlock), quantity(toBlock)];
  return from !== undefined && to !== undefined && from === to + 1n;
}

/**
 * Run a transaction-producing async op, retrying on errors known to be safe
 * to retry before anything has been broadcast: a nonce-desync (self-healed by
 * resetting the NonceManager — see below) or a chain reporting a pending head
 * block right after startup (see isPendingHeadBlockError). Both are validated
 * during gas estimation / fee-data population, before the tx is signed or
 * sent, so retrying can't double-submit.
 *
 * A long-lived NonceManager can drift out of sync with Besu across many
 * back-to-back deploys (observed: the manager hands out a nonce one below
 * the chain's, so eth_estimateGas rejects with NONCE_EXPIRED before anything
 * is sent). On such an error we `reset()` the manager — which drops its
 * cached base + delta so the next call re-queries eth_getTransactionCount —
 * wait briefly for Besu's pending count to settle, and retry.
 */
export async function withNonceRetry<T>(
  signer: ethers.NonceManager,
  label: string,
  run: () => Promise<T>,
  opts: { attempts?: number; delayMs?: number } = {},
): Promise<T> {
  const attempts = opts.attempts ?? NONCE_RETRY_ATTEMPTS;
  const delayMs = opts.delayMs ?? NONCE_RETRY_DELAY_MS;
  let lastErr: unknown;
  for (let i = 1; i <= attempts; i++) {
    try {
      return await run();
    } catch (err) {
      lastErr = err;
      const nonceDesync = isNonceError(err);
      const pendingHead = !nonceDesync && isPendingHeadBlockError(err);
      if ((!nonceDesync && !pendingHead) || i === attempts) throw err;
      if (nonceDesync) signer.reset();
      const reason = nonceDesync ? "nonce desync" : "chain not ready (pending head block)";
      console.log(
        `[nonce-retry ${label}] ${reason} (attempt ${i}/${attempts}); ` +
        `${nonceDesync ? "reset NonceManager + " : ""}retry in ${delayMs}ms`,
      );
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
  throw lastErr;
}

/**
 * Run a send that reads its nonce from the node, retrying when the node answers with a nonce error
 * or a null head block. The error comes back before the transaction is accepted, so a retry can't
 * double-submit: the next attempt re-reads the account's nonce once the node's view has caught up
 * (Besu's `pending` count can lag a transaction it has just mined, and a stale read is refused as
 * "nonce too low").
 * A null head block (isPendingHeadBlockError) comes from the fee data the send populates before it
 * signs: ethers' getFeeData formats the `"latest"` block without a null check. `run` must be
 * a whole `sendTransaction`, where nothing after the broadcast formats a block.
 * Unlike withNonceRetry this needs no NonceManager, so plain wallets and LockedSigner can use it.
 */
export async function retryOnNonceError<T>(
  label: string,
  run: () => Promise<T>,
  opts: { attempts?: number; delayMs?: number } = {},
): Promise<T> {
  const attempts = opts.attempts ?? NONCE_RETRY_ATTEMPTS;
  const delayMs = opts.delayMs ?? NONCE_RETRY_DELAY_MS;
  for (let i = 1; ; i++) {
    try {
      return await run();
    } catch (err) {
      const nonce = isNonceError(err);
      if ((!nonce && !isPendingHeadBlockError(err)) || i >= attempts) throw err;
      const reason = nonce ? "nonce error" : "chain not ready (pending head block)";
      // A pending head block re-runs the whole send, fee data included; only a nonce error re-reads the nonce.
      const next = nonce ? "re-reading the nonce" : "retrying the send";
      console.log(`[nonce-retry ${label}] ${reason} (attempt ${i}/${attempts}); ${next} in ${delayMs}ms`);
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
}

/**
 * Default timeout (ms) for waiting on a transaction receipt. Plain
 * `tx.wait()` has no timeout by default: a wedged connection (e.g. a stalled
 * `kubectl port-forward` keep-alive socket — the underlying TCP connection
 * goes silent with no FIN/RST, so new connections work fine but the one the
 * pending request is on never resolves) leaves it hanging forever with zero
 * feedback, even after the transaction has long since been mined. Passing a
 * timeout to `wait()` turns that into a fail-fast TIMEOUT error rather than
 * an indefinite hang. Value + recheck settings are centralized in
 * lib/timeouts.ts.
 */
export const DEFAULT_WAIT_TIMEOUT_MS = TX_WAIT_TIMEOUT_MS;

/** How many times to re-check the chain directly after a wait() timeout before giving up. */
const TIMEOUT_RECHECK_ATTEMPTS = TX_TIMEOUT_RECHECK_ATTEMPTS;
/** Delay between post-timeout rechecks (ms). */
const TIMEOUT_RECHECK_DELAY_MS = TX_TIMEOUT_RECHECK_DELAY_MS;

function isTimeoutError(err: unknown): boolean {
  return (err as { code?: string } | undefined)?.code === "TIMEOUT";
}

/**
 * A mined revert reaches the test as a CALL_EXCEPTION with `data=null`: ethers reads the receipt,
 * which carries no revert data. Replay the call to recover it, so a flaky revert in CI is
 * diagnosable from the log alone. Every probe is best-effort (Hiero's relay has no historical
 * eth_call) and never changes the error the caller sees.
 * Never trace the transaction (`debug_traceTransaction`): tracing a relay bundle tx can drive Besu into
 * `OutOfMemoryError` and halt block production.
 */
async function logRevertDiagnostics(
  tx: ethers.TransactionResponse,
  receipt: ethers.TransactionReceipt | null,
): Promise<void> {
  const tag = `[revert-diagnostics] tx ${tx.hash}`;
  try {
    const provider = tx.provider;
    const mined = receipt ?? (await provider.getTransactionReceipt(tx.hash));
    if (!mined) return;
    console.error(
      `${tag} block ${mined.blockNumber} index ${mined.index} from ${tx.from} to ${tx.to} ` +
        `gasUsed ${mined.gasUsed} gasLimit ${tx.gasLimit} nonce ${tx.nonce} selector ${tx.data.slice(0, 10)}`,
    );
    const request = { from: tx.from, to: tx.to, data: tx.data, value: tx.value, gasLimit: tx.gasLimit };
    for (const [label, blockTag] of [
      ["state before its block", mined.blockNumber - 1],
      ["latest state", "latest"],
    ] as const) {
      try {
        await provider.call({ ...request, blockTag });
        console.error(`${tag} replay on ${label}: succeeded`);
      } catch (replayErr) {
        const e = replayErr as { data?: string | null; shortMessage?: string };
        console.error(`${tag} replay on ${label}: reverted data=${e.data ?? "none"} (${e.shortMessage ?? "n/a"})`);
      }
    }
    const sent = gasSendContext(tx.hash);
    if (sent) {
      console.error(
        `${tag} sized from an estimate of ${sent.estimate} taken at head block ${sent.estimatedAtBlock} ` +
          `(limit ${sent.gasLimit}), mined in block ${mined.blockNumber}`,
      );
    }
    // What the call needs on each state: the replays above say only whether the limit was enough. Sent raw:
    // ethers' estimateGas drops the block tag, so both estimates would be on the latest state.
    const unlimited = { from: tx.from, to: tx.to, data: tx.data, value: ethers.toQuantity(tx.value) };
    for (const [label, blockTag] of [
      ["state before its block", ethers.toQuantity(mined.blockNumber - 1)],
      ["latest state", "latest"],
    ] as const) {
      try {
        if (!(provider instanceof ethers.JsonRpcApiProvider)) break;
        const needed = BigInt(await provider.send("eth_estimateGas", [unlimited, blockTag]));
        console.error(`${tag} estimateGas on ${label}: ${needed}`);
      } catch (estErr) {
        const e = estErr as { data?: string | null; shortMessage?: string };
        console.error(`${tag} estimateGas on ${label}: reverted data=${e.data ?? "none"} (${e.shortMessage ?? "n/a"})`);
      }
    }
    try {
      const block = await provider.getBlock(mined.blockNumber, true);
      console.error(`${tag} block ${mined.blockNumber} gasUsed ${block?.gasUsed} of ${block?.gasLimit}`);
      for (const t of block?.prefetchedTransactions ?? []) {
        // Every sibling's outcome, not just the ones ahead of ours: the order in a block is the sequencer's.
        let outcome = "no receipt";
        try {
          const r = await provider.getTransactionReceipt(t.hash);
          if (r) outcome = `status ${r.status} gasUsed ${r.gasUsed} logs ${r.logs.length}`;
        } catch {
          /* no receipt for it */
        }
        console.error(
          `${tag} block ${mined.blockNumber} #${t.index}${t.hash === tx.hash ? " (this tx)" : ""} ` +
            `${t.from}->${t.to ?? "create"} ${t.data.slice(0, 10)} nonce ${t.nonce} gasLimit ${t.gasLimit}: ${outcome}`,
        );
      }
    } catch {
      /* no block listing */
    }
  } catch (diagErr) {
    console.error(`${tag} diagnostics failed: ${(diagErr as Error).message}`);
  }
}

/**
 * Wait for a transaction to be mined, tolerating a wedged wait() rather than
 * treating a timeout as a failed transaction. A TIMEOUT here (see
 * DEFAULT_WAIT_TIMEOUT_MS) only means the specific connection wait() was
 * polling on stalled — it says nothing about whether the transaction itself
 * succeeded (it usually has: submission already got past gas estimation and
 * broadcast). So on TIMEOUT we warn loudly and re-check the chain directly
 * via a fresh getTransactionReceipt call (bypassing whatever connection was
 * stuck) a few times before concluding it's a genuine hang. `wait` is the
 * first, timed wait (default: tx.wait, which also throws on a revert).
 */
async function waitForReceipt(
  tx: ethers.TransactionResponse,
  timeoutMs: number,
  wait: () => Promise<ethers.TransactionReceipt | null> = () => tx.wait(1, timeoutMs),
): Promise<ethers.TransactionReceipt> {
  try {
    const receipt = await wait();
    if (!receipt) throw new Error(`Transaction ${tx.hash} yielded no receipt`);
    return receipt;
  } catch (err) {
    if ((err as { code?: string } | undefined)?.code === "CALL_EXCEPTION") {
      await logRevertDiagnostics(tx, (err as { receipt?: ethers.TransactionReceipt | null }).receipt ?? null);
    }
    if (!isTimeoutError(err) && !isBlockLagError(err)) throw err;
    console.warn(
      isTimeoutError(err)
        ? `[wait-timeout] tx ${tx.hash} did not confirm within ${timeoutMs}ms — this usually means the ` +
            `connection stalled (e.g. a kubectl port-forward keep-alive going quiet), not that the tx failed. ` +
            `Re-checking the chain directly...`
        : `[wait-timeout] tx ${tx.hash}: the node is behind the block it was asked for — re-checking the chain directly...`,
    );
    for (let attempt = 1; attempt <= TIMEOUT_RECHECK_ATTEMPTS; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, TIMEOUT_RECHECK_DELAY_MS));
      const receipt = await tx.provider.getTransactionReceipt(tx.hash).catch((recheckErr: unknown) => {
        if (isBlockLagError(recheckErr)) return null;
        throw recheckErr;
      });
      if (receipt) {
        console.warn(
          `[wait-timeout] tx ${tx.hash} had actually confirmed (block ${receipt.blockNumber}) — continuing.`,
        );
        return receipt;
      }
      console.warn(
        `[wait-timeout] tx ${tx.hash} still not visible on recheck ${attempt}/${TIMEOUT_RECHECK_ATTEMPTS}`,
      );
    }
    throw err;
  }
}

/**
 * Wait for a transaction to be mined, whatever its status: a revert is left to whoever later waits
 * on the response. Same recheck on a stalled connection as waitTx.
 */
export function waitMined(
  tx: ethers.TransactionResponse,
  timeoutMs = DEFAULT_WAIT_TIMEOUT_MS,
): Promise<ethers.TransactionReceipt> {
  return waitForReceipt(tx, timeoutMs, () => tx.provider.waitForTransaction(tx.hash, 1, timeoutMs));
}

/** Wait for a transaction response to be mined and require status=1. */
export async function waitTx(
  txish: ethers.TransactionResponse | Promise<ethers.TransactionResponse>,
  timeoutMs = DEFAULT_WAIT_TIMEOUT_MS,
): Promise<ethers.TransactionReceipt> {
  const tx = await txish;
  const receipt = await waitForReceipt(tx, timeoutMs);
  if (receipt.status !== 1) throw new Error(`Transaction ${tx.hash} reverted`);
  return receipt;
}

/** Run a tx-producing op with nonce retry, then wait for a successful receipt. */
export async function waitTxWithNonceRetry(
  signer: ethers.NonceManager,
  label: string,
  run: () => Promise<ethers.TransactionResponse>,
  timeoutMs = DEFAULT_WAIT_TIMEOUT_MS,
): Promise<ethers.TransactionReceipt> {
  const tx = await withNonceRetry(signer, label, run);
  return await waitTx(tx, timeoutMs);
}

/**
 * Wait for a contract deployment to be mined, with the same timeout +
 * recheck-on-timeout resilience as waitTx. `contract.waitForDeployment()`
 * itself calls the deployment tx's `.wait()` with no timeout, so it inherits
 * the same silent-hang risk.
 */
export async function waitForDeploymentWithTimeout<T extends ethers.BaseContract>(
  contract: T,
  timeoutMs = DEFAULT_WAIT_TIMEOUT_MS,
): Promise<T> {
  const deployTx = contract.deploymentTransaction();
  if (!deployTx) {
    // No deployment tx on this runner (e.g. already-deployed instance) — fall
    // back to the untimed default, which resolves immediately in that case.
    await contract.waitForDeployment();
    return contract;
  }
  const receipt = await waitForReceipt(deployTx, timeoutMs);
  if (receipt.status !== 1) throw new Error(`Deployment tx ${deployTx.hash} reverted`);
  return contract;
}
