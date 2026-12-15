/**
 * Connectors and accounts on a Solidity ClprService, as the CLPR failure suites set them up for
 * themselves: an operator key per connector, its createConnector, a delivery through it with the
 * events that carried it, and the per-network values the cases read (a relay's endpoint account, an
 * account of their own). Everything goes through an endpoint's `evm` facet, so it sends from the
 * track's account.
 */

import { ethers } from "ethers";
import { requireEnv } from "#shared/chains.js";
import { deriveConnectorId, uncompressedPubKey64 } from "#shared/clpr-ids.js";
import { connectorRegistrationSignature } from "#clpr/evm/create-connector.js";
import { seedEndpoint } from "#clpr/qbft-config-proof.js";
import { definedPair } from "#clpr/wiring/pairs.js";
import { deliveryWaitMs, logsOf, waitForContractEvent } from "./app-harness.js";
import { MAIN_CHANNEL } from "./channels.js";
import type { ClprEvmFacet } from "./clpr-evm.js";
import { randomId } from "./failure-apps.js";

export const ZERO_ADDRESS = ethers.ZeroAddress;
export const ZERO_HASH = ethers.ZeroHash;

/** `amount` ether (or the chain's 18-decimal native coin) in wei. */
export function ether(amount: string): bigint {
  return ethers.parseEther(amount);
}

/** An endpoint registration for `ip:port`, as registerEndpoint takes it. */
export function endpointAt(ip: string, port: number) {
  return seedEndpoint(ip, port);
}

/** A secp256k1 key that owns connectors: fresh unless a private key is given. */
export class OperatorKey {
  /** Signs a Solidity ClprService's createConnector, and Hiero's create-connector as the connector identity. */
  readonly wallet: ethers.Wallet;
  /** Its uncompressed public key, X || Y (64 bytes, 0x-prefixed): what a connector id is derived from. */
  readonly pubKey64: string;

  constructor(privateKey: string = ethers.Wallet.createRandom().privateKey) {
    const key = privateKey.startsWith("0x") ? privateKey : `0x${privateKey}`;
    this.wallet = new ethers.Wallet(key);
    this.pubKey64 = uncompressedPubKey64(key);
  }
}

/** A connector's identity: the key that owns it and the salt its id is derived with. */
export interface ConnectorIdentity {
  key: OperatorKey;
  salt: string;
  /** keccak256(pubKey64 || salt). It names no channel, so it is the same on every channel and ledger. */
  id: string;
}

/** The connector of `key` (a fresh one by default) with `salt` (random by default). */
export function connectorIdentity(key: OperatorKey = new OperatorKey(), salt: string = randomId()): ConnectorIdentity {
  return { key, salt, id: deriveConnectorId({ pubKey64: key.pubKey64, salt }) };
}

/** The connectorKey a connector's events carry: keccak256(channelId || connectorId). */
export function connectorKey(channelId: string, connectorId: string): string {
  return ethers.solidityPackedKeccak256(["bytes32", "bytes32"], [channelId, connectorId]);
}

/** The ClprService of `evm`'s endpoint over its provider, for static calls made as any `from`. */
export function serviceReader(evm: ClprEvmFacet): ethers.Contract {
  return evm.clprService().connect(evm.client.provider) as ethers.Contract;
}

/** What createConnector on `evm`'s ClprService takes. */
export interface ConnectorCreation {
  channelId: string;
  connector: ConnectorIdentity;
  /** The connector contract. */
  contract: string;
  /** The stake, sent as the call's value. */
  stake: bigint;
  /** The key that signs the registration, in place of the connector's own. */
  signer?: OperatorKey;
}

/**
 * createConnector's arguments for `c`, administered by the track's account. The registration is
 * signed over this chain, `evm`'s ClprService, and every value createConnector stores.
 */
export async function createConnectorArgs(evm: ClprEvmFacet, c: ConnectorCreation): Promise<unknown[]> {
  const { channelId, connector, contract, stake } = c;
  const sig = await connectorRegistrationSignature({
    clpr: evm.clprService(),
    operator: (c.signer ?? connector.key).wallet,
    pubKey64: connector.key.pubKey64,
    salt: connector.salt,
    channelId,
    connectorId: connector.id,
    connectorContract: contract,
    admin: evm.sender,
    stake,
  });
  return [channelId, connector.id, connector.key.pubKey64, connector.salt, sig, contract, evm.sender];
}

/**
 * Create `connector` on `channelId` at `evm`'s ClprService: backed by `contract`, administered by the
 * track's account, and locking `stake` (default: the service's minimum).
 */
export async function createConnectorOn(
  evm: ClprEvmFacet,
  channelId: string,
  connector: ConnectorIdentity,
  { contract, stake }: { contract: string; stake?: bigint },
): Promise<void> {
  const service = evm.clprService();
  const locked = stake ?? ((await service.getEconomicConfig.staticCall()).minLockedStake as bigint);
  const args = await createConnectorArgs(evm, { channelId, connector, contract, stake: locked });
  await evm.write(service, "createConnector", args, { value: locked });
}

/**
 * A stake that outlives one slash: the service's minimum plus twice its base penalty. A connector
 * whose message comes back CONNECTOR_NOT_FOUND or CONNECTOR_UNDERFUNDED is slashed on the source; a
 * slash that takes the whole stake bans it, and a banned connector is gone, so its admin can't delete it.
 */
export async function stakeOutlivingASlash(evm: ClprEvmFacet): Promise<bigint> {
  const econ = await evm.clprService().getEconomicConfig.staticCall();
  return (econ.minLockedStake as bigint) + 2n * (econ.basePenalty as bigint);
}

/**
 * The account of the relay that submits the peer's bundles to `on` on its main channel with `peer`
 * (clpr/lib/wiring/pairs.ts): init registers it as one of `on`'s endpoints.
 */
export function relayEndpointAccount(on: string, peer: string): string {
  const pair = definedPair(on, peer);
  const main = pair.channels.find((c) => c.name === MAIN_CHANNEL);
  const relay = main?.sides?.[on]?.relay ?? pair.sides[on]?.relay;
  if (!relay) throw new Error(`[clpr] ${on}↔${peer}: no relay serves ${on} on the main channel (clpr/lib/wiring/pairs.ts)`);
  const key = requireEnv(relay.signingKeyKey);
  return new ethers.Wallet(key.startsWith("0x") ? key : `0x${key}`).address;
}

/** An account of the case's own on `evm`'s endpoint, funded with `amount`, and the ClprService it sends to. */
export async function fundedAccount(evm: ClprEvmFacet, amount: bigint): Promise<{ address: string; service: ethers.Contract }> {
  const identity = await evm.client.newIdentity(`clpr-failure:${randomId()}`);
  await evm.client.fund(identity, amount);
  return { address: identity.address, service: evm.clprService().connect(evm.client.signerFor(identity)) as ethers.Contract };
}

/** A message delivered from a source ClprService to a destination one, and the bundles that carried it. */
export interface Delivery {
  /** Its id on the source, which the destination dispatches as receivedMessageId. */
  messageId: bigint;
  /** The ReplyStatus the destination dispatched it with. */
  status: bigint;
  /** The status in the reply the source delivered. */
  replyStatus: bigint;
  /** The bundle that dispatched it on the destination. */
  dispatched: ethers.TransactionReceipt;
  /** The bundle that delivered its reply on the source. */
  replied: ethers.TransactionReceipt;
}

/**
 * Send `data` from the track's account through `src`'s ClprService to `target` on the destination,
 * on `channelId` through `connectorId`, and wait for the destination's MessageDispatched and the
 * source's ReplyDelivered for it.
 */
export async function deliver(
  src: ClprEvmFacet,
  dst: ClprEvmFacet,
  channelId: string,
  connectorId: string,
  target: Uint8Array,
  data: string,
): Promise<Delivery> {
  const [srcService, dstService] = [src.clprService(), dst.clprService()];
  const [fromSrc, fromDst] = await Promise.all([src.nextBlock(), dst.nextBlock()]);
  const sent = await src.write(srcService, "sendMessage", [channelId, connectorId, target, data]);
  const queued = logsOf(sent, srcService, "MessageQueued").find((log) => BigInt(log.args.messageType) === 0n);
  if (!queued) throw new Error(`[clpr] sendMessage on ${src.network} queued no DATA message (tx ${sent.hash})`);
  const messageId = BigInt(queued.args.messageId);
  const channel = channelId.toLowerCase();
  const forMessage = (idField: string) => (log: ethers.EventLog) =>
    String(log.args.channelId).toLowerCase() === channel && BigInt(log.args[idField]) === messageId;
  // Each hop waits for the network it leaves from: the message from the source, its reply from the destination.
  const dispatched = await waitForContractEvent(dstService, "MessageDispatched", fromDst, forMessage("receivedMessageId"), deliveryWaitMs(src.network));
  const replied = await waitForContractEvent(srcService, "ReplyDelivered", fromSrc, forMessage("originalMessageId"), deliveryWaitMs(dst.network));
  const receipt = async (log: ethers.EventLog) => {
    const r = await log.getTransactionReceipt();
    if (!r) throw new Error(`[clpr] no receipt for the bundle in tx ${log.transactionHash}`);
    return r;
  };
  return {
    messageId,
    status: BigInt(dispatched.args.status),
    replyStatus: BigInt(replied.args.status),
    dispatched: await receipt(dispatched),
    replied: await receipt(replied),
  };
}
