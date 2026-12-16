import { ethers } from "ethers";

import { retryOnNonceError } from "./evm-signer.js";

/**
 * A Wallet whose sends survive a stale nonce read. A plain Wallet reads the nonce once per send and
 * fails the send on "nonce too low" when the node's count lags a transaction it has just mined
 * (Besu does this); this one re-reads and retries, which is safe because nothing was accepted. A
 * drop-in for ethers.Wallet. It does not stop two processes picking the same nonce: a key shared
 * across processes needs LockedSigner.
 */
export class NonceSafeWallet extends ethers.Wallet {
  override connect(provider: ethers.Provider | null): NonceSafeWallet {
    return new NonceSafeWallet(this.signingKey, provider);
  }

  override async sendTransaction(tx: ethers.TransactionRequest): Promise<ethers.TransactionResponse> {
    if (tx.nonce != null) return super.sendTransaction(tx);
    return retryOnNonceError(this.address, () => super.sendTransaction(tx));
  }
}
