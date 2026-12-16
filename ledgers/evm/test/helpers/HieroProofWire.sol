// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {ClprProtobufHelpers as PB} from "@hiero-ledger/clpr/service/libraries/codec/ClprProtobufHelpers.sol";
import {ClprHieroStateProof} from "@hiero-ledger/clpr/verifiers/proof/hiero/ClprHieroStateProof.sol";

/// @dev Hiero `StateProof` wire builders for tests. Unlike `PB.encodeBytesField` they keep empty fields, which
///      matters for unary siblings and for the empty-content cases.
library HieroProofWire {
    uint32 internal constant TERMINATOR = type(uint32).max;

    function len(uint64 field, bytes memory value) internal pure returns (bytes memory) {
        return abi.encodePacked(PB.encodeFieldKey(field, 2), PB.encodeLengthDelimited(value));
    }

    function varint(uint64 field, uint64 value) internal pure returns (bytes memory) {
        return abi.encodePacked(PB.encodeFieldKey(field, 0), PB.encodeVarint(value));
    }

    /// @dev `SiblingNode` as a `MerklePath.siblings` entry. An empty `hash_` is a unary climb.
    function sibling(bool isLeft, bytes memory hash_) internal pure returns (bytes memory) {
        return len(
            ClprHieroStateProof.MP_SIBLINGS,
            abi.encodePacked(
                varint(ClprHieroStateProof.SIB_IS_LEFT, isLeft ? 1 : 0), len(ClprHieroStateProof.SIB_HASH, hash_)
            )
        );
    }

    /// @dev `MerklePath` body: siblings, `next_path_index`, then one content field (`content` empty omits it).
    function pathBody(bytes memory siblings, uint64 next, uint64 contentField, bytes memory content)
        internal
        pure
        returns (bytes memory)
    {
        bytes memory body = abi.encodePacked(siblings, varint(ClprHieroStateProof.MP_NEXT_PATH_INDEX, next));
        return content.length == 0 ? body : abi.encodePacked(body, len(contentField, content));
    }

    /// @dev A `MerklePath` as a `StateProof.paths` entry.
    function path(bytes memory body) internal pure returns (bytes memory) {
        return len(ClprHieroStateProof.SP_PATHS, body);
    }

    /// @dev `TssSignedBlockProof` as `StateProof.signed_block_proof`.
    function signed(bytes memory signature) internal pure returns (bytes memory) {
        return len(ClprHieroStateProof.SP_SIGNED_BLOCK_PROOF, len(ClprHieroStateProof.SBP_BLOCK_SIGNATURE, signature));
    }

    function stateProof(bytes memory paths, bytes memory signature) internal pure returns (bytes memory) {
        return abi.encodePacked(paths, signed(signature));
    }
}
