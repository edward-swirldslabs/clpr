/**
 * qbft-config-proof.ts
 *
 * Shared builder for the QBFT config proof consumed by the Besu<->Besu CLPR
 * transport (the production QBFT verifier). The
 * proof proves the PEER chain's state and is passed to that chain's peer's
 * `createChannel`.
 *
 * The connections stage (clpr/lib/wiring/verifiers.ts) and the runtime
 * test-time channel opener (clpr/test/helpers/wire-connection.ts) share this
 * ONE implementation — they must stay byte-for-byte
 * compatible with the QbftHeaderModeVerifier, so duplication here would be a footgun.
 */

import { ethers } from "ethers";
import { getClprServiceAbi } from "#shared/abis.js";
import { QBFT_RPC_RETRY_ATTEMPTS, QBFT_RPC_RETRY_DELAY_MS } from "#shared/timeouts.js";
import { EVM_ENDPOINT_MANIFEST_COMMITMENT_SLOT, liveEvmEndpointManifest } from "#clpr/evm/endpoint-manifest.js";
import { bytesField } from "#clpr/eth/ledger-config.js";

/**
 * Per-connection throttles advertised in the config proof (field [5]). Matches
 * the values the setup script applies via updateLedgerConfiguration.
 */
export const DEFAULT_PEER_THROTTLES = {
  maxMessagesPerBundle: 100n,
  maxMessagePayloadBytes: 16_384n,
  // The clpr-smart-contracts default. ClprService gives each callback its full budget
  // (see clpr-smart-contracts): a bundle needs about budget * 64/63 + 7,500 gas left at each
  // callback after proof verification, so the budget must leave room for the proof under
  // the relay's gas cap.
  maxGasPerMessage: 1_000_000n,
  maxQueueDepth: 1_024n,
  maxSyncBytes: 1_000_000n,
  // SC-189's ClprTypes.Throttles appends two endpoint-limit fields (slots 5/6). They are required
  // by the 7-field ABI struct passed to ClprService.initialize(); 0 = no limit. They are
  // deliberately NOT added to the 5-entry config-proof RLP below — QbftHeaderModeVerifier.verifyConfig
  // accepts a 5-entry throttle list and defaults both limits to 0.
  maxLocalEndpoints: 0n,
  maxPeerEndpoints: 0n,
};

/** RLP-minimal big-endian encoding of a uint (empty for 0), as a hex string. */
export function rlpUint(v: bigint): string {
  if (v === 0n) return "0x";
  let h = v.toString(16);
  if (h.length % 2 !== 0) h = "0" + h;
  return "0x" + h;
}

/**
 * Retry a flaky RPC read. The besu RPC is reached through a kubectl port-forward
 * that can briefly hiccup (notably right after the deploy subprocess closes its
 * connections), making a single read fail or return empty even though the chain
 * state is correct. Throwing inside `fn` triggers a retry.
 */
export async function withRetry<T>(
  label: string,
  fn: () => Promise<T>,
  attempts = QBFT_RPC_RETRY_ATTEMPTS,
  delayMs = QBFT_RPC_RETRY_DELAY_MS,
): Promise<T> {
  let last: unknown;
  for (let i = 1; i <= attempts; i++) {
    try {
      return await fn();
    } catch (err) {
      last = err;
      if (i < attempts) await new Promise((r) => setTimeout(r, delayMs));
    }
  }
  throw new Error(`${label} failed after ${attempts} attempts: ${last instanceof Error ? last.message : String(last)}`);
}

/** The block tag a proof is built at: `block`, else the peer's latest block, pinned. */
async function proofBlockTag(peerProvider: ethers.JsonRpcProvider, block: number | undefined, label = ""): Promise<string> {
  if (block !== undefined) return ethers.toQuantity(block);
  return withRetry(`eth_blockNumber${label}`, () => peerProvider.send("eth_blockNumber", []));
}

/**
 * Build the 6-field RLP config proof `QbftHeaderModeVerifier.verifyConfig` expects, proving the
 * PEER chain's state: `[service, chainId, peerConfigNanos, throttles, descriptor, header]`. The
 * descriptor is a byte string holding RLP([mode = 0 (header), codeHash]). The verifier takes the
 * initial validator set from the header's own list and checks the header's seals against it.
 *
 * @param peerProvider RPC of the PEER chain (its raw header + codeHash are proven).
 * @param peerService  ClprService address on the peer chain.
 * @param peerChainId  Peer chain CAIP-2 id (e.g. "eip155:31338").
 * @param block        The peer block whose header is proven; absent, the latest.
 */
export async function buildQbftConfigProof(opts: {
  peerProvider: ethers.JsonRpcProvider;
  peerService: string;
  peerChainId: string;
  block?: number;
}): Promise<string> {
  const { peerProvider, peerService, peerChainId } = opts;
  // Wrapped in withRetry: the peer's RPC is behind a kubectl port-forward that
  // can transiently return empty/err right after the deploy subprocess exits,
  // even though the contract is deployed.
  const code = await withRetry(`getCode(${peerService})`, async () => {
    const c = await peerProvider.getCode(peerService);
    if (!c || c === "0x") throw new Error(`ClprService at ${peerService} has no code yet`);
    return c;
  });
  const codeHash = ethers.keccak256(code);

  const blockTag = await proofBlockTag(peerProvider, opts.block);
  const rawHeader: string = await withRetry("debug_getRawHeader", () => peerProvider.send("debug_getRawHeader", [blockTag]));
  // Decode so re-encoding splices it as a nested RLP list (verifier does RLP.readList(proof[5])).
  const headerList = ethers.decodeRlp(rawHeader);

  return ethers.encodeRlp([
    peerService, // [0] serviceAddress -> conn.peerServiceAddress
    ethers.hexlify(ethers.toUtf8Bytes(peerChainId)), // [1] chainId
    "0x", // [2] peerConfigNanos (= 0)
    [
      rlpUint(DEFAULT_PEER_THROTTLES.maxMessagesPerBundle),
      rlpUint(DEFAULT_PEER_THROTTLES.maxMessagePayloadBytes),
      rlpUint(DEFAULT_PEER_THROTTLES.maxGasPerMessage),
      rlpUint(DEFAULT_PEER_THROTTLES.maxQueueDepth),
      rlpUint(DEFAULT_PEER_THROTTLES.maxSyncBytes),
    ], // [3] throttles
    ethers.encodeRlp([rlpUint(0n), codeHash]), // [4] descriptor: [mode = header, codeHash]
    headerList, // [5] block header (raw RLP, spliced as a nested list)
  ]);
}

/** The validator array a contract-mode peer keeps, and where: the contract and the slot of its `address[]`. */
export interface ValidatorArray {
  contract: string;
  slot: bigint;
}

/** The storage slots of `length` members of the `address[]` at `slot`: its length, then keccak256(slot) + i. */
export function validatorArraySlots(slot: bigint, length: number): string[] {
  const base = BigInt(ethers.keccak256(ethers.toBeHex(slot, 32)));
  return [slot, ...Array.from({ length }, (_, i) => base + BigInt(i))].map((s) => ethers.toBeHex(s, 32));
}

/**
 * The newest block at or before `block` (default: the latest) that is not a change block. Besu seals a block
 * with the set in its parent's state, so a block whose own state holds another set is sealed by a set its
 * state doesn't prove, and a contract-mode config proof can't be built there.
 */
export async function steadyContractBlock(provider: ethers.JsonRpcProvider, array: ValidatorArray, block?: number): Promise<number> {
  const length = (at: number) => provider.getStorage(array.contract, array.slot, at);
  const members = async (at: number) => {
    const slots = validatorArraySlots(array.slot, Number(BigInt(await length(at))));
    return (await Promise.all(slots.map((s) => provider.getStorage(array.contract, s, at)))).join();
  };
  for (let at = block ?? (await provider.getBlockNumber()); at > 0; at--) {
    if ((await members(at)) === (await members(at - 1))) return at;
  }
  throw new Error(`no block of ${array.contract}'s chain up to ${block ?? "latest"} holds the set its parent holds`);
}

/**
 * Build the 7-field RLP config proof `QbftContractModeVerifier.verifyConfig` expects, proving the PEER
 * chain's state: `[service, chainId, peerConfigNanos, throttles, descriptor, contractProof, header]`. The
 * descriptor is a byte string holding RLP([mode = 1 (contract), service, codeHash, validatorContract,
 * arraySlot]); the contract proof one holding RLP([validatorContract, accountProof, arraySlot,
 * [[slot, nodes], …]]) over the array's length and every member, under the header's state root.
 * `block` must not be a change block (steadyContractBlock).
 */
export async function buildQbftContractConfigProof(opts: {
  peerProvider: ethers.JsonRpcProvider;
  peerService: string;
  peerChainId: string;
  array: ValidatorArray;
  block: number;
}): Promise<string> {
  const { peerProvider, peerService, peerChainId, array, block } = opts;
  const codeHash = ethers.keccak256(await withRetry(`getCode(${peerService})`, async () => {
    const c = await peerProvider.getCode(peerService);
    if (!c || c === "0x") throw new Error(`ClprService at ${peerService} has no code yet`);
    return c;
  }));
  const blockTag = ethers.toQuantity(block);
  const rawHeader: string = await withRetry("debug_getRawHeader", () => peerProvider.send("debug_getRawHeader", [blockTag]));
  const length = Number(BigInt(await peerProvider.getStorage(array.contract, array.slot, block)));
  const slots = validatorArraySlots(array.slot, length);
  const proof = await withRetry("eth_getProof(validator array)", () => peerProvider.send("eth_getProof", [array.contract, slots, blockTag]));
  const arraySlot = ethers.toBeHex(array.slot, 32);
  const storage = (proof.storageProof as { key: string; proof: string[] }[]).map((p) => [ethers.toBeHex(BigInt(p.key), 32), p.proof]);

  return ethers.encodeRlp([
    peerService,
    ethers.hexlify(ethers.toUtf8Bytes(peerChainId)),
    "0x",
    [
      rlpUint(DEFAULT_PEER_THROTTLES.maxMessagesPerBundle),
      rlpUint(DEFAULT_PEER_THROTTLES.maxMessagePayloadBytes),
      rlpUint(DEFAULT_PEER_THROTTLES.maxGasPerMessage),
      rlpUint(DEFAULT_PEER_THROTTLES.maxQueueDepth),
      rlpUint(DEFAULT_PEER_THROTTLES.maxSyncBytes),
    ],
    ethers.encodeRlp([rlpUint(1n), peerService, codeHash, array.contract, arraySlot]),
    ethers.encodeRlp([array.contract, proof.accountProof as string[], arraySlot, storage]),
    ethers.decodeRlp(rawHeader),
  ]);
}

/**
 * `payload`, a ClprQbftLedgerConfigurationPayload built at `block` (the Hiero repo's
 * build-besu-qbft-config-payload.py), with field 6, `contract_mode_validator_source`, appended: the validator
 * contract, the slot of its array, the contract's account proof, and a proof of the array's length and every
 * member under the block's state root. Hiero's QBFT verifier then takes the set from the
 * contract instead of the header. Field 6 is the payload's last, so appending it keeps the encoding canonical.
 * `block` must not be a change block (steadyContractBlock).
 */
export async function withContractModeValidatorSource(
  payload: string,
  provider: ethers.JsonRpcProvider,
  array: ValidatorArray,
  block: number,
): Promise<string> {
  const length = Number(BigInt(await provider.getStorage(array.contract, array.slot, block)));
  const slots = validatorArraySlots(array.slot, length);
  const proof = await withRetry("eth_getProof(validator array)", () =>
    provider.send("eth_getProof", [array.contract, slots, ethers.toQuantity(block)]),
  );
  const bytes = (hex: string) => ethers.getBytes(hex);
  const source = Buffer.concat([
    bytesField(1, bytes(array.contract)),
    bytesField(2, bytes(ethers.toBeHex(array.slot, 32))),
    ...(proof.accountProof as string[]).map((node) => bytesField(3, bytes(node))),
    // StorageProofEntry {key = 1, proof = 3}: the verifier reads the value from the proof's leaf.
    ...(proof.storageProof as { key: string; proof: string[] }[]).map((p) =>
      bytesField(4, Buffer.concat([bytesField(1, bytes(ethers.toBeHex(BigInt(p.key), 32))), ...p.proof.map((node) => bytesField(3, bytes(node)))])),
    ),
  ]);
  return ethers.hexlify(Buffer.concat([bytes(payload), bytesField(6, source)]));
}

/**
 * A storage value from `eth_getProof` as 32 bytes. JSON-RPC quantities drop leading zeros, so a value whose top
 * nibble is zero comes back with an odd number of digits.
 */
export function storageValueToBytes32(value: string): string {
  return ethers.toBeHex(BigInt(value), 32);
}

/**
 * Build the config-path endpoint-manifest proof consumed by
 * {@code QbftHeaderModeVerifier.verifyConfig}'s 3rd argument:
 * {@code RLP([blockHeader, accountProof, manifestStorageProof, manifestPreimage])}. Proves the PEER
 * chain's live {@code ClprEndpointManifest} commitment (slot 14) at a recent block; the block header's
 * QBFT seals authenticate against a quorum of the config header's validators, the account proof against the header
 * state root, and the storage proof binds slot 14 to {@code keccak256(preimage)}.
 *
 * <p>The preimage is the protobuf encoding of the manifest the service returns from
 * {@code getEndpointManifest()} at the proof's block, which lists every admitted relay. We self-check
 * {@code keccak256(preimage)} against the proven slot-14 commitment BEFORE returning, so a
 * protobuf-encoding drift fails fast here with a clear message rather than as an opaque on-chain
 * {@code verifyConfig} revert.
 *
 * @param peerProvider RPC of the PEER chain (whose manifest commitment is proven).
 * @param peerService  ClprService address on the peer chain (also the manifest's service_address).
 */
export async function buildQbftManifestConfigProof(opts: {
  peerProvider: ethers.JsonRpcProvider;
  peerService: string;
  /** The peer block the manifest is proven at; absent, the latest. */
  block?: number;
}): Promise<string> {
  const { peerProvider, peerService } = opts;

  const blockTag = await proofBlockTag(peerProvider, opts.block, "(manifest)");
  const rawHeader: string = await withRetry("debug_getRawHeader(manifest)", () =>
    peerProvider.send("debug_getRawHeader", [blockTag]),
  );
  // Decoded so re-encoding splices it as a nested RLP list (verifier does RLP.readList(p[0])).
  const headerList = ethers.decodeRlp(rawHeader);

  const proof = await withRetry("eth_getProof(manifest slot 14)", () =>
    peerProvider.send("eth_getProof", [peerService, [EVM_ENDPOINT_MANIFEST_COMMITMENT_SLOT], blockTag]),
  );
  const accountProofNodes: string[] = proof.accountProof;
  const storage = proof.storageProof?.[0];
  if (!storage) {
    throw new Error(`eth_getProof returned no storageProof for slot 14 on ${peerService}`);
  }
  const storageNodes: string[] = storage.proof;
  const provenCommitment = storageValueToBytes32(storage.value);

  // Encode the live manifest, read at the proof's block, and verify it matches the proven commitment
  // (fail fast on any encoding drift).
  const preimage = await withRetry("getEndpointManifest", () =>
    liveEvmEndpointManifest({ peerProvider, peerService, blockTag, commitment: provenCommitment }),
  );

  // manifestStorageProof: a one-entry list of [slotKey, [nodes]] (entry-wrapped), matching
  // ClprEvmStateProof.verifyProvenSlots in the SC-189 verifier.
  const manifestStorageProof = [[EVM_ENDPOINT_MANIFEST_COMMITMENT_SLOT, storageNodes]];
  return ethers.encodeRlp([headerList, accountProofNodes, manifestStorageProof, preimage]);
}

/**
 * Build a CLPR seed-endpoint tuple (peer relay gRPC location + signing key).
 *
 * WARNING: pass a numeric IPv4/IPv6 literal as `ipAddress`, not a k8s Service
 * DNS name, if this tuple reaches `ClprService.updateLedgerConfiguration` —
 * AdminLogic runs it through EndpointValidation, which reverts with
 * `ClprInvalidEndpointAddress` on anything else (see
 * EndpointValidation in clpr-smart-contracts). Resolve the Service's ClusterIP
 * first (see `#shared/k8s.js`'s `resolveServiceClusterIP`). A tuple that only
 * reaches `setSeedEndpoints()` on a test verifier wrapper
 * skips that validation, so a DNS name passes there; resolve it anyway, so
 * every caller follows the one rule.
 *
 * `accountId`, if the caller supplies it, is used exactly as given. If
 * omitted, it's computed from `ipAddress:port`. Pass the literal `"0x"` (this
 * codebase's convention for an empty `bytes` field, same as `tlsCertificate`
 * below and `trustAnchorId` above) to leave `accountId` void — e.g. Hiero-side
 * endpoints where `accountId` means a Hedera account id, not a relay
 * host:port label, and populating it with the latter would be actively wrong.
 */
export function seedEndpoint(ipAddress: string, port: number, accountId?: string) {
  return {
    ipAddress,
    port,
    tlsCertificate: "0x",
    accountId: accountId !== undefined ? accountId : ethers.hexlify(ethers.toUtf8Bytes(`${ipAddress}:${port}`)),
  };
}

/** An `updateEndpointManifest` entry: the registrant whose registered endpoint the owner admits, with that endpoint. */
export function manifestUpdateEntry(registrant: string, ip: string, port: number, accountId?: string): unknown[] {
  const { ipAddress, port: p, tlsCertificate, accountId: id } = seedEndpoint(ip, port, accountId);
  return [registrant, [ipAddress, p, tlsCertificate, id]];
}
