// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {ClprBls12381} from "@hiero-ledger/clpr/libraries/proof/beacon/ClprBls12381.sol";
import {ClprBeaconSpec} from "@hiero-ledger/clpr/libraries/proof/beacon/ClprBeaconSpec.sol";

/// @title ClprBeaconSsz
/// @notice Helpers for SSZ Merkle-proof verification used by the Ethereum mainnet verifier.
/// Ethereum's beacon chain uses SSZ with sha256-based binary Merkle trees.
/// Each leaf is sha256-hashed, and internal nodes are sha256(left || right).
library ClprBeaconSsz {
    error SszProofLengthMismatch(uint256 got, uint256 expected);
    error InvalidPubkeyLength();

    /// @notice Verify an SSZ Merkle inclusion proof.
    /// @param leaf         The 32-byte leaf value (already sha256-hashed if required).
    /// @param proof        Array of 32-byte sibling hashes from leaf up to (but excluding) root.
    /// @param gindex       Generalized index of the leaf in the tree.
    /// @return True iff `proof.length` is exactly the depth of `gindex` and `leaf` folds up to
    ///         `root`. The depth check stops a short branch from passing an internal node off as the leaf.
    function verifyProof(bytes32 leaf, bytes32[] memory proof, bytes32 root, uint256 gindex)
        internal
        pure
        returns (bool)
    {
        if (gindex >> proof.length != 1) return false;
        bytes32 computed = leaf;
        uint256 idx = gindex;
        for (uint256 i = 0; i < proof.length; i++) {
            // An odd index is a right child.
            computed = idx & 1 == 1 ? _hashPair(proof[i], computed) : _hashPair(computed, proof[i]);
            idx >>= 1;
        }
        return computed == root;
    }

    /// @notice `hash_tree_root` of a beacon block header given its fields, which equals the block root.
    function beaconBlockHeaderRoot(
        uint64 slot,
        uint64 proposerIndex,
        bytes32 parentRoot,
        bytes32 stateRoot,
        bytes32 bodyRoot
    ) internal pure returns (bytes32) {
        bytes32 slotChunk = _toLittleEndian(slot);
        bytes32 proposerChunk = _toLittleEndian(proposerIndex);
        // 5 fields padded with zero chunks to the next power of two.
        bytes32[8] memory chunks;
        chunks[0] = slotChunk;
        chunks[1] = proposerChunk;
        chunks[2] = parentRoot;
        chunks[3] = stateRoot;
        chunks[4] = bodyRoot;
        // chunks[5..7] remain zero
        return _merkleize8(chunks);
    }

    /// @notice `hash_tree_root` of a beacon block header, which equals the block root.
    function beaconBlockHeaderRoot(ClprBeaconSpec.BeaconBlockHeader memory header) internal pure returns (bytes32) {
        return
            beaconBlockHeaderRoot(
                header.slot, header.proposerIndex, header.parentRoot, header.stateRoot, header.bodyRoot
            );
    }

    /// @notice `compute_signing_root`: `hash_tree_root(SigningData{object_root, domain})`, which is
    ///         `sha256(blockHeaderRoot || domain)`.
    function computeSigningRoot(bytes32 blockHeaderRoot, bytes32 domain) internal pure returns (bytes32) {
        return _hashPair(blockHeaderRoot, domain);
    }

    /// @notice `compute_domain(DOMAIN_SYNC_COMMITTEE, forkVersion, genesisValidatorsRoot)`.
    ///         `fork_data_root = sha256(pad32(forkVersion) || genesisValidatorsRoot)`;
    ///         `domain = DOMAIN_SYNC_COMMITTEE(0x07000000) || fork_data_root[0:28]`.
    function computeSyncCommitteeDomain(bytes4 forkVersion, bytes32 genesisValidatorsRoot)
        internal
        pure
        returns (bytes32)
    {
        bytes32 paddedVersion = bytes32(forkVersion);
        bytes32 forkDataRoot = _hashPair(paddedVersion, genesisValidatorsRoot);
        return bytes32(ClprBeaconSpec.DOMAIN_SYNC_COMMITTEE) | (forkDataRoot >> 32);
    }

    /// @notice SSZ `hash_tree_root(SyncCommittee)` from the `pubkeys` root and the 128-byte uncompressed
    ///         aggregate: `sha256(pubkeysRoot || sha256(compressed48(aggregate) || 16 zero bytes))`.
    /// @dev    Binds the aggregate only if it is a valid G1 point; see {ClprCommitteeMerkle}.
    function syncCommitteeRoot(bytes32 pubkeysRoot, bytes memory uncompressedAggregate)
        internal
        pure
        returns (bytes32)
    {
        return _hashPair(pubkeysRoot, _pubkeyHash64(ClprBls12381.compressG1(uncompressedAggregate)));
    }

    /// @dev SSZ leaf for a 48-byte BLS pubkey: `sha256(pubkey || 16 zero bytes)` (padded to 64).
    function _pubkeyHash64(bytes memory pubkey48) private pure returns (bytes32) {
        if (pubkey48.length != ClprBls12381.G1_COMPRESSED_LENGTH) revert InvalidPubkeyLength();
        return sha256(abi.encodePacked(pubkey48, bytes16(0)));
    }

    /// @dev SSZ uintN chunk: the value little-endian, zero-padded to 32 bytes (a full byte reversal).
    ///      Byte-by-byte walkthrough: `README.md` in this directory, "Byte reversal (`_toLittleEndian`)".
    function _toLittleEndian(uint256 v) private pure returns (bytes32) {
        v = ((v & 0xFF00FF00FF00FF00FF00FF00FF00FF00FF00FF00FF00FF00FF00FF00FF00FF00) >> 8)
            | ((v & 0x00FF00FF00FF00FF00FF00FF00FF00FF00FF00FF00FF00FF00FF00FF00FF00FF) << 8);
        v = ((v & 0xFFFF0000FFFF0000FFFF0000FFFF0000FFFF0000FFFF0000FFFF0000FFFF0000) >> 16)
            | ((v & 0x0000FFFF0000FFFF0000FFFF0000FFFF0000FFFF0000FFFF0000FFFF0000FFFF) << 16);
        v = ((v & 0xFFFFFFFF00000000FFFFFFFF00000000FFFFFFFF00000000FFFFFFFF00000000) >> 32)
            | ((v & 0x00000000FFFFFFFF00000000FFFFFFFF00000000FFFFFFFF00000000FFFFFFFF) << 32);
        v = ((v & 0xFFFFFFFFFFFFFFFF0000000000000000FFFFFFFFFFFFFFFF0000000000000000) >> 64)
            | ((v & 0x0000000000000000FFFFFFFFFFFFFFFF0000000000000000FFFFFFFFFFFFFFFF) << 64);
        return bytes32((v >> 128) | (v << 128));
    }

    function _merkleize8(bytes32[8] memory chunks) private pure returns (bytes32) {
        bytes32 n00 = _hashPair(chunks[0], chunks[1]);
        bytes32 n01 = _hashPair(chunks[2], chunks[3]);
        bytes32 n10 = _hashPair(chunks[4], chunks[5]);
        bytes32 n11 = _hashPair(chunks[6], chunks[7]);
        bytes32 m0 = _hashPair(n00, n01);
        bytes32 m1 = _hashPair(n10, n11);
        return _hashPair(m0, m1);
    }

    function _hashPair(bytes32 left, bytes32 right) private pure returns (bytes32) {
        return sha256(abi.encodePacked(left, right));
    }
}
