// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {ClprHieroProofIndex} from "@hiero-ledger/clpr/libraries/proof/hiero/ClprHieroProofIndex.sol";

/// @title ClprHieroMerkleProof
/// @notice SHA-256 binary merkle path folder for Hiero `MerklePath` proofs
///         (`block/stream/state_proof.proto`). Folds siblings bottom-to-top
///         with the `is_left` flag controlling combine order; every hash is
///         domain-separated by a `HashPrefix` byte.
library ClprHieroMerkleProof {
    /// @notice Domain-separation prefix of a Hiero block-tree hash
    /// @dev The member's value is the prefix byte on the wire: never reorder.
    enum HashPrefix {
        Leaf, // 0x00
        SingleChild, // 0x01: unary climb, empty sibling
        InternalNode // 0x02
    }

    /// @notice The leaf path has no computable base hash (all content variants are empty).
    error MerkleProofNoBaseHash();
    /// @notice A cycle was detected while following `next_path_index` chain links.
    error MerkleProofChainCycle();
    /// @notice A `next_path_index` link points outside the `paths` array.
    error MerkleProofChainOutOfRange(uint256 index);
    /// @notice A non-leaf spine path unexpectedly carries leaf content.
    error MerkleProofChainHasContent(uint256 pathIndex);
    /// @notice A hash on a path is neither empty (a sibling only) nor 32 bytes.
    error MerkleProofBadHashLength(uint256 length);
    /// @notice The requested `startIndex` is out of range for the given `paths` array.
    error MerkleProofStartIndexOutOfRange(uint256 startIndex);

    /// @dev Marker for "no further path in the chain" — equals
    ///      `MerklePath.next_path_index` when set to UINT32_MAX (the proto
    ///      comment's `-1` sentinel from `BlockStateProofGenerator.java:57`).
    uint32 internal constant TERMINATOR = type(uint32).max;

    /// @notice Folds the path at `startIndex`, and every path it chains to through `next_path_index`, into a root.
    ///         Used when the caller has *already* picked which leaf-bearing path to anchor on (e.g. iterating
    ///         over every state-item leaf in a bundle and checking each chain against a known block root).
    /// @dev    The start path supplies the base hash: its `hash`, or `sha256(0x00 || leaf)` of its leaf. A hop
    ///         target must carry no content. Siblings are read from calldata, so `proof` must come from this
    ///         call frame. An empty sibling is a unary climb (`HashPrefix.SingleChild`), any other a binary
    ///         combine (`HashPrefix.InternalNode`), with `is_left` choosing the order.
    function computeChainedRoot(ClprHieroProofIndex.StateProofIndex memory proof, uint256 startIndex)
        internal
        view
        returns (bytes32)
    {
        if (startIndex >= ClprHieroProofIndex.pathCount(proof)) revert MerkleProofStartIndexOutOfRange(startIndex);
        return ClprHieroProofIndex.fold(proof, startIndex);
    }

    /// @notice Hash of a leaf: sha256(0x00 || leaf).
    function hashLeaf(bytes memory leaf) internal pure returns (bytes32) {
        return sha256(abi.encodePacked(bytes1(uint8(HashPrefix.Leaf)), leaf));
    }

    /// @notice Hash of an internal node: sha256(0x02 || left || right).
    function hashInternalNode(bytes32 left, bytes32 right) internal pure returns (bytes32) {
        return sha256(abi.encodePacked(bytes1(uint8(HashPrefix.InternalNode)), left, right));
    }
}
