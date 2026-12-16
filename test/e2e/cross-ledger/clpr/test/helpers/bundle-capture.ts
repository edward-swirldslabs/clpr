import { ethers } from "ethers";
import { expect } from "vitest";

import { waitTx } from "#shared/evm-signer.js";
import { scanForNewRejection, snapshotLogCursors } from "#shared/wait-for-response.js";
import { getClprServiceAt } from "./contracts.js";
import { decodeError } from "./relay-drive.js";
import type { PingPongChain } from "./pingpong-fixture.js";

const SUBMIT_BUNDLE_INTERFACE = new ethers.Interface([
  "function submitBundle(bytes32 connectionId, bytes proofBytes)",
]);
const SUBMIT_BUNDLE_SELECTOR =
  SUBMIT_BUNDLE_INTERFACE.getFunction("submitBundle")?.selector ??
  (() => {
    throw new Error("submitBundle ABI fragment is missing");
  })();

const CAPTURE_POLL_INTERVAL_MS = 1_000;
const HEARTBEAT_MS = 15_000;
// Expected-revert submissions cannot use estimateGas, so use a fixed ceiling
// that leaves enough gas for bundle processing without reserving nearly a full block.
const SUBMIT_BUNDLE_GAS_LIMIT_CEILING = 20_000_000n;

export interface CapturedRelayBundle {
  txHash: string;
  blockNumber: number;
  connectionId: string;
  proofBytes: string;
  calldata: string;
}

export async function captureRelayBundle(opts: {
  provider: ethers.JsonRpcProvider;
  serviceAddress: string;
  connectionId: string;
  fromBlock: number;
  deadlineMs: number;
}): Promise<CapturedRelayBundle> {
  const { provider, serviceAddress, connectionId, fromBlock, deadlineMs } = opts;
  const target = ethers.getAddress(serviceAddress);
  const wantedConnection = connectionId.toLowerCase();
  const startedAt = Date.now();
  const deadline = startedAt + deadlineMs;
  const rejectionCursors = snapshotLogCursors();
  let nextBlock = fromBlock;
  let lastHead = fromBlock - 1;
  let nextHeartbeatAt = startedAt + HEARTBEAT_MS;

  console.log(
    `[bundle-capture] scanning ${target} for submitBundle(${connectionId}) from block ${fromBlock}`,
  );

  while (Date.now() < deadline) {
    lastHead = await provider.getBlockNumber();

    while (nextBlock <= lastHead) {
      const block = await provider.getBlock(nextBlock, true);
      if (!block) break;

      let transactions: ethers.TransactionResponse[];
      try {
        transactions = block.prefetchedTransactions;
      } catch {
        const fetched = await Promise.all(
          block.transactions.map((hash) => provider.getTransaction(hash)),
        );
        transactions = fetched.filter(
          (tx): tx is ethers.TransactionResponse => tx !== null,
        );
      }

      for (const tx of transactions) {
        if (!tx.to || ethers.getAddress(tx.to) !== target) continue;
        if (!tx.data.toLowerCase().startsWith(SUBMIT_BUNDLE_SELECTOR.toLowerCase())) continue;

        let decoded: ethers.Result;
        try {
          decoded = SUBMIT_BUNDLE_INTERFACE.decodeFunctionData("submitBundle", tx.data);
        } catch {
          continue;
        }
        const decodedConnection = String(decoded[0]);
        if (decodedConnection.toLowerCase() !== wantedConnection) continue;
        const receipt = await provider.getTransactionReceipt(tx.hash);
        if (!receipt || receipt.status !== 1) continue;

        const proofBytes = String(decoded[1]);
        console.log(
          `[bundle-capture] captured ${tx.hash} at block ${block.number} ` +
            `(${ethers.getBytes(proofBytes).length} proof bytes)`,
        );
        return {
          txHash: tx.hash,
          blockNumber: block.number,
          connectionId: decodedConnection,
          proofBytes,
          calldata: tx.data,
        };
      }
      nextBlock++;
    }

    const rejection = scanForNewRejection(rejectionCursors);
    if (rejection) {
      throw new Error(
        `Hard infra rejection detected while capturing submitBundle(${connectionId}):\n` +
          `  ${rejection}`,
      );
    }

    if (Date.now() >= nextHeartbeatAt) {
      console.log(
        `[bundle-capture] still scanning for ${connectionId} — blocks ${fromBlock}-${lastHead}, ` +
          `${Math.round((Date.now() - startedAt) / 1000)}s elapsed`,
      );
      nextHeartbeatAt = Date.now() + HEARTBEAT_MS;
    }

    const remainingMs = deadline - Date.now();
    if (remainingMs > 0) {
      await new Promise((resolve) =>
        setTimeout(resolve, Math.min(CAPTURE_POLL_INTERVAL_MS, remainingMs)),
      );
    }
  }

  throw new Error(
    `Timed out after ${deadlineMs}ms capturing submitBundle(${connectionId}) to ${target}; ` +
      `scanned blocks ${fromBlock}-${lastHead}`,
  );
}

interface ContractRevertLike {
  code?: string;
  receipt?: ethers.TransactionReceipt;
}

function isContractRevert(err: unknown): err is ContractRevertLike {
  if (typeof err !== "object" || err === null) return false;
  return (err as ContractRevertLike).code === "CALL_EXCEPTION";
}

function replayedContractRevert(
  err: unknown,
  replayErr: unknown,
  receipt: ethers.TransactionReceipt,
): Error & ContractRevertLike {
  const name = decodeError(replayErr);
  const wrapped = new Error(`submitBundle reverted with ${name}`, { cause: err }) as Error &
    ContractRevertLike & {
      revert: { name: string };
      data?: unknown;
    };
  wrapped.code = "CALL_EXCEPTION";
  wrapped.receipt = receipt;
  wrapped.revert = { name };
  wrapped.data = (replayErr as { data?: unknown } | null)?.data;
  return wrapped;
}

export async function submitBundleRaw(opts: {
  signer: ethers.Signer;
  serviceAddress: string;
  connectionId: string;
  proofBytes: string;
}): Promise<ethers.TransactionReceipt> {
  const { signer, serviceAddress, connectionId, proofBytes } = opts;
  const provider = signer.provider;
  if (!provider) throw new Error("Bundle submitter has no provider attached");

  const from = await signer.getAddress();
  const calldata = SUBMIT_BUNDLE_INTERFACE.encodeFunctionData("submitBundle", [
    connectionId,
    proofBytes,
  ]);
  const latestBlock = await provider.getBlock("latest");
  if (!latestBlock) throw new Error("Cannot read the latest block gas limit");
  const blockGasLimit = latestBlock.gasLimit * 9n / 10n;
  const gasLimit =
    blockGasLimit < SUBMIT_BUNDLE_GAS_LIMIT_CEILING
      ? blockGasLimit
      : SUBMIT_BUNDLE_GAS_LIMIT_CEILING;

  let tx: ethers.TransactionResponse | undefined;
  try {
    tx = await signer.sendTransaction({
      to: serviceAddress,
      data: calldata,
      gasLimit,
    });
    return await waitTx(tx);
  } catch (err) {
    const errorReceipt = isContractRevert(err) ? err.receipt : undefined;
    const receipt =
      errorReceipt ??
      (tx ? await provider.getTransactionReceipt(tx.hash).catch(() => null) : null);
    if (!receipt || receipt.status !== 0) throw err;

    try {
      await provider.call({
        to: serviceAddress,
        from,
        data: calldata,
        gasLimit,
        blockTag: receipt.blockNumber,
      });
    } catch (replayErr) {
      if (!isContractRevert(replayErr)) throw replayErr;
      throw replayedContractRevert(err, replayErr, receipt);
    }
    throw err;
  }
}

export interface ClprRevertObservation {
  name: string;
  error: unknown;
  receipt?: ethers.TransactionReceipt;
}

export async function expectClprRevert(
  promise: Promise<unknown>,
  allowedNames: readonly string[] | ReadonlySet<string>,
): Promise<ClprRevertObservation> {
  let observed: unknown;
  try {
    await promise;
  } catch (err) {
    observed = err;
  }

  expect(observed, "expected a contract revert, but the call succeeded").toBeDefined();
  expect(
    isContractRevert(observed),
    `expected CALL_EXCEPTION, got ${decodeError(observed)}`,
  ).toBe(true);

  const name = decodeError(observed);
  const allowed = new Set(allowedNames).has(name);
  expect(
    allowed,
    `expected one of [${[...allowedNames].join(", ")}], got ${name}`,
  ).toBe(true);
  console.log(`[clpr-revert] observed ${name}`);

  return {
    name,
    error: observed,
    receipt: (observed as ContractRevertLike).receipt,
  };
}

export interface DeliveryState {
  destinationDeliveryCount: bigint;
  sourceResponseCount: bigint;
  sourceConnectionStatus: number;
  destinationConnectionStatus: number;
  sourceNextMessageId: bigint;
  sourceAckedMessageId: bigint;
  sourceReceivedMessageId: bigint;
  destinationNextMessageId: bigint;
  destinationAckedMessageId: bigint;
  destinationReceivedMessageId: bigint;
}

async function countDestinationDeliveries(
  app: ethers.Contract,
  connectionId: string,
  fromDeliveryIndex: bigint,
): Promise<bigint> {
  const count = (await app.getMessageCallCount()) as bigint;
  let matching = 0n;
  for (let index = fromDeliveryIndex; index < count; index++) {
    const call = await app.messageCalls(index);
    if (String(call.channelId).toLowerCase() === connectionId.toLowerCase()) matching++;
  }
  return matching;
}

async function countSourceResponses(
  app: ethers.Contract,
  connectionId: string,
  minMessageId: bigint,
  fromResponseIndex: bigint,
): Promise<bigint> {
  const count = (await app.getResponseCallCount()) as bigint;
  let matching = 0n;
  for (let index = fromResponseIndex; index < count; index++) {
    const call = await app.responseCalls(index);
    if (
      String(call.channelId).toLowerCase() === connectionId.toLowerCase() &&
      (call.messageId as bigint) >= minMessageId
    ) {
      matching++;
    }
  }
  return matching;
}

export async function readDeliveryState(opts: {
  connectionId: string;
  source: PingPongChain;
  destination: PingPongChain;
  minMessageId?: bigint;
  fromDeliveryIndex?: bigint;
  fromResponseIndex?: bigint;
}): Promise<DeliveryState> {
  const {
    connectionId,
    source,
    destination,
    minMessageId = 0n,
    fromDeliveryIndex = 0n,
    fromResponseIndex = 0n,
  } = opts;
  const sourceService = getClprServiceAt(source.serviceAddress, source.provider);
  const destinationService = getClprServiceAt(
    destination.serviceAddress,
    destination.provider,
  );

  const [destinationDeliveryCount, sourceResponseCount, sourceConn, destinationConn] =
    await Promise.all([
      countDestinationDeliveries(destination.app, connectionId, fromDeliveryIndex),
      countSourceResponses(source.app, connectionId, minMessageId, fromResponseIndex),
      sourceService.getChannel.staticCall(connectionId),
      destinationService.getChannel.staticCall(connectionId),
    ]);

  return {
    destinationDeliveryCount,
    sourceResponseCount,
    sourceConnectionStatus: Number(sourceConn.status),
    destinationConnectionStatus: Number(destinationConn.status),
    sourceNextMessageId: sourceConn.nextMessageId as bigint,
    sourceAckedMessageId: sourceConn.ackedMessageId as bigint,
    sourceReceivedMessageId: sourceConn.receivedMessageId as bigint,
    destinationNextMessageId: destinationConn.nextMessageId as bigint,
    destinationAckedMessageId: destinationConn.ackedMessageId as bigint,
    destinationReceivedMessageId: destinationConn.receivedMessageId as bigint,
  };
}
