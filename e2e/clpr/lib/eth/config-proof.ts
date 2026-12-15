/**
 * config-proof.ts
 *
 * The config proof that opens a channel to an Ethereum peer: on an EVM side, EthMainnetVerifier's config payload
 * (clpr-smart-contracts); on Hiero, its Ethereum verifier's protobuf payload (hiero-config-payload.ts). Both
 * carry the same window: a light-client bootstrap at the peer's finalized checkpoint block (anchor header +
 * current committee) and the light-client update of the same period (update header + next committee, signed by
 * the current one). The headers, gvr, fork version and ledger configuration are trusted, not proven (its README's "Trust
 * assumptions"), and the anchor is the beacon node's canonical finalized header.
 */

import { ethers } from "ethers";
import { getClprServiceAbi } from "#shared/abis.js";
import type { BeaconApi } from "#clpr/eth/beacon-api.js";
import type { EthClprServiceAccess } from "#clpr/eth/clpr-service-access.js";
import { finalizedCheckpoint } from "#clpr/eth/finality.js";
import { encodeHieroConfigPayload } from "#clpr/eth/hiero-config-payload.js";
import {
  type LedgerConfigurationInput,
  encodeLedgerConfiguration,
  encodeLedgerConfigurationControlMessage,
} from "#clpr/eth/ledger-config.js";
import { type ConfigPayloadInput, assertConfigWindow, buildConfigWindow, encodeConfigPayload } from "#clpr/eth/payload.js";
import { type BeaconPreset, periodOfSlot } from "#clpr/eth/beacon.js";

/**
 * The earliest period the anchor can be taken in. Period 0 fails verifyConfig: its current and next committees
 * are the genesis committee (ConfigWindowNotDistinct), and its first epoch is still Fulu (the anchor holds one
 * fork version, Gloas). Period 1's current committee is also the genesis one, and some light-client servers
 * (Lighthouse) never serve its bootstrap; period 2 is safe on any server.
 */
const MIN_ANCHOR_PERIOD = 2n;
/** Waiting for the first finalized checkpoint in that period: ~5 min after genesis at 2 s slots, plus margin. */
const ANCHOR_FINALITY_TIMEOUT_MS = 15 * 60_000;
const ANCHOR_FINALITY_POLL_MS = 10_000;

/**
 * Wait until the finalized checkpoint is in MIN_ANCHOR_PERIOD or later. A failed read (the beacon API's
 * port-forward reconnecting, say) counts as "not yet": the wait is long, and one dropped request shouldn't end it.
 */
export async function waitForAnchorPeriod(beacon: BeaconApi, label: string): Promise<void> {
  const deadline = Date.now() + ANCHOR_FINALITY_TIMEOUT_MS;
  let preset: BeaconPreset | undefined;
  for (;;) {
    let status: string;
    try {
      preset ??= await beacon.preset();
      const { epoch, period } = await finalizedCheckpoint(beacon, preset);
      if (period >= MIN_ANCHOR_PERIOD) return;
      status = `finalized epoch ${epoch} is in period ${period}`;
    } catch (err) {
      status = `the beacon API failed (${err instanceof Error ? err.message.split("\n")[0] : String(err)})`;
    }
    if (Date.now() > deadline) {
      throw new Error(
        `${label}: after ${ANCHOR_FINALITY_TIMEOUT_MS / 60_000} min, ${status}; the anchor needs period ${MIN_ANCHOR_PERIOD}`,
      );
    }
    console.log(`${label} ${status}; waiting for period ${MIN_ANCHOR_PERIOD}`);
    await new Promise((r) => setTimeout(r, ANCHOR_FINALITY_POLL_MS));
  }
}

export interface EthConfigProof {
  proof: string;
  /** The anchor's sync-committee period. */
  period: bigint;
  /** The slot of the anchor header. */
  slot: bigint;
}

/**
 * The configuration of the Ethereum peer whose beacon API is `beacon` and whose ClprService is `service` on
 * `provider`, taken at the block `blockId` names (a slot, a root, or `finalized`). The state is read by the
 * header's state root, so a finality advance in between can't mix two blocks. The window is not checked here.
 * `bareLedgerConfiguration` is the ledger configuration `input` wraps in a control message, unwrapped.
 */
async function ethConfigInputAt(opts: {
  beacon: BeaconApi;
  provider: ethers.JsonRpcProvider;
  service: string;
  blockId: string;
}): Promise<{ input: ConfigPayloadInput; bareLedgerConfiguration: string; period: bigint; slot: bigint }> {
  const { beacon, provider, service, blockId } = opts;
  const preset = await beacon.preset();
  const anchor = await beacon.header(blockId);
  const period = periodOfSlot(anchor.header.slot, preset);
  const bootstrap = await beacon.lightClientBootstrap(anchor.root);
  const update = await beacon.lightClientUpdate(period);
  if (periodOfSlot(update.attestedHeader.slot, preset) !== period || periodOfSlot(update.signatureSlot, preset) !== period) {
    throw new Error(
      `the light-client update for period ${period} is attested at slot ${update.attestedHeader.slot} and signed at ` +
        `${update.signatureSlot}: not signed by the anchor's current committee`,
    );
  }
  const window = buildConfigWindow({
    anchorHeader: bootstrap.header,
    current: bootstrap.current,
    currentBranch: bootstrap.currentBranch,
    updateHeader: update.attestedHeader,
    participationBits: update.participationBits,
    compressedSignature: update.signature,
    next: update.next,
    nextBranch: update.nextBranch,
  });

  const clpr = new ethers.Contract(service, getClprServiceAbi(), provider);
  const [genesis, fork, code, onChain] = await Promise.all([
    beacon.genesis(),
    beacon.fork(),
    provider.getCode(service),
    clpr.getLedgerConfiguration.staticCall(),
  ]);
  const t = onChain.throttles;
  const ledgerConfiguration: LedgerConfigurationInput = {
    protocolVersion: Number(onChain.protocolVersion),
    chainId: onChain.chainId,
    serviceAddress: service,
    nanosSinceEpoch: BigInt(onChain.nanosSinceEpoch),
    throttles: {
      maxMessagesPerBundle: BigInt(t.maxMessagesPerBundle),
      maxMessagePayloadBytes: BigInt(t.maxMessagePayloadBytes),
      maxGasPerMessage: BigInt(t.maxGasPerMessage),
      maxQueueDepth: BigInt(t.maxQueueDepth),
      maxSyncBytes: BigInt(t.maxSyncBytes),
      maxLocalEndpoints: BigInt(t.maxLocalEndpoints),
      maxPeerEndpoints: BigInt(t.maxPeerEndpoints),
    },
  };
  return {
    input: {
      ...window,
      genesisValidatorsRoot: genesis.genesisValidatorsRoot,
      forkVersion: fork.currentVersion,
      ledgerConfiguration: encodeLedgerConfigurationControlMessage(ledgerConfiguration),
      codeHash: ethers.keccak256(code),
    },
    bareLedgerConfiguration: encodeLedgerConfiguration(ledgerConfiguration),
    period,
    slot: bootstrap.header.slot,
  };
}

/** The config proof of the Ethereum peer at its finalized checkpoint, once that is in MIN_ANCHOR_PERIOD or later. */
export async function buildEthConfigProof(opts: EthClprServiceAccess): Promise<EthConfigProof> {
  const { input, period, slot } = await finalizedConfigInput(opts);
  return { proof: encodeConfigPayload(input), period, slot };
}

/**
 * The config proof of the Ethereum peer that Hiero's Ethereum verifier takes (hiero-config-payload.ts), at the
 * same checkpoint as `buildEthConfigProof`'s.
 */
export async function buildHieroEthConfigProof(opts: EthClprServiceAccess): Promise<EthConfigProof> {
  const { input, bareLedgerConfiguration, period, slot } = await finalizedConfigInput(opts);
  return { proof: encodeHieroConfigPayload({ ...input, ledgerConfiguration: bareLedgerConfiguration }), period, slot };
}

/** The peer's configuration at its finalized checkpoint, once that is in MIN_ANCHOR_PERIOD or later, its window checked. */
async function finalizedConfigInput(opts: EthClprServiceAccess): ReturnType<typeof ethConfigInputAt> {
  const { beacon, label } = opts;
  await waitForAnchorPeriod(beacon, label);
  const read = await ethConfigInputAt({ ...opts, blockId: "finalized" });
  if (read.period < MIN_ANCHOR_PERIOD) {
    throw new Error(`${label}: finalized block at slot ${read.slot} is in period ${read.period}, before ${MIN_ANCHOR_PERIOD}`);
  }
  assertConfigWindow(read.input);
  return read;
}
