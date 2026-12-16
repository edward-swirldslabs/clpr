// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

/// @title ClprBeaconSpec
/// @notice Ethereum consensus-layer constants and containers for the Gloas fork, mainnet preset.
/// @dev Every value here is taken from `ethereum/consensus-specs` and nothing here is CLPR-defined.
library ClprBeaconSpec {
    // ── Presets (unchanged since Altair) ─────────────────────────────────────
    uint256 internal constant SYNC_COMMITTEE_SIZE = 512;
    uint64 internal constant SLOTS_PER_EPOCH = 32;
    uint64 internal constant EPOCHS_PER_SYNC_COMMITTEE_PERIOD = 256;
    bytes4 internal constant DOMAIN_SYNC_COMMITTEE = 0x07000000;

    // ── Generalized indices ──────────────────────────────────────────────────
    /// @dev `finalized_checkpoint.root` in `BeaconState`.
    uint256 internal constant FINALIZED_ROOT_GINDEX = 735;
    uint256 internal constant FINALIZED_ROOT_DEPTH = 9;
    /// @dev `current_sync_committee` in `BeaconState`.
    uint256 internal constant CURRENT_SYNC_COMMITTEE_GINDEX = 2945;
    uint256 internal constant CURRENT_SYNC_COMMITTEE_DEPTH = 11;
    /// @dev `next_sync_committee` in `BeaconState`.
    uint256 internal constant NEXT_SYNC_COMMITTEE_GINDEX = 2946;
    uint256 internal constant NEXT_SYNC_COMMITTEE_DEPTH = 11;
    /// @dev `signed_execution_payload_bid.message.parent_block_hash` in `BeaconBlockBody`:
    ///      the execution block this beacon block builds on, final with it. The bid's own `block_hash`
    ///      is not, since its payload may be withheld.
    uint256 internal constant EXECUTION_BLOCK_HASH_GINDEX = 2856;
    uint256 internal constant EXECUTION_BLOCK_HASH_DEPTH = 11;

    // ── Containers ───────────────────────────────────────────────────────────
    struct BeaconBlockHeader {
        uint64 slot;
        uint64 proposerIndex;
        bytes32 parentRoot;
        bytes32 stateRoot;
        bytes32 bodyRoot;
    }

    struct SyncAggregate {
        bytes bits;
        bytes signature;
    }
}
