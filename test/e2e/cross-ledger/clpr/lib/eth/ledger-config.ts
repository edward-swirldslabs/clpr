/**
 * ledger-config.ts
 *
 * Encodes a peer's ClprLedgerConfiguration as the control message ClprProtobuf.decodeControlMessage reads,
 * field for field after clpr-smart-contracts' ClprProtobuf.encodeControlMessage:
 *
 *   LedgerConfiguration { 1 protocolVersion, 2 chainId, 3 serviceAddress, 4 Timestamp{1 seconds, 2 nanos},
 *                         5 Throttles{1..7} }
 *
 * EthMainnetVerifier carries it unproven in its config payload (see its README, "Trust assumptions"): the
 * registrant vouches for it, as for the checkpoint header.
 */

import { ethers } from "ethers";
import { wrapLedgerConfigAsControlMessage } from "#shared/wrap-control-message.js";

export interface LedgerThrottles {
  maxMessagesPerBundle: bigint;
  maxMessagePayloadBytes: bigint;
  maxGasPerMessage: bigint;
  maxQueueDepth: bigint;
  maxSyncBytes: bigint;
  maxLocalEndpoints?: bigint;
  maxPeerEndpoints?: bigint;
}

export interface LedgerConfigurationInput {
  protocolVersion: number;
  /** CAIP-2, e.g. "eip155:11155111". */
  chainId: string;
  serviceAddress: string;
  nanosSinceEpoch: bigint;
  throttles: LedgerThrottles;
}

const NANOS_PER_SECOND = 1_000_000_000n;
const WIRE_VARINT = 0;
const WIRE_LENGTH_DELIMITED = 2;

function varint(v: bigint): Buffer {
  if (v < 0n) throw new Error(`varint: ${v} is negative`);
  const out: number[] = [];
  while (v > 0x7fn) {
    out.push(Number(v & 0x7fn) | 0x80);
    v >>= 7n;
  }
  out.push(Number(v));
  return Buffer.from(out);
}

const key = (field: number, wire: number): Buffer => varint(BigInt((field << 3) | wire));
/** A varint field: its key, then `v`. */
export const varintField = (field: number, v: bigint): Buffer => Buffer.concat([key(field, WIRE_VARINT), varint(v)]);
/** A length-delimited field (bytes, string or embedded message): its key, its length, then `b`. */
export const bytesField = (field: number, b: Uint8Array): Buffer =>
  Buffer.concat([key(field, WIRE_LENGTH_DELIMITED), varint(BigInt(b.length)), b]);

/** The bare `LedgerConfiguration` protobuf, as hex. */
export function encodeLedgerConfiguration(c: LedgerConfigurationInput): string {
  const seconds = c.nanosSinceEpoch / NANOS_PER_SECOND;
  const nanos = c.nanosSinceEpoch % NANOS_PER_SECOND;
  const timestamp = Buffer.concat([varintField(1, seconds), nanos > 0n ? varintField(2, nanos) : Buffer.alloc(0)]);
  const t = c.throttles;
  const throttles = Buffer.concat([
    varintField(1, t.maxMessagesPerBundle),
    varintField(2, t.maxMessagePayloadBytes),
    varintField(3, t.maxGasPerMessage),
    varintField(4, t.maxQueueDepth),
    varintField(5, t.maxSyncBytes),
    varintField(6, t.maxLocalEndpoints ?? 0n),
    varintField(7, t.maxPeerEndpoints ?? 0n),
  ]);
  return ethers.hexlify(
    Buffer.concat([
      varintField(1, BigInt(c.protocolVersion)),
      bytesField(2, Buffer.from(c.chainId, "utf8")),
      bytesField(3, ethers.getBytes(c.serviceAddress)),
      bytesField(4, timestamp),
      bytesField(5, throttles),
    ]),
  );
}

/** The control message (`ClprMessagePayload.control.config_update.configuration`) verifyConfig decodes. */
export function encodeLedgerConfigurationControlMessage(c: LedgerConfigurationInput): string {
  return wrapLedgerConfigAsControlMessage(encodeLedgerConfiguration(c));
}
