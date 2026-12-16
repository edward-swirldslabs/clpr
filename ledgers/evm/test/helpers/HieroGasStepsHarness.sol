// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {ClprHieroStateProof} from "@hiero-ledger/clpr/verifiers/proof/hiero/ClprHieroStateProof.sol";
import {ClprHieroProofIndex} from "@hiero-ledger/clpr/verifiers/proof/hiero/ClprHieroProofIndex.sol";
import {ClprHieroMerkleProof} from "@hiero-ledger/clpr/verifiers/proof/hiero/ClprHieroMerkleProof.sol";

interface IHintsHarness {
    function verifyHintsAggregate(bytes calldata vk, bytes calldata sig, bytes calldata root) external view;
}

/// @dev On-chain twin of test/verifiers/hiero/gas/GasUsage.t.sol: measures each verifier step with gasleft()
///      so the same breakdown can be read from any live chain through eth_call.
contract HieroGasStepsHarness {
    struct In {
        bytes rawProof;
        bytes hintsVk;
        bytes hintsSig;
        bytes blockRoot;
        address hints;
    }

    /// @return g [index, merkle1, merkle2, hints, total]
    function breakdown(In calldata i) external view returns (uint256[5] memory g) {
        uint256 g0 = gasleft();
        ClprHieroProofIndex.StateProofIndex memory sp = ClprHieroStateProof.index(i.rawProof);
        g[0] = g0 - gasleft();

        g0 = gasleft();
        uint256 baseIdx = ClprHieroStateProof.firstStateItemPath(sp);
        ClprHieroMerkleProof.computeChainedRoot(sp, baseIdx);
        g[1] = g0 - gasleft();

        g0 = gasleft();
        for (uint256 k = 0; k < ClprHieroStateProof.pathCount(sp); k++) {
            if (!ClprHieroStateProof.hasStateItemLeaf(sp, k) || baseIdx == k) continue;
            ClprHieroMerkleProof.computeChainedRoot(sp, k);
        }
        g[2] = g0 - gasleft();

        g0 = gasleft();
        IHintsHarness(i.hints).verifyHintsAggregate(i.hintsVk, i.hintsSig, i.blockRoot);
        g[3] = g0 - gasleft();

        g[4] = g[0] + g[1] + g[2] + g[3];
    }
}
