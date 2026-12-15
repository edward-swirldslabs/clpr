import { ethers } from "ethers";
import * as fs from "fs";
import * as path from "path";

export interface Artifact {
  abi: ethers.InterfaceAbi;
  bytecode: string;
}

/** Parse the raw Foundry artifact JSON from <repoRoot>/out/<sourceRelative>/<contractName>.json. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function loadArtifactJson(repoRoot: string, sourceRelative: string, contractName: string): any {
  const artifactPath = path.join(repoRoot, "out", sourceRelative, `${contractName}.json`);
  if (!fs.existsSync(artifactPath)) {
    throw new Error(`Artifact not found: ${artifactPath}\nRun \`forge build\` in ${repoRoot} first.`);
  }
  return JSON.parse(fs.readFileSync(artifactPath, "utf8"));
}

/** Load a Foundry artifact from <repoRoot>/out/<sourceRelative>/<contractName>.json. */
export function loadArtifact(repoRoot: string, sourceRelative: string, contractName: string): Artifact {
  const raw = loadArtifactJson(repoRoot, sourceRelative, contractName);
  const bytecode: string = raw.bytecode?.object ?? raw.bytecode;
  const artifactPath = path.join(repoRoot, "out", sourceRelative, `${contractName}.json`);
  if (!bytecode || bytecode === "0x") {
    throw new Error(`Empty bytecode in artifact: ${artifactPath}`);
  }
  return { abi: raw.abi as ethers.InterfaceAbi, bytecode };
}

/**
 * Load just the ABI from a Foundry artifact — for contracts we only ever call
 * through an existing deployment (never deploy ourselves), so no bytecode
 * check is needed. Reading straight from the compiler output means the ABI
 * can never drift from what the sibling repo's Solidity actually declares:
 * a renamed/removed function or event fails here, at import time, instead of
 * surfacing later as a silently-reverted call or a "waiting for event" timeout.
 */
export function loadAbi(repoRoot: string, sourceRelative: string, contractName: string): ethers.InterfaceAbi {
  return loadArtifactJson(repoRoot, sourceRelative, contractName).abi as ethers.InterfaceAbi;
}

/**
 * Merge ABI fragments from multiple artifacts, de-duplicating identical
 * fragments (ethers' Interface rejects duplicate event/error signatures).
 * Used to combine a proxy contract's own ABI with delegatecall-only logic
 * contracts whose events/errors appear to originate from the proxy address.
 */
export function mergeAbiFragments(...abis: ethers.InterfaceAbi[]): ethers.InterfaceAbi {
  const seen = new Set<string>();
  const merged: unknown[] = [];
  for (const abi of abis) {
    for (const frag of abi as unknown[]) {
      const key = JSON.stringify(frag);
      if (seen.has(key)) continue;
      seen.add(key);
      merged.push(frag);
    }
  }
  return merged as ethers.InterfaceAbi;
}
