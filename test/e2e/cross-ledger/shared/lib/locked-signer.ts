import * as path from "node:path";
import { ethers } from "ethers";

import { requireEnv } from "./chains.js";
import { retryOnNonceError, waitMined } from "./evm-signer.js";
import { withProcessLock } from "./process-lock.js";

/**
 * A signer for a key that several test processes may send from at once: stage 6's concurrent tracks
 * all hold the deployer key. Each send
 * holds a lock shared by every process on this machine, one per key and chain, from reading the
 * nonce until the transaction is mined, so no two processes ever pick the same nonce. An ethers
 * NonceManager can't do that: it only counts its own process's sends.
 *
 * Releasing at broadcast instead of at mining isn't safe: Besu's `pending` count can lag behind a
 * transaction it has just accepted (see makeEvmSigner).
 */
export class LockedSigner extends ethers.AbstractSigner<ethers.Provider> {
  readonly #wallet: ethers.Wallet;

  constructor(wallet: ethers.Wallet) {
    if (!wallet.provider) throw new Error(`LockedSigner: wallet ${wallet.address} has no provider`);
    super(wallet.provider);
    this.#wallet = wallet;
  }

  get address(): string {
    return this.#wallet.address;
  }

  override async getAddress(): Promise<string> {
    return this.#wallet.address;
  }

  override connect(provider: ethers.Provider | null): LockedSigner {
    if (!provider) throw new Error(`LockedSigner ${this.address}: needs a provider`);
    return new LockedSigner(this.#wallet.connect(provider));
  }

  override signTransaction(tx: ethers.TransactionRequest): Promise<string> {
    return this.#wallet.signTransaction(tx);
  }

  override signMessage(message: string | Uint8Array): Promise<string> {
    return this.#wallet.signMessage(message);
  }

  override signTypedData(
    domain: ethers.TypedDataDomain,
    types: Record<string, ethers.TypedDataField[]>,
    value: Record<string, unknown>,
  ): Promise<string> {
    return this.#wallet.signTypedData(domain, types, value);
  }

  /** Send under the key's lock, and return once the transaction is mined, whatever its status. */
  override async sendTransaction(tx: ethers.TransactionRequest): Promise<ethers.TransactionResponse> {
    if (tx.nonce != null) {
      throw new Error(`LockedSigner ${this.address}: refusing an explicit nonce; nonces are assigned under the lock`);
    }
    const { chainId } = await this.provider.getNetwork();
    return withProcessLock(senderLockDir(this.address, chainId), async () => {
      // A nonce error means the node's view disagreed with the counts just read, and a null head block
      // fails the fee data before signing. Nothing was accepted either way: re-read under the same lock,
      // so one stale read can't fail the send for good.
      const sent = await retryOnNonceError(`locked ${this.address}`, async () => {
        const [mined, pending] = await Promise.all([
          this.provider.getTransactionCount(this.address, "latest"),
          this.provider.getTransactionCount(this.address, "pending"),
        ]);
        return this.#wallet.sendTransaction({ ...tx, nonce: Math.max(mined, pending) });
      });
      await waitMined(sent);
      return sent;
    });
  }
}

/** The lock for `address`'s sends on chain `chainId`, under the stage 6 test logs (test-tracks.sh clears stale ones). */
export function senderLockDir(address: string, chainId: bigint): string {
  return path.join(requireEnv("RUN_LOGS_DIR"), "tests", `sender-${chainId}-${address.toLowerCase()}.lock`);
}
