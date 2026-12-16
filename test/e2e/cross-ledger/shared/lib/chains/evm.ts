import { ethers } from "ethers";
import type { NetworkDef } from "#catalog/networks.js";
import { networkProvider } from "../chains.js";
import { waitMined } from "../evm-signer.js";
import { withGasHeadroom } from "../gas-headroom.js";
import { LockedSigner } from "../locked-signer.js";
import { NonceSafeWallet } from "../nonce-safe-wallet.js";
import { TX_SENDER_ID_ENV } from "../tx-sender.js";
import type { GasFamily } from "./hiero.js";
import { identityKey, identityOf, trackKey } from "./identities.js";
import type { ChainClient, Identity, Receipt } from "./types.js";

export interface WriteOptions {
  /** The family of contract the write targets, which sets its gas limit on a chain that can't estimate it. */
  gas: GasFamily;
  /** Native value in the EVM's own unit: what the contract reads as `msg.value`. */
  value?: bigint;
  /**
   * Send with headroom over the estimate: for a write that sends a CLPR message, whose cost moves with
   * the endpoint's state (see gas-headroom.ts). A fixed limit is sent as it is.
   */
  headroom?: boolean;
}

/** A write that may revert: its receipt when it was sent, and its revert data when the chain gave any. */
export type Attempt =
  | { ok: true; receipt: ethers.TransactionReceipt }
  | { ok: false; revertData?: string; receipt?: ethers.TransactionReceipt };

/**
 * An EVM network over JSON-RPC (Besu, Ethereum). Amounts are in the EVM's native unit, the one contracts
 * read `msg.value` in; the client converts them to and from what its JSON-RPC carries.
 *
 * Writes go out at the node's estimate. `method` arguments come from a contract connected to the
 * signer that sends: `trackSigner()`, or `signerFor(identity)`.
 */
export class EvmClient implements ChainClient<ethers.TransactionResponse, ethers.TransactionReceipt> {
  readonly kind = "evm" as const;
  readonly network: string;
  readonly provider: ethers.JsonRpcProvider;
  /** Decimals of the native unit inside the EVM. */
  readonly nativeDecimals: number = 18;
  private trackSignerMemo?: ethers.Signer;

  constructor(readonly def: NetworkDef, provider?: ethers.JsonRpcProvider) {
    this.network = def.id;
    this.provider = provider ?? networkProvider(def);
  }

  async trackIdentity(): Promise<Identity> {
    return identityOf(this.network, trackKey(this.def));
  }

  /** A derived address: an EVM account needs no setup before it can receive. */
  async newIdentity(seed: string): Promise<Identity> {
    return identityOf(this.network, identityKey(this.def, seed));
  }

  /**
   * The track identity's signer. A track with its own sender is the only process sending from that key;
   * without one, every such process sends from the deployer key, so sends are serialized across processes.
   */
  trackSigner(): ethers.Signer {
    if (!this.trackSignerMemo) {
      const wallet = new NonceSafeWallet(trackKey(this.def), this.provider);
      this.trackSignerMemo = process.env[TX_SENDER_ID_ENV] ? wallet : new LockedSigner(wallet);
    }
    return this.trackSignerMemo;
  }

  signerFor(identity: Identity): ethers.Wallet {
    if (identity.network !== this.network) {
      throw new Error(`${this.network}: identity ${identity.address} belongs to ${identity.network}`);
    }
    return new NonceSafeWallet(identity.privateKey, this.provider);
  }

  /** The JSON-RPC value carrying `amount` of the EVM's native unit. */
  toRpcValue(amount: bigint): bigint {
    return amount;
  }

  /** The EVM's native unit in a JSON-RPC value. */
  fromRpcValue(value: bigint): bigint {
    return value;
  }

  async nativeBalance(holder: Identity | string): Promise<bigint> {
    const address = typeof holder === "string" ? holder : holder.address;
    return this.fromRpcValue(await this.provider.getBalance(address));
  }

  /** Overrides that set the gas of a write of `family`: none where the node's estimate is used. */
  gasOverrides(_family: GasFamily): ethers.Overrides {
    return {};
  }

  /** Send `method(...args)`. Waiting is the caller's: `waitFinal`. */
  async write(
    method: ethers.BaseContractMethod,
    args: readonly unknown[],
    opts: WriteOptions,
  ): Promise<ethers.ContractTransactionResponse> {
    const overrides = this.writeOverrides(opts);
    if (opts.headroom && overrides.gasLimit == null) {
      overrides.gasLimit = withGasHeadroom(await method.estimateGas(...args, overrides));
    }
    return (await method(...args, overrides)) as ethers.ContractTransactionResponse;
  }

  /**
   * Send `method(...args)` when it may revert, and report how it ended. Where the write is estimated, a
   * revert in the estimate is reported with its data and nothing is sent. Where it goes out at a fixed
   * limit, it is sent, and a revert is the mined status, with no data.
   */
  async attempt(method: ethers.BaseContractMethod, args: readonly unknown[], opts: WriteOptions): Promise<Attempt> {
    const overrides = this.writeOverrides(opts);
    if (overrides.gasLimit == null) {
      try {
        const estimate = await method.estimateGas(...args, overrides);
        overrides.gasLimit = opts.headroom ? withGasHeadroom(estimate) : estimate;
      } catch (err) {
        if ((err as { code?: string }).code !== "CALL_EXCEPTION") throw err;
        const data = (err as { data?: string | null }).data;
        return { ok: false, revertData: data ?? undefined };
      }
    }
    const tx = (await method(...args, overrides)) as ethers.ContractTransactionResponse;
    const receipt = await this.waitFinal(tx);
    return receipt.ok ? { ok: true, receipt: receipt.raw } : { ok: false, receipt: receipt.raw };
  }

  /** Send `amount` of the native unit from the track's signer, and require it to succeed. */
  async fund(to: Identity | string, amount: bigint): Promise<Receipt<ethers.TransactionReceipt>> {
    const address = typeof to === "string" ? to : to.address;
    const tx = await this.trackSigner().sendTransaction({
      to: address,
      value: this.toRpcValue(amount),
      ...this.gasOverrides("transfer"),
    });
    const receipt = await this.waitFinal(tx);
    if (!receipt.ok) throw new Error(`${this.network}: funding ${address} failed (tx ${tx.hash})`);
    return receipt;
  }

  /** Blocks are final once mined on every EVM network the harness runs. */
  async waitFinal(tx: ethers.TransactionResponse): Promise<Receipt<ethers.TransactionReceipt>> {
    const receipt = await waitMined(tx);
    return { network: this.network, ok: receipt.status === 1, status: String(receipt.status), raw: receipt };
  }

  private writeOverrides(opts: WriteOptions): ethers.Overrides {
    return {
      ...(opts.value !== undefined ? { value: this.toRpcValue(opts.value) } : {}),
      ...this.gasOverrides(opts.gas),
    };
  }
}
