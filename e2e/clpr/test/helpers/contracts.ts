import { ethers } from "ethers";
import { createRequire } from "module";
import * as path from "node:path";
import { getClprErrorAbi, HIERO_CLPR_SEND_MESSAGE_ABI } from "#shared/abis.js";
import { mergeAbiFragments } from "#shared/artifacts.js";
import { requireEnv } from "#shared/chains.js";
import { siblingDir } from "#shared/paths.js";

const require = createRequire(import.meta.url);

type SignerOrProvider = ethers.Signer | ethers.Provider;

function loadAbi(artifactPath: string): ethers.InterfaceAbi {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const artifact = require(artifactPath) as { abi: ethers.InterfaceAbi };
  return artifact.abi;
}

// ─── CLPR smart-contract artifacts (the mono-repo's smart-contracts/) ──────
// The CLPR_SMART_CONTRACTS_DIR the runner exports (run-clpr-tests.sh sources
// set-env-vars.sh) wins; a bare `vitest` run without it uses the in-repo directory.
const CLPR_CONTRACTS_DIR = path.join(siblingDir("clpr-smart-contracts", "CLPR_SMART_CONTRACTS_DIR"), "out");

function clprAbi(contractName: string): ethers.InterfaceAbi {
  return loadAbi(`${CLPR_CONTRACTS_DIR}/${contractName}.sol/${contractName}.json`);
}

// ─── Local test-contract artifacts ─────────────────────────────────────────

const LOCAL_CONTRACTS_DIR = "../fixtures/contracts/out";

function localAbi(contractName: string): ethers.InterfaceAbi {
  return loadAbi(`${LOCAL_CONTRACTS_DIR}/${contractName}.sol/${contractName}.json`);
}

// ─── Factory functions ──────────────────────────────────────────────────────

// ClprService delegates messaging/connection/connector ops to logic contracts
// (delegatecall). Events emitted from those delegates appear in the receipt as
// originating from the ClprService address, but ClprService.json's ABI doesn't
// include them — so receipt.logs parseLog returns null on e.g. MessageQueued.
// Merge the logic contracts' event fragments into the ClprService ABI so tests
// can parse the full event stream from the proxy address.
export function clprServiceMergedAbi(): ethers.InterfaceAbi {
  const base = clprAbi("ClprService");
  const logicEvents: Array<{ type?: string }> = [];
  for (const name of ["MessagingLogic", "ChannelLogic", "ConnectorLogic", "AdminLogic", "BundleLogic"]) {
    const abi = clprAbi(name) as ReadonlyArray<{ type?: string }>;
    for (const frag of abi) {
      if (frag.type === "event") logicEvents.push(frag);
    }
  }
  return mergeAbiFragments(base, logicEvents as unknown as ethers.InterfaceAbi);
}

/**
 * A ClprService deployment, with the merged ABI so the full event stream (incl.
 * ChannelStatusChanged) is parseable from the proxy.
 */
export function getClprServiceAt(address: string, signerOrProvider: SignerOrProvider): ethers.Contract {
  return new ethers.Contract(address, clprServiceMergedAbi(), signerOrProvider);
}

// Custom errors raised from the logic delegates (ClprConnectorNotFound,
// ClprQueueFull, …) also surface as originating from the ClprService address,
// but ClprService.json's ABI omits them, so ethers decodes such reverts as
// "unknown custom error". This variant merges the logic contracts' error
// fragments on top of clprServiceMergedAbi() so the reverts can be named.
//
// Kept separate from clprServiceMergedAbi(), which parses receipts' logs: a
// caller that names reverts (an endpoint's evm facet, clpr-evm.ts) opts into it.
function clprServiceMergedAbiWithErrors(): ethers.InterfaceAbi {
  return mergeAbiFragments(clprServiceMergedAbi(), getClprErrorAbi());
}

/** A ClprService deployment whose reverts decode to the CLPR errors' names (e.g. ClprConnectorNotFound). */
export function getClprServiceWithErrorsAt(address: string, signerOrProvider: SignerOrProvider): ethers.Contract {
  return new ethers.Contract(address, clprServiceMergedAbiWithErrors(), signerOrProvider);
}

export function getPingPong(address: string, signerOrProvider: SignerOrProvider): ethers.Contract {
  return new ethers.Contract(address, localAbi("PingPong"), signerOrProvider);
}
