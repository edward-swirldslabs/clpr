// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {Memory} from "@openzeppelin/contracts/utils/Memory.sol";
import {ClprBeaconSpec} from "@hiero-ledger/clpr/verifiers/proof/beacon/ClprBeaconSpec.sol";
import {ClprBls12381} from "@hiero-ledger/clpr/verifiers/proof/beacon/ClprBls12381.sol";

/// @title ClprCommitteeMerkle
/// @notice The beacon chain's own commitment to the sync-committee pubkeys: the SSZ
///         `hash_tree_root` of `SyncCommittee.pubkeys` (`Vector[BLSPubkey, SYNC_COMMITTEE_SIZE]`).
///
/// Tree shape:
///   - 2^depth leaves (512 on mainnet), leaf_i = sha256(compressed48(key_i) ‖ 16 zero bytes), where `key_i` arrives as a
///     128-byte EIP-2537 G1 point and is compressed on-chain;
///   - parent = sha256(left ‖ right); complete binary tree of `depth` levels (9 on mainnet);
///   - inclusion is POSITIONAL: bit j of the committee index says whether the running hash is the
///     right child at level j. Binding the key to its index is what stops a relay from passing an
///     arbitrary point as a "non-signer" (the q = aggregate − forged attack) — only the key that
///     the beacon committed at that bitvector position can fold to the root.
library ClprCommitteeMerkle {
    // DEPTH must stay log2(COMMITTEE_SIZE); a consistency test asserts `1 << DEPTH == COMMITTEE_SIZE`.
    uint256 internal constant COMMITTEE_SIZE = ClprBeaconSpec.SYNC_COMMITTEE_SIZE;
    uint256 internal constant DEPTH = 9; // log2(COMMITTEE_SIZE)
    uint256 internal constant KEY_LENGTH = 128; // uncompressed EIP-2537 G1

    /// @notice A call to the SHA-256 precompile (0x02) failed.
    error CommitteeMerkleSha256Failed();

    /// @notice SSZ leaf of one 128-byte uncompressed key: `sha256(compressed48 ‖ 16 zero bytes)`.
    function leaf(bytes memory key) internal view returns (bytes32 result) {
        bytes memory compressed = ClprBls12381.compressG1(key);
        bool ok;
        assembly ("memory-safe") {
            mstore(0x20, 0)
            mcopy(0x00, add(compressed, 0x20), 48)
            ok := staticcall(gas(), 0x02, 0x00, 0x40, 0x00, 0x20)
            result := mload(0x00)
        }
        if (!ok) revert CommitteeMerkleSha256Failed();
    }

    // ── Committee shape, all derived from the tree depth ──

    /// @notice Members of a committee whose `pubkeys` tree has `depth` levels: 512 on mainnet.
    function committeeSize(uint256 depth) internal pure returns (uint256) {
        return 2 ** depth;
    }

    /// @notice Bytes of its `Bitvector[committeeSize]` participation bits: 64 on mainnet.
    function bitsLength(uint256 depth) internal pure returns (uint256) {
        return 2 ** depth / 8;
    }

    /// @notice One non-signer entry on the wire: key (128) ‖ `depth` bottom-up siblings. 416 on mainnet.
    function entryLength(uint256 depth) internal pure returns (uint256) {
        return KEY_LENGTH + depth * 32;
    }

    /// @notice Verify a wire entry (`key ‖ proof`, read in place from `entry`) proves its key at
    ///         committee `index` under `expectedRoot`, in a tree of `depth` (log2 of the committee
    ///         size); on success `key` is the extracted 128-byte key. `ok` is false on any shape or
    ///         fold mismatch (caller reverts).
    function verifyAndExtractKey(Memory.Slice entry, uint256 index, bytes32 expectedRoot, uint256 depth)
        internal
        view
        returns (bool ok, bytes memory key)
    {
        if (Memory.length(entry) != entryLength(depth) || index >> depth != 0) return (false, key);
        bytes32 raw = Memory.Slice.unwrap(entry); // OZ Memory packing: length(128) ‖ pointer(128)
        uint256 ptr;
        assembly ("memory-safe") {
            ptr := and(raw, shr(128, not(0)))
            key := mload(0x40)
            mstore(key, KEY_LENGTH)
            mcopy(add(key, 32), ptr, KEY_LENGTH)
            mstore(0x40, add(key, add(32, KEY_LENGTH)))
        }
        bytes32 computed = leaf(key);
        bool success = true;
        assembly ("memory-safe") {
            let proofPtr := add(ptr, KEY_LENGTH)
            for { let j := 0 } lt(j, depth) { j := add(j, 1) } {
                let sib := mload(add(proofPtr, shl(5, j)))
                switch and(shr(j, index), 1)
                case 1 {
                    mstore(0x00, sib)
                    mstore(0x20, computed)
                }
                default {
                    mstore(0x00, computed)
                    mstore(0x20, sib)
                }
                success := and(success, staticcall(gas(), 0x02, 0x00, 0x40, 0x00, 0x20))
                computed := mload(0x00)
            }
        }
        ok = success && computed == expectedRoot;
    }
}
