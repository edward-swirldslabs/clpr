// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {ClprProtobufHelpers as PB} from "@hiero-ledger/clpr/service/libraries/codec/ClprProtobufHelpers.sol";

/// @dev Wraps a raw Hiero `StateProof` in the `ClprHieroProofCodec` V1 envelope that `HieroVerifier`
///      requires: field 1 version = 1, field 2 state proof, and optionally field 3 a provenance chain.
library HieroProofEnvelope {
    function wrap(bytes memory stateProof) internal pure returns (bytes memory) {
        return abi.encodePacked(PB.encodeVarintField(1, 1), PB.encodeBytesField(2, stateProof));
    }

    function wrapWithChain(bytes memory stateProof, bytes memory chain) internal pure returns (bytes memory) {
        return abi.encodePacked(wrap(stateProof), PB.encodeBytesField(3, chain));
    }

    /// @dev Witness form: field 1 version = 1, field 3 a provenance chain, field 4 a block witness, and no
    ///      state proof.
    function wrapWitness(bytes memory chain, bytes memory witness) internal pure returns (bytes memory) {
        return
            abi.encodePacked(PB.encodeVarintField(1, 1), PB.encodeBytesField(3, chain), PB.encodeBytesField(4, witness));
    }

    /// @dev Block witness: the encoded `Timestamp` (field 1), the timestamp leaf's sibling (field 2), and the
    ///      chain's last key's aggregate over sha256(0x02 || sha256(0x00 || timestamp) || sibling) (field 3).
    function encodeWitness(bytes memory timestamp, bytes memory sibling, bytes memory signature)
        internal
        pure
        returns (bytes memory)
    {
        return abi.encodePacked(
            PB.encodeBytesField(1, timestamp), PB.encodeBytesField(2, sibling), PB.encodeBytesField(3, signature)
        );
    }

    /// @dev Provenance chain: head key (field 1), then one link (field 2) per successor key and the
    ///      predecessor's aggregate over it.
    function encodeChain(bytes memory head, bytes[] memory keys, bytes[] memory sigs)
        internal
        pure
        returns (bytes memory c)
    {
        c = PB.encodeBytesField(1, head);
        for (uint256 i; i < keys.length; ++i) {
            c = abi.encodePacked(
                c,
                PB.encodeBytesField(
                    2, abi.encodePacked(PB.encodeBytesField(1, keys[i]), PB.encodeBytesField(2, sigs[i]))
                )
            );
        }
    }
}
