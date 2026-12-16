// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {ClprTypes} from "@hiero-ledger/clpr/service/libraries/ClprTypes.sol";
import {ClprHieroStateProof} from "@hiero-ledger/clpr/verifiers/proof/hiero/ClprHieroStateProof.sol";
import {ClprHieroMerkleProof} from "@hiero-ledger/clpr/verifiers/proof/hiero/ClprHieroMerkleProof.sol";
import {ClprHieroProofIndex} from "@hiero-ledger/clpr/verifiers/proof/hiero/ClprHieroProofIndex.sol";

/// @dev External entry points over the calldata-based `StateProof` index, so tests can drive it from memory
///      proofs. An index is only valid inside the frame that built it, so every function takes the raw wire.
contract HieroProofHarness {
    function pathCount(bytes calldata wire) external pure returns (uint256) {
        return ClprHieroStateProof.pathCount(ClprHieroStateProof.index(wire));
    }

    function signatureLength(bytes calldata wire) external pure returns (uint256) {
        return ClprHieroStateProof.index(wire).sigLength;
    }

    function signature(bytes calldata wire) external pure returns (bytes memory) {
        return ClprHieroStateProof.copySignature(ClprHieroStateProof.index(wire));
    }

    /// @dev The index flattened for comparison: the block signature, and per path its content kind and bytes.
    function indexDump(bytes calldata wire)
        external
        pure
        returns (bytes memory sig, uint8[] memory kinds, bytes[] memory contents)
    {
        ClprHieroProofIndex.StateProofIndex memory p = ClprHieroStateProof.index(wire);
        sig = ClprHieroStateProof.copySignature(p);
        uint256 n = ClprHieroStateProof.pathCount(p);
        kinds = new uint8[](n);
        contents = new bytes[](n);
        for (uint256 i = 0; i < n; i++) {
            // casting to 'uint8' is safe because the kind is the top byte of the word.
            // forge-lint: disable-next-line(unsafe-typecast)
            kinds[i] = uint8(p.paths[2 * i] >> 248);
            contents[i] = ClprHieroProofIndex.copyContent(p, i);
        }
    }

    function hasStateItemLeaf(bytes calldata wire, uint256 i) external pure returns (bool) {
        return ClprHieroStateProof.hasStateItemLeaf(ClprHieroStateProof.index(wire), i);
    }

    function firstStateItemPath(bytes calldata wire) external pure returns (uint256) {
        return ClprHieroStateProof.firstStateItemPath(ClprHieroStateProof.index(wire));
    }

    function stateItemLeaf(bytes calldata wire, uint256 i) external pure returns (bytes memory) {
        return ClprHieroStateProof.copyStateItemLeaf(ClprHieroStateProof.index(wire), i);
    }

    /// @dev Root of path `i`, following `next_path_index` chains.
    function root(bytes calldata wire, uint256 i) external view returns (bytes32) {
        return ClprHieroMerkleProof.computeChainedRoot(ClprHieroStateProof.index(wire), i);
    }

    /// @dev Roots of `starts`, folded in order on one shared index.
    function roots(bytes calldata wire, uint256[] calldata starts) external view returns (bytes32[] memory out) {
        ClprHieroProofIndex.StateProofIndex memory sp = ClprHieroStateProof.index(wire);
        out = new bytes32[](starts.length);
        for (uint256 k = 0; k < starts.length; k++) {
            out[k] = ClprHieroMerkleProof.computeChainedRoot(sp, starts[k]);
        }
    }

    /// @dev Gas of folding `first` and then `second` on one shared index.
    function foldGas(bytes calldata wire, uint256 first, uint256 second)
        external
        view
        returns (uint256 firstGas, uint256 secondGas)
    {
        ClprHieroProofIndex.StateProofIndex memory sp = ClprHieroStateProof.index(wire);
        uint256 g = gasleft();
        ClprHieroMerkleProof.computeChainedRoot(sp, first);
        firstGas = g - gasleft();
        g = gasleft();
        ClprHieroMerkleProof.computeChainedRoot(sp, second);
        secondGas = g - gasleft();
    }

    /// @dev Root of the first state-item path, i.e. the block root `HieroVerifier` signs over.
    function blockRoot(bytes calldata wire) external view returns (bytes32) {
        ClprHieroProofIndex.StateProofIndex memory sp = ClprHieroStateProof.index(wire);
        return ClprHieroMerkleProof.computeChainedRoot(sp, ClprHieroStateProof.firstStateItemPath(sp));
    }

    function extractDecodedQueueData(bytes calldata wire, bytes32 blockRoot_)
        external
        view
        returns (
            ClprTypes.Channel memory channel,
            bytes[] memory messagePayloads,
            bytes memory manifestWire,
            uint64 lastMessageId,
            bytes32 lastMessageRunningHash
        )
    {
        return ClprHieroStateProof.extractDecodedQueueData(ClprHieroStateProof.index(wire), blockRoot_);
    }

    function extractManifestWire(bytes calldata wire, bytes32 blockRoot_) external view returns (bytes memory) {
        return ClprHieroStateProof.extractManifestWire(ClprHieroStateProof.index(wire), blockRoot_);
    }

    function extractConfigAndManifest(bytes calldata wire, bytes32 blockRoot_)
        external
        view
        returns (bytes memory configWire, bytes memory manifestWire)
    {
        return ClprHieroStateProof.extractConfigAndManifest(ClprHieroStateProof.index(wire), blockRoot_);
    }
}
