import protobuf from "protobufjs";
import { describe, expect, it } from "vitest";
import { encodeHieroConfigPayload, type HieroConfigPayloadInput } from "#clpr/eth/hiero-config-payload.js";
import type { Committee } from "#clpr/eth/sync-committee.js";
import type { BeaconBlockHeader } from "#clpr/eth/beacon.js";

// hiero-consensus-node's clpr_ethereum_pos_ledger_configuration_payload.proto, its ClprLedgerConfiguration reduced
// to the one field the payload test reads back.
const root = protobuf.parse(
  `syntax = "proto3"; package com.hedera.hapi.node.state.clpr;
   message ClprLedgerConfiguration { uint32 protocol_version = 1; string chain_id = 2; bytes service_address = 3; }
   message EthereumPosSyncCommittee { repeated bytes pubkeys = 1; bytes aggregate_pubkey = 2; }
   message EthereumPosBeaconBlockHeader {
     uint64 slot = 1; uint64 proposer_index = 2; bytes parent_root = 3; bytes state_root = 4; bytes body_root = 5; }
   message EthereumPosSyncAggregate { bytes bits = 1; bytes signature = 2; }
   message EthereumPosLedgerConfigurationPayload {
     EthereumPosSyncCommittee sync_committee = 1; ClprLedgerConfiguration ledger_configuration = 2;
     bytes genesis_validators_root = 3; bytes fork_version = 4; uint64 slot = 5;
     EthereumPosBeaconBlockHeader anchor_header = 6; repeated bytes current_sync_committee_branch = 7;
     EthereumPosBeaconBlockHeader update_header = 8; EthereumPosSyncAggregate sync_aggregate = 9;
     EthereumPosSyncCommittee next_sync_committee = 10; repeated bytes next_sync_committee_branch = 11;
     bytes code_hash = 12; }`,
  { keepCase: true },
).root;
const PAYLOAD = root.lookupType("com.hedera.hapi.node.state.clpr.EthereumPosLedgerConfigurationPayload");
const LEDGER_CONFIGURATION = root.lookupType("com.hedera.hapi.node.state.clpr.ClprLedgerConfiguration");

const COMMITTEE_SIZE = 32;
const BRANCH_DEPTH = 6;
const ANCHOR_SLOT = 130n;
const UPDATE_SLOT = 140n;

const filled = (length: number, byte: number): Buffer => Buffer.alloc(length, byte);

function committee(firstByte: number): Committee {
  return {
    compressedPubkeys: Array.from({ length: COMMITTEE_SIZE }, (_, i) => filled(48, (firstByte + i) & 0xff)),
    compressedAggregate: filled(48, 0xaa),
    // Not encoded: Hiero takes the compressed keys and computes the rest.
    pubkeys: [],
    aggregate: Buffer.alloc(0),
    pubkeysRoot: Buffer.alloc(0),
  };
}

function header(slot: bigint, proposerIndex: bigint, rootByte: number): BeaconBlockHeader {
  return { slot, proposerIndex, parentRoot: filled(32, rootByte), stateRoot: filled(32, rootByte + 1), bodyRoot: filled(32, rootByte + 2) };
}

const ledgerConfiguration = LEDGER_CONFIGURATION.encode({
  protocol_version: 1,
  chain_id: "eip155:11155111",
  service_address: filled(20, 0x5e),
}).finish();

const input: HieroConfigPayloadInput = {
  anchorHeader: header(ANCHOR_SLOT, 0n, 0x10),
  current: committee(0x40),
  currentBranch: Array.from({ length: BRANCH_DEPTH }, (_, i) => filled(32, 0x20 + i)),
  updateHeader: header(UPDATE_SLOT, 7n, 0x30),
  syncAggregate: { bits: Buffer.from([0xff, 0xff, 0xfe, 0xff]), signature: filled(256, 0x99) },
  nonSignerProofs: [filled(128 + 32 * 5, 0x77)],
  next: committee(0x80),
  nextBranch: Array.from({ length: BRANCH_DEPTH }, (_, i) => filled(32, 0x50 + i)),
  genesisValidatorsRoot: filled(32, 0x0e),
  forkVersion: Buffer.from("90000076", "hex"),
  ledgerConfiguration: "0x" + Buffer.from(ledgerConfiguration).toString("hex"),
  codeHash: "0x" + "c0".repeat(32),
};

/** The payload as protobufjs decodes it: uint64 as decimal strings, bytes as base64. */
interface Decoded {
  slot: string;
  sync_committee: { pubkeys: string[]; aggregate_pubkey: string };
  next_sync_committee: { pubkeys: string[] };
  current_sync_committee_branch: string[];
  next_sync_committee_branch: string[];
  anchor_header: { body_root: string };
  update_header: { slot: string; proposer_index: string; state_root: string };
  sync_aggregate: { bits: string; signature: string };
  ledger_configuration: { protocol_version: number; chain_id: string };
  genesis_validators_root: string;
  fork_version: string;
  code_hash: string;
}

const decoded = (): Decoded =>
  PAYLOAD.toObject(PAYLOAD.decode(Buffer.from(encodeHieroConfigPayload(input).slice(2), "hex")), {
    longs: String,
    bytes: String,
  }) as unknown as Decoded;

/** protobufjs's `bytes: String` gives base64; hex reads better against the inputs. */
const hex = (base64: string): string => Buffer.from(base64, "base64").toString("hex");
const hexOf = (b: Buffer): string => b.toString("hex");

describe("encodeHieroConfigPayload", () => {
  it("given a committee window, then every field decodes back under hiero-consensus-node's schema", () => {
    const payload = decoded();

    expect(payload.slot).toBe(String(ANCHOR_SLOT));
    expect(payload.sync_committee.pubkeys.map(hex)).toEqual(input.current.compressedPubkeys.map(hexOf));
    expect(hex(payload.sync_committee.aggregate_pubkey)).toBe(hexOf(input.current.compressedAggregate));
    expect(payload.next_sync_committee.pubkeys.map(hex)).toEqual(input.next.compressedPubkeys.map(hexOf));
    expect(payload.current_sync_committee_branch.map(hex)).toEqual(input.currentBranch.map(hexOf));
    expect(payload.next_sync_committee_branch.map(hex)).toEqual(input.nextBranch.map(hexOf));
    expect(payload.update_header.slot).toBe(String(UPDATE_SLOT));
    expect(payload.update_header.proposer_index).toBe("7");
    expect(hex(payload.update_header.state_root)).toBe(hexOf(input.updateHeader.stateRoot));
    expect(hex(payload.anchor_header.body_root)).toBe(hexOf(input.anchorHeader.bodyRoot));
    expect(hex(payload.sync_aggregate.bits)).toBe("fffffeff");
    expect(hex(payload.sync_aggregate.signature)).toBe(hexOf(input.syncAggregate.signature));
    expect(payload.ledger_configuration.protocol_version).toBe(1);
    expect(payload.ledger_configuration.chain_id).toBe("eip155:11155111");
    expect(hex(payload.genesis_validators_root)).toBe(hexOf(input.genesisValidatorsRoot));
    expect(hex(payload.fork_version)).toBe("90000076");
    expect("0x" + hex(payload.code_hash)).toBe(input.codeHash);
  });

  it("given a header whose proposer index is zero, then the field is left out, as proto3 encodes it", () => {
    // anchor_header (field 6): length 105 = slot 130 (key + 2-byte varint) + three 34-byte roots, the slot
    // (field 1: 08 8201) followed straight by parent_root (field 3: 1a 20), with no proposer_index (field 2) between.
    expect(encodeHieroConfigPayload(input).slice(2)).toContain("3269" + "088201" + "1a20");
  });

  it("given non-signer proofs in the window, then the payload leaves them out: Hiero rebuilds them from the key set", () => {
    const withoutProofs = encodeHieroConfigPayload({ ...input, nonSignerProofs: [] });
    expect(encodeHieroConfigPayload(input)).toBe(withoutProofs);
  });
});
