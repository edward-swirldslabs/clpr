/**
 * fund-tx-senders.ts — fund the per-track test senders (shared/lib/tx-sender.ts) from each
 * network's deployer, before the test runner starts the tracks that use them.
 *
 * Usage: npx tsx shared/scripts/tests/fund-tx-senders.ts --networks besu1,hiero1 <sender-id>...
 */
import { ethers } from "ethers";

import { getNetworkDef } from "#catalog/networks.js";
import {
  getBesu2Provider,
  getBesuProvider,
  getHieroProvider,
  networkProvider,
  requireEnv,
} from "#shared/chains.js";
import { HIERO_GAS_LIMITS } from "#shared/chains/hiero.js";
import { makeEvmSigner, waitTxWithNonceRetry } from "#shared/evm-signer.js";
import { deriveTxSenderKey } from "#shared/tx-sender.js";

interface FundingTarget {
  provider: () => ethers.JsonRpcProvider;
  deployerKeyEnv: string;
  minBalance: bigint;
  topUp: bigint;
  /**
   * Hiero: a transfer to an address with no account creates a hollow account, and estimating
   * that fails on the mirror node, so the limit is set.
   */
  gasLimit?: number;
}

const TARGETS: Record<string, FundingTarget> = {
  besu1: { provider: getBesuProvider, deployerKeyEnv: "DEPLOYER_PRIVATE_KEY", minBalance: ethers.parseEther("50"), topUp: ethers.parseEther("100") },
  besu2: { provider: getBesu2Provider, deployerKeyEnv: "DEPLOYER_PRIVATE_KEY", minBalance: ethers.parseEther("50"), topUp: ethers.parseEther("100") },
  // Hiero: a settlement call reserves ~2.84 HBAR of gas and each fresh party gets 25 HBAR.
  hiero1: { provider: getHieroProvider, deployerKeyEnv: "DEPLOYER_PRIVATE_KEY", minBalance: ethers.parseEther("1000"), topUp: ethers.parseEther("2000"), gasLimit: HIERO_GAS_LIMITS.transfer },
  besu3: { provider: () => networkProvider(getNetworkDef("besu3")), deployerKeyEnv: "DEPLOYER_PRIVATE_KEY", minBalance: ethers.parseEther("50"), topUp: ethers.parseEther("100") },
  besu4: { provider: () => networkProvider(getNetworkDef("besu4")), deployerKeyEnv: "DEPLOYER_PRIVATE_KEY", minBalance: ethers.parseEther("50"), topUp: ethers.parseEther("100") },
  eth1: { provider: () => networkProvider(getNetworkDef("eth1")), deployerKeyEnv: "DEPLOYER_PRIVATE_KEY", minBalance: ethers.parseEther("50"), topUp: ethers.parseEther("100") },
};

async function fundOnNetwork(network: string, senderIds: string[]): Promise<void> {
  const target = TARGETS[network];
  if (!target) throw new Error(`fund-tx-senders: unknown network '${network}' (known: ${Object.keys(TARGETS).join(", ")})`);
  const provider = target.provider();
  const deployerKey = requireEnv(target.deployerKeyEnv);
  const { txSigner: funder } = makeEvmSigner(deployerKey, provider);
  for (const senderId of senderIds) {
    const address = new ethers.Wallet(deriveTxSenderKey(deployerKey, senderId)).address;
    const balance = await provider.getBalance(address);
    if (balance >= target.minBalance) {
      console.log(`[${network}] sender ${senderId} (${address}) has ${ethers.formatEther(balance)}`);
      continue;
    }
    await waitTxWithNonceRetry(funder, `fund sender ${senderId} on ${network}`, () =>
      funder.sendTransaction({
        to: address,
        value: target.topUp,
        ...(target.gasLimit ? { gasLimit: target.gasLimit } : {}),
      }),
    );
    console.log(`[${network}] funded sender ${senderId} (${address}) with ${ethers.formatEther(target.topUp)}`);
  }
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args[0] !== "--networks" || !args[1] || args.length < 3) {
    throw new Error("usage: fund-tx-senders.ts --networks <net,net> <sender-id>...");
  }
  const networks = args[1].split(",").filter(Boolean);
  const senderIds = args.slice(2);
  await Promise.all(networks.map((network) => fundOnNetwork(network, senderIds)));
}

main().catch((err) => {
  console.error("fund-tx-senders failed:", err);
  process.exit(1);
});
