/**
 * A CLPR endpoint's JSON-RPC interface: its `evm` facet. It wraps the network's chain client with what a
 * CLPR test does over JSON-RPC: deploy the applications it drives, send to them with the network's gas
 * rules (a fixed limit on Hiero, headroom over the estimate elsewhere), and reach the CLPR service the
 * applications talk to. A case reaches it only through `b.facet(role, "evm")`, and requires
 * `interface:evm` on that role.
 */

import { ethers } from "ethers";
import { requireEnv } from "#shared/chains.js";
import { loadArtifact } from "#shared/artifacts.js";
import type { EvmClient } from "#shared/chains/evm.js";
import type { GasFamily } from "#shared/chains/hiero.js";
import { waitForDeploymentWithTimeout } from "#shared/evm-signer.js";
import { siblingDir } from "#shared/paths.js";
import { coreKeys } from "#clpr/wiring/networks.js";
import { loadFixtureArtifact } from "./app-harness.js";
import { getClprServiceWithErrorsAt } from "./contracts.js";

/** Hiero's CLPR system contract, which an application on Hiero is constructed with. */
const HIERO_CLPR_PRECOMPILE = "0x000000000000000000000000000000000000016e";

/** How an endpoint's CLPR service is reached over JSON-RPC. */
export type ServiceKind = "solidity" | "hiero";

export interface WriteOpts {
  /** The family of call, which sets its gas limit where the network can't estimate it (default appCall). */
  gas?: GasFamily;
  /** Native value, in the EVM's own unit. */
  value?: bigint;
}

export interface ClprEvmFacet {
  readonly network: string;
  readonly client: EvmClient;
  readonly service: ServiceKind;
  /**
   * The address the endpoint's applications are constructed with, send through, and see as the caller of
   * each delivery: its ClprService, or Hiero's CLPR system contract.
   */
  readonly serviceAddress: string;
  /** The account the track sends from. */
  readonly sender: string;
  /** Its ClprService, connected to the track's signer, decoding every CLPR error. The Solidity service only. */
  clprService(): ethers.Contract;
  /** Deploy a contract from this repo's CLPR fixtures (clpr/test/fixtures/contracts). */
  deployFixture(file: string, contract?: string, args?: readonly unknown[]): Promise<ethers.Contract>;
  /** Deploy a contract from clpr-smart-contracts' build. */
  deployClprContract(contract: string, args?: readonly unknown[]): Promise<ethers.Contract>;
  /** A deployed contract, connected to the track's signer. */
  at(address: string, abi: ethers.InterfaceAbi): ethers.Contract;
  /** Send `contract.method(...args)` from the track and require it to succeed: its receipt. */
  write(contract: ethers.Contract, method: string, args?: readonly unknown[], opts?: WriteOpts): Promise<ethers.TransactionReceipt>;
  /** The first block a write sent next can land in. */
  nextBlock(): Promise<number>;
}

/** Why a write failed, with its revert decoded where the network gives one. */
function failure(network: string, contract: ethers.Contract, method: string, revertData: string | undefined, tx?: string): Error {
  let why = "it reverted";
  if (revertData && revertData !== "0x") {
    const parsed = contract.interface.parseError(revertData);
    why = parsed ? `it reverted with ${parsed.name}(${parsed.args.map(String).join(", ")})` : `it reverted with ${revertData.slice(0, 10)}`;
  }
  return new Error(`[clpr] ${method} on ${network} failed: ${why}${tx ? ` (tx ${tx})` : ""}`);
}

export function clprEvmFacet(client: EvmClient, service: ServiceKind): ClprEvmFacet {
  const network = client.network;
  const serviceAddress = service === "hiero" ? HIERO_CLPR_PRECOMPILE : requireEnv(coreKeys(network).clprService);
  const signer = () => client.trackSigner();
  const deploy = async (name: string, artifact: { abi: ethers.InterfaceAbi; bytecode: string }, args: readonly unknown[]) => {
    const factory = new ethers.ContractFactory(artifact.abi, artifact.bytecode, signer());
    const contract = await waitForDeploymentWithTimeout(await factory.deploy(...args, client.gasOverrides("appDeploy")));
    console.log(`[clpr] deployed ${name} on ${network}: ${await contract.getAddress()}`);
    return contract as unknown as ethers.Contract;
  };
  return {
    network,
    client,
    service,
    serviceAddress,
    get sender() {
      // Both of the track's signers (NonceSafeWallet, LockedSigner) know their address.
      return (signer() as unknown as { address: string }).address;
    },
    clprService() {
      if (service !== "solidity") throw new Error(`[clpr] ${network}'s CLPR service has no ClprService contract`);
      return getClprServiceWithErrorsAt(serviceAddress, signer());
    },
    deployFixture: (file, contract = file, args = []) => deploy(contract, loadFixtureArtifact(file, contract), args),
    deployClprContract: (contract, args = []) =>
      deploy(contract, loadArtifact(siblingDir("clpr-smart-contracts", "CLPR_SMART_CONTRACTS_DIR"), `${contract}.sol`, contract), args),
    at: (address, abi) => new ethers.Contract(address, abi, signer()),
    async write(contract, method, args = [], opts = {}) {
      const attempt = await client.attempt(contract.getFunction(method), args, { gas: opts.gas ?? "appCall", value: opts.value, headroom: true });
      if (!attempt.ok) throw failure(network, contract, method, attempt.revertData, attempt.receipt?.hash);
      return attempt.receipt;
    },
    nextBlock: async () => (await client.provider.getBlockNumber()) + 1,
  };
}
