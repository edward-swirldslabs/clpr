/**
 * Creating a connector on a Solidity ClprService (ConnectorLogic.createConnector): one call, signed by the
 * connector key over this chain, this service and every value the registration stores.
 */

import { ethers } from "ethers";
import { connectorRegistrationDigest } from "#shared/clpr-ids.js";

/** One createConnector, with the fee asset paid natively: `stake` is sent as the call's value. */
export interface ConnectorRegistration {
  /** The ClprService, connected to the signer that sends createConnector. */
  clpr: ethers.Contract;
  /** The connector key: signs the registration. */
  operator: ethers.Wallet;
  /** `operator`'s 64-byte uncompressed public key. */
  pubKey64: string;
  salt: string;
  channelId: string;
  connectorId: string;
  connectorContract: string;
  admin: string;
  stake: bigint;
}

/** The connector key's signature over `r`, as createConnector checks it. */
export async function connectorRegistrationSignature(r: ConnectorRegistration): Promise<string> {
  const [network, service] = await Promise.all([r.clpr.runner!.provider!.getNetwork(), r.clpr.getAddress()]);
  const digest = connectorRegistrationDigest({
    chainId: network.chainId,
    service,
    channelId: r.channelId,
    connectorId: r.connectorId,
    connectorContract: r.connectorContract,
    admin: r.admin,
    stake: r.stake,
  });
  return r.operator.signMessage(ethers.getBytes(digest));
}

/** Send createConnector for `r`. */
export async function createConnector(r: ConnectorRegistration, overrides: ethers.Overrides = {}): Promise<ethers.ContractTransactionResponse> {
  const sig = await connectorRegistrationSignature(r);
  return r.clpr.createConnector(r.channelId, r.connectorId, r.pubKey64, r.salt, sig, r.connectorContract, r.admin, {
    ...overrides,
    value: r.stake,
  });
}
