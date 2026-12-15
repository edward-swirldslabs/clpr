/**
 * abis.ts — ABIs for the contracts the e2e harness talks to, loaded straight
 * from the smart contracts' Foundry build artifacts (`out/**\/*.json`) rather
 * than hand-copied from Solidity source. That means these ABIs can never
 * drift from what the smart contracts actually declare: a renamed/removed function, event, or struct field fails immediately
 * when the getter below is first called, instead of surfacing deep in a test
 * run as a silently-reverted call or a 90s "waiting for event" timeout — the
 * exact failure mode this replaces.
 *
 * Every ABI is lazy (loaded + memoized on first call, not at module import)
 * so that importing this file — even transitively, from a helper a pure-logic
 * unit spec happens to pull in — never requires the smart contracts to be
 * built. `vitest.unit.config.ts` explicitly runs on checkouts that
 * haven't run `scripts/setup.sh`; only code paths that actually construct a
 * live ethers.Contract pay for (and fail fast on) loading the real artifact.
 *
 * The root is CLPR_SMART_CONTRACTS_DIR, defaulting to the mono-repo's
 * smart-contracts/ (shared/lib/paths.ts siblingDir). If it hasn't been
 * `forge build`'t yet, the getter throws immediately with the missing artifact path.
 *
 * HIERO_CLPR_SEND_MESSAGE_ABI is the one exception: it wraps the Hiero CLPR
 * system-contract precompile (0x...016e), which is implemented in the
 * hiero-consensus-node Java/Gradle repo and has no Foundry artifact to load from — it
 * stays hand-written.
 */

import type { ethers } from "ethers";
import { loadAbi, mergeAbiFragments } from "./artifacts.js";
import { siblingDir } from "./paths.js";

const CLPR_SMART_CONTRACTS_DIR = siblingDir("clpr-smart-contracts", "CLPR_SMART_CONTRACTS_DIR");

function clprAbi(contractName: string) {
  return loadAbi(CLPR_SMART_CONTRACTS_DIR, `${contractName}.sol`, contractName);
}

/** Memoize a zero-arg ABI loader so the artifact is read from disk at most once. */
function lazy(load: () => ethers.InterfaceAbi): () => ethers.InterfaceAbi {
  let cached: ethers.InterfaceAbi | undefined;
  return () => {
    if (cached === undefined) cached = load();
    return cached;
  };
}

// ── Hiero CLPR precompile send-message wrapper (0x…016e) ──────────────────────
// No Foundry artifact exists for this one (see file header) — hand-written,
// so no loading (and nothing to fail fast on) is needed.

export const HIERO_CLPR_SEND_MESSAGE_ABI = [
  "function sendMessage(bytes32 connectionId, bytes32 connectorId, bytes targetApplication, bytes messageData) external returns (uint64)",
];

// ── ClprService / MessagingLogic custom errors ────────────────────────────────
// ClprService delegates messaging/connection/connector/admin ops to logic
// contracts via delegatecall, so reverts raised there surface as originating
// from the ClprService address, but ClprService's own artifact ABI doesn't
// carry those errors. Merge the delegates' error fragments in so a dedicated
// Interface built from this can decode them (e.g. ClprQueueFull).
const CLPR_ERROR_SOURCES = [
  "ClprService",
  "MessagingLogic",
  "ChannelLogic",
  "ConnectorLogic",
  "AdminLogic",
  "BundleLogic",
  "QbftHeaderModeVerifier",
];
export const getClprErrorAbi = lazy(
  () =>
    (mergeAbiFragments(...CLPR_ERROR_SOURCES.map(clprAbi)) as ReadonlyArray<{ type?: string }>).filter(
      (frag) => frag.type === "error",
    ) as unknown as ethers.InterfaceAbi,
);

// ── ClprService (deployed on each Besu EVM) ───────────────────────────────────
export const getClprServiceAbi = lazy(() => clprAbi("ClprService"));

// ── Hiero verifier deployed on Besu (verifyConfig sanity + roster) ────────────
export const getHieroVerifierAbi = lazy(() => clprAbi("HieroVerifier"));

// ── IClprVerifier: the interface every channel verifier implements ────────────
// `verifyBundle` is a view that turns a submitted proof back into message payloads, whatever the
// channel's proof type — which is how a test reads a delivered message out of a bundle tx.
export const getClprVerifierAbi = lazy(() => clprAbi("IClprVerifier"));

// ── E2EApplication / PingPong (clpr-smart-contracts/test/E2EApplication.sol) ──
export const getE2eApplicationAbi = lazy(() => clprAbi("E2EApplication"));
