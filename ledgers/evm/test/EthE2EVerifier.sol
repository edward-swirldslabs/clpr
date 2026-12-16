// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {EthMainnetVerifier} from "@hiero-ledger/clpr/verifiers/evm/ethereum/EthMainnetVerifier.sol";
import {ClprCommitteeMerkle} from "@hiero-ledger/clpr/verifiers/proof/beacon/ClprCommitteeMerkle.sol";

/// @title EthE2EVerifier
/// @notice {EthMainnetVerifier} with the beacon preset set at deployment, for devnets that shorten the
///         sync-committee period or committee. The committee is given by its `pubkeys` tree depth
///         (`size = 2^depth`): minimal preset `(8, 8, 5)` = 32 members, mainnet `(32, 256, 9)` = 512.
contract EthE2EVerifier is EthMainnetVerifier {
    uint64 public immutable SLOTS_PER_EPOCH;
    uint64 public immutable EPOCHS_PER_SYNC_COMMITTEE_PERIOD;
    uint256 public immutable SYNC_COMMITTEE_DEPTH;

    /// @dev A value below the minimal preset (8 slots per epoch, 8 epochs per period, depth 5), or a
    ///      committee deeper than mainnet's (depth 9, 512 members).
    error InvalidPreset();

    constructor(uint64 slotsPerEpoch, uint64 epochsPerSyncCommitteePeriod, uint256 syncCommitteeDepth) {
        if (
            slotsPerEpoch < 8 || epochsPerSyncCommitteePeriod < 8 || syncCommitteeDepth < 5
                || syncCommitteeDepth > ClprCommitteeMerkle.DEPTH
        ) revert InvalidPreset();
        SLOTS_PER_EPOCH = slotsPerEpoch;
        EPOCHS_PER_SYNC_COMMITTEE_PERIOD = epochsPerSyncCommitteePeriod;
        SYNC_COMMITTEE_DEPTH = syncCommitteeDepth;
    }

    function _slotsPerEpoch() internal view override returns (uint64) {
        return SLOTS_PER_EPOCH;
    }

    function _epochsPerSyncCommitteePeriod() internal view override returns (uint64) {
        return EPOCHS_PER_SYNC_COMMITTEE_PERIOD;
    }

    function _syncCommitteeDepth() internal view override returns (uint256) {
        return SYNC_COMMITTEE_DEPTH;
    }
}
