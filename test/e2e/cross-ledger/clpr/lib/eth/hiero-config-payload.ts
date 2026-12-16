/**
 * hiero-config-payload.ts
 *
 * The config proof Hiero's Ethereum verifier (system contract 0x171, `ethereum@hcn`) takes of an Ethereum peer:
 * the protobuf `EthereumPosLedgerConfigurationPayload` of hiero-consensus-node
 * (services/state/clpr/clpr_ethereum_pos_ledger_configuration_payload.proto), field for field:
 *
 *   1 sync_committee              { 1 pubkeys (48 B each, committee order), 2 aggregate_pubkey (48 B) }
 *   2 ledger_configuration        the peer's ClprLedgerConfiguration
 *   3 genesis_validators_root     4 fork_version
 *   5 slot                        the anchor header's slot
 *   6 anchor_header               7 current_sync_committee_branch (repeated)
 *   8 update_header               9 sync_aggregate { 1 bits, 2 signature (EIP-2537, 256 B) }
 *   10 next_sync_committee        11 next_sync_committee_branch (repeated)
 *   12 code_hash
 *
 * Headers are `{ 1 slot, 2 proposer_index, 3 parent_root, 4 state_root, 5 body_root }`. It carries the same
 * committee window as EthMainnetVerifier's RLP config payload (payload.ts), but with both committees' whole key
 * sets, since Hiero rebuilds the update's non-signers from them, and the bare `ClprLedgerConfiguration` rather
 * than a control message wrapping it. Zero integers are left out, as proto3 encodes them.
 */

import { ethers } from "ethers";
import { bytesField, varintField } from "#clpr/eth/ledger-config.js";
import type { ConfigWindow } from "#clpr/eth/payload.js";
import type { BeaconBlockHeader } from "#clpr/eth/beacon.js";
import type { Committee } from "#clpr/eth/sync-committee.js";

export interface HieroConfigPayloadInput extends ConfigWindow {
  genesisValidatorsRoot: Buffer;
  forkVersion: Buffer;
  /** The peer's `ClprLedgerConfiguration` protobuf, as hex (`encodeLedgerConfiguration`). */
  ledgerConfiguration: string;
  /** The peer ClprService's code hash. */
  codeHash: string;
}

/** The `EthereumPosLedgerConfigurationPayload` Hiero's `verifyConfig` decodes, as hex. */
export function encodeHieroConfigPayload(c: HieroConfigPayloadInput): string {
  return ethers.hexlify(
    Buffer.concat([
      bytesField(1, committee(c.current)),
      bytesField(2, ethers.getBytes(c.ledgerConfiguration)),
      bytesField(3, c.genesisValidatorsRoot),
      bytesField(4, c.forkVersion),
      uint64Field(5, c.anchorHeader.slot),
      bytesField(6, header(c.anchorHeader)),
      ...c.currentBranch.map((sibling) => bytesField(7, sibling)),
      bytesField(8, header(c.updateHeader)),
      bytesField(9, Buffer.concat([bytesField(1, c.syncAggregate.bits), bytesField(2, c.syncAggregate.signature)])),
      bytesField(10, committee(c.next)),
      ...c.nextBranch.map((sibling) => bytesField(11, sibling)),
      bytesField(12, ethers.getBytes(c.codeHash)),
    ]),
  );
}

/** `EthereumPosSyncCommittee`: the compressed member keys, then the compressed aggregate. */
function committee(c: Committee): Buffer {
  return Buffer.concat([...c.compressedPubkeys.map((pubkey) => bytesField(1, pubkey)), bytesField(2, c.compressedAggregate)]);
}

/** `EthereumPosBeaconBlockHeader`. */
function header(h: BeaconBlockHeader): Buffer {
  return Buffer.concat([
    uint64Field(1, h.slot),
    uint64Field(2, h.proposerIndex),
    bytesField(3, h.parentRoot),
    bytesField(4, h.stateRoot),
    bytesField(5, h.bodyRoot),
  ]);
}

/** A `uint64` field, left out at zero as proto3 encodes it. */
function uint64Field(field: number, v: bigint): Buffer {
  return v === 0n ? Buffer.alloc(0) : varintField(field, v);
}
