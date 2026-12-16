/**
 * The endpoint manifest an EVM ledger's Solidity ClprService publishes: its protobuf encoding, which the service
 * commits to in storage slot 14, and the live manifest read back from a service. Verifier wiring for an EVM peer
 * uses it to hand the peer's manifest, or a proof of it, to createChannel or to Hiero's create-channel. A Hiero
 * ledger's manifest needs none of this: its node returns the manifest with a state proof of it
 * (clpr/test/helpers/ledger-state.ts).
 */

import { ethers } from "ethers";
import { getClprServiceAbi } from "#shared/abis.js";

/**
 * 32-byte storage slot of {@code _endpointManifest.commitment}: struct base 13 + {@code commitment}
 * field offset 1 = slot 14 (0x0e). The slot holds {@code keccak256(protobuf(ClprEndpointManifest))}.
 */
export const EVM_ENDPOINT_MANIFEST_COMMITMENT_SLOT = "0x" + "00".repeat(31) + "0e";

export interface ManifestEndpoint {
  ipAddress: string;
  port: number;
  tlsCertificate: string;
  accountId: string;
}

/**
 * The endpoint manifest the ClprService at `peerService` returns from `getEndpointManifest()` at `blockTag`,
 * encoded as it commits to it in slot 14. Throws unless its keccak256 is `commitment`, the slot-14 value at
 * that block, so a protobuf-encoding drift fails here by name. It reads once: callers retry the RPC.
 */
export async function liveEvmEndpointManifest(opts: {
  peerProvider: ethers.JsonRpcProvider;
  peerService: string;
  blockTag: string;
  commitment: string;
}): Promise<string> {
  const { peerProvider, peerService, blockTag, commitment } = opts;
  const service = new ethers.Contract(peerService, getClprServiceAbi(), peerProvider);
  const live = await service.getEndpointManifest.staticCall({ blockTag });
  const preimage = encodeEndpointManifest({
    version: BigInt(live.version),
    serviceAddress: live.serviceAddress,
    endpoints: [...live.endpoints].map((e) => ({
      ipAddress: e.ipAddress,
      port: Number(e.port),
      tlsCertificate: e.tlsCertificate,
      accountId: e.accountId,
    })),
  });
  const hash = ethers.keccak256(preimage);
  if (hash.toLowerCase() !== commitment.toLowerCase()) {
    throw new Error(
      `manifest preimage mismatch on ${peerService}: keccak(preimage)=${hash} != provenSlot14=` +
        `${commitment}. The live manifest (version ${live.version}, ${live.endpoints.length} endpoint(s)) ` +
        `doesn't encode to the proven commitment.`,
    );
  }
  return preimage;
}

/**
 * The endpoint manifest the ClprService at `service` publishes at the latest block, checked against its slot-14
 * commitment at that block (liveEvmEndpointManifest): what a verifier that takes the manifest as raw bytes,
 * not a proof of it, is handed. It reads once: callers retry the RPC.
 */
export async function latestEvmEndpointManifest(provider: ethers.JsonRpcProvider, service: string): Promise<string> {
  const blockTag = ethers.toQuantity(await provider.getBlockNumber());
  const commitment = await provider.getStorage(service, EVM_ENDPOINT_MANIFEST_COMMITMENT_SLOT, blockTag);
  return liveEvmEndpointManifest({ peerProvider: provider, peerService: service, blockTag, commitment });
}

/**
 * The protobuf encoding of a `ClprEndpointManifest` that ClprService commits to in slot 14, byte for
 * byte clpr-smart-contracts' `ClprProtobuf.encodeEndpointManifest`: version (1, varint, omitted at 0),
 * service_address (2, bytes), then each endpoint (3) as service_endpoint (1: ip_address 1, port 2),
 * tls_certificate (2) and account_id (3).
 */
export function encodeEndpointManifest(m: {
  version: bigint;
  serviceAddress: string;
  endpoints: readonly ManifestEndpoint[];
}): string {
  const parts: string[] = [];
  if (m.version !== 0n) parts.push(varint(8n), varint(m.version));
  parts.push(bytesField(2, m.serviceAddress));
  for (const e of m.endpoints) {
    const serviceEndpoint = ethers.concat([
      bytesField(1, ethers.hexlify(ethers.toUtf8Bytes(e.ipAddress))),
      e.port === 0 ? "0x" : ethers.concat([varint(16n), varint(BigInt(e.port))]),
    ]);
    const body = ethers.concat([
      varint(10n),
      varint(BigInt(ethers.dataLength(serviceEndpoint))),
      serviceEndpoint,
      bytesField(2, e.tlsCertificate),
      bytesField(3, e.accountId),
    ]);
    parts.push(varint(26n), varint(BigInt(ethers.dataLength(body))), body);
  }
  return ethers.concat(parts);
}

function varint(value: bigint): string {
  const out: number[] = [];
  let v = value;
  while (v >= 0x80n) {
    out.push(Number((v & 0x7fn) | 0x80n));
    v >>= 7n;
  }
  out.push(Number(v));
  return ethers.hexlify(Uint8Array.from(out));
}

/** key + length-delimited value; an empty value is omitted (proto3 default), as ClprProtobuf.encodeBytesField does. */
function bytesField(fieldNumber: number, value: string): string {
  const len = ethers.dataLength(value);
  if (len === 0) return "0x";
  return ethers.concat([varint(BigInt((fieldNumber << 3) | 2)), varint(BigInt(len)), value]);
}
