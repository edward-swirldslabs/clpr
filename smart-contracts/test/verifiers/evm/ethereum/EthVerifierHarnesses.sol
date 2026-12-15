// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {EthMainnetVerifier} from "@hiero-ledger/clpr/verifiers/evm/ethereum/EthMainnetVerifier.sol";
import {RLP} from "@openzeppelin/contracts/utils/RLP.sol";
import {Memory} from "@openzeppelin/contracts/utils/Memory.sol";
import {EthMainnetCodec} from "@hiero-ledger/clpr/verifiers/evm/ethereum/EthMainnetCodec.sol";

/// @dev Exposes verifier and codec internals so vm.expectRevert can catch their reverts.
contract EthMainnetVerifierTestHarness is EthMainnetVerifier {
    constructor() {}

    function slotsPerEpoch() external view returns (uint64) {
        return _slotsPerEpoch();
    }

    function epochsPerSyncCommitteePeriod() external view returns (uint64) {
        return _epochsPerSyncCommitteePeriod();
    }

    function syncCommitteeDepth() external view returns (uint256) {
        return _syncCommitteeDepth();
    }

    function decodeTrustAnchor(bytes calldata ta) external pure returns (EthMainnetCodec.TrustAnchor memory) {
        return EthMainnetCodec.decodeTrustAnchor(ta);
    }

    function encodeTrustAnchor(EthMainnetCodec.TrustAnchor memory anchor) external pure returns (bytes memory) {
        return EthMainnetCodec.encodeTrustAnchor(anchor);
    }

    function executionHeaderStateRoot(bytes memory executionHeader) external pure returns (bytes32) {
        return EthMainnetCodec.executionHeaderStateRoot(executionHeader);
    }

    function decodeBundleContent(bytes memory data) external pure returns (bytes[] memory messages) {
        return _decodeBundleContent(data);
    }

    /// `nonSignerProofsRlp` is the RLP list of non-signer entries, as it sits in the payload.
    function verifyBlsExt(
        bytes32 committeeRoot,
        bytes memory aggregatePubkey,
        bytes memory nonSignerProofsRlp,
        bytes memory signature,
        bytes memory bits,
        bytes32 beaconBlockRoot,
        bytes4 forkVersion,
        bytes32 gvr
    ) external view {
        _verifyBls(
            committeeRoot,
            aggregatePubkey,
            Memory.asSlice(nonSignerProofsRlp),
            signature,
            bits,
            beaconBlockRoot,
            forkVersion,
            gvr
        );
    }
}
