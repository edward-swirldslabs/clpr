/**
 * `deploy-peer-verifier <on> <for>`: deploy on `on` what its connections to `for` need: the
 * verifier of `for`'s proofs (verifiers.ts picks it), and the pair's contracts on that side
 * (pairs.ts).
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { ethers } from "ethers";
import { loadArtifact, type Artifact } from "#shared/artifacts.js";
import { createJsonRpcProvider, resolveHieroContractId } from "#shared/chains.js";
import { recordGenerated } from "#shared/env.js";
import { waitForDeploymentWithTimeout, withNonceRetry } from "#shared/evm-signer.js";
import { hieroDir, PROJECT_DIR, siblingDir, type Product } from "#shared/paths.js";
import { yahcli } from "#shared/yahcli.js";
import { coreKeys, deployerKey, familyOf, openEvm, requireRecorded, rpcUrl, type EvmEndpoint } from "./networks.js";
import { contractsFor, pairOf, type EndpointContract } from "./pairs.js";
import { hieroVerifier, solidityVerifier, verifierOn } from "./verifiers.js";

/** Hiero's CLPR precompile, which a Hiero-side contract takes for its CLPR service. */
const HIERO_CLPR_PRECOMPILE = "0x000000000000000000000000000000000000016e";
// Hiero's relay estimates gas by simulating through the mirror node's web3, which fails with
// "Internal Server Error" often enough that Hiero deploys pass an explicit gas limit instead.
const HIERO_DEPLOY_GAS_LIMIT = 8_000_000;

/** The keys `deploy-peer-verifier <on> <peer>` records for `product`. */
export function peerVerifierKeys(on: string, peer: string, product: Product): string[] {
  const pair = pairOf(on, peer);
  const keysOf = (contracts: EndpointContract[]): string[] =>
    contracts.flatMap((c) => (c.contractIdKey ? [c.key, c.contractIdKey] : [c.key]));
  return [
    ...Object.values(pair.sides[on].verifierKeys ?? {}),
    ...keysOf(contractsFor(pair.sides[on], product)),
    ...pair.channels.flatMap((c) => {
      const own = c.sides?.[on];
      return own ? keysOf(contractsFor(own, product)) : [];
    }),
  ];
}

function artifactOf(c: EndpointContract): Artifact {
  const root =
    c.source === "clpr-smart-contracts"
      ? siblingDir("clpr-smart-contracts", "CLPR_SMART_CONTRACTS_DIR")
      : path.join(PROJECT_DIR, "clpr", "test", "fixtures", "contracts");
  return loadArtifact(root, `${c.contract}.sol`, c.contract);
}

async function deployOnEvm(evm: EvmEndpoint, c: EndpointContract, clprService: string): Promise<string> {
  if (c.source === "hiero-test-clients") throw new Error(`${c.contract}: a Hiero test-client contract can't go on ${evm.id}`);
  const artifact = artifactOf(c);
  const factory = new ethers.ContractFactory(artifact.abi, artifact.bytecode, evm.txSigner);
  const args = c.takesClprService ? [clprService] : [];
  const deployed = await withNonceRetry(evm.txSigner, `deploy ${c.contract} (${evm.id})`, async () => factory.deploy(...args));
  await waitForDeploymentWithTimeout(deployed);
  return deployed.getAddress();
}

/** Deploy `c` on Hiero network `id`; returns the values to record. */
async function deployOnHiero(id: string, c: EndpointContract): Promise<Record<string, string>> {
  if (c.source === "hiero-test-clients") {
    const initCode = path.resolve(
      hieroDir(),
      `hedera-node/test-clients/src/main/resources/contract/contracts/${c.contract}/${c.contract}.bin`,
    );
    if (!fs.existsSync(initCode)) throw new Error(`${c.contract}.bin missing at ${initCode}`);
    const created = yahcli(`create-${c.contract}`, [
      "contracts", "create",
      "--init-code-file", initCode,
      "--gas", "500000",
      "--memo", `clpr-e2e ${c.contract}`,
      "--immutable",
    ]);
    const contractId = created.combined.match(/created contract (0\.0\.\d+)/)?.[1];
    if (!contractId) {
      throw new Error(`could not parse ${c.contract}'s contract id\n--- last lines ---\n${created.combined.split("\n").slice(-20).join("\n")}`);
    }
    // A Hiero contract id's long-form EVM address: its contract number, padded to 20 bytes.
    const address = "0x" + BigInt(contractId.split(".")[2]).toString(16).padStart(40, "0");
    console.log(`${id} ${c.contract}: ${contractId} (EVM ${address})`);
    return { [c.key]: address };
  }

  const artifact = artifactOf(c);
  const provider = createJsonRpcProvider(rpcUrl(id));
  const signer = new ethers.Wallet(deployerKey(id), provider);
  const factory = new ethers.ContractFactory(artifact.abi, artifact.bytecode, signer);
  const args = c.takesClprService ? [HIERO_CLPR_PRECOMPILE] : [];
  // Priced from eth_gasPrice, never from the latest block: a yahcli create (a HAPI ContractCreate, this
  // pair's or another's on the same network) can be in that block, whose base fee the relay misreports
  // (a Mirror Node bug: it reports a HAPI ContractCreate's gas price in tinybars). Twice the price, as ethers' own estimate from a correct base fee is.
  const gasPrice = BigInt(await provider.send("eth_gasPrice", []));
  const fees = { maxFeePerGas: 2n * gasPrice, maxPriorityFeePerGas: 0n };
  const deployed = await waitForDeploymentWithTimeout(await factory.deploy(...args, { gasLimit: HIERO_DEPLOY_GAS_LIMIT, ...fees }));
  const address = await deployed.getAddress();
  console.log(`${id} ${c.contract}: ${address}`);
  if (!c.contractIdKey) return { [c.key]: address };
  const contractId = await resolveHieroContractId(address);
  console.log(`${id} ${c.contract}: ${contractId}`);
  return { [c.key]: address, [c.contractIdKey]: contractId };
}

export async function deployPeerVerifier(on: string, peer: string, product: Product): Promise<void> {
  const pair = pairOf(on, peer);
  const side = pair.sides[on];
  const verifier = verifierOn(on, peer);
  const recorded: Record<string, string> = {};
  console.log(`=== Step: Deploy ${on}'s verifier for ${peer} (${verifier}) ===`);

  if (familyOf(on) === "evm") {
    const evm = await openEvm(on);
    const clprService = requireRecorded(coreKeys(on).clprService, `deploy-core ${on}`);
    const wiring = solidityVerifier(on, peer);
    const deployed = await wiring.deploy(evm, clprService, peer);
    for (const [name, key] of Object.entries(side.verifierKeys ?? {})) {
      if (!deployed[name]) throw new Error(`${verifier} deploy on ${on} returned no ${name}`);
      recorded[key] = deployed[name];
    }
    console.log(`\n=== Step: Deploy ${on}'s contracts for ${peer} ===`);
    for (const c of contractsFor(side, product)) {
      recorded[c.key] = await deployOnEvm(evm, c, clprService);
      console.log(`${on} ${c.contract}: ${recorded[c.key]}`);
    }
    for (const channel of pair.channels) {
      const own = channel.sides?.[on];
      if (!own) continue;
      for (const c of contractsFor(own, product)) recorded[c.key] = await deployOnEvm(evm, c, clprService);
      console.log(
        `[${channel.name}] ${on} ` +
          contractsFor(own, product).map((c) => `${c.contract}=${recorded[c.key]}`).join(" "),
      );
    }
  } else {
    console.log(`${on} verifies ${peer} with system contract ${hieroVerifier(on, peer).systemContract}: nothing to deploy.`);
    if (pair.channels.some((c) => c.sides?.[on])) throw new Error(`${on}: a Hiero side has no channel contracts of its own`);
    console.log(`\n=== Step: Deploy ${on}'s contracts for ${peer} ===`);
    for (const c of contractsFor(side, product)) Object.assign(recorded, await deployOnHiero(on, c));
  }

  if (Object.keys(recorded).length > 0) recordGenerated(recorded);
}
