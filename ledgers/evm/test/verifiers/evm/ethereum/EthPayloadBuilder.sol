// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {EthCommitteeFixtures} from "@test/verifiers/evm/ethereum/EthCommitteeFixtures.sol";
import {ClprBeaconSpec} from "@hiero-ledger/clpr/verifiers/proof/beacon/ClprBeaconSpec.sol";
import {ClprBeaconSsz} from "@hiero-ledger/clpr/verifiers/proof/beacon/ClprBeaconSsz.sol";
import {ClprBls12381} from "@hiero-ledger/clpr/verifiers/proof/beacon/ClprBls12381.sol";
import {EthMainnetCodec} from "@hiero-ledger/clpr/verifiers/evm/ethereum/EthMainnetCodec.sol";
import {RLP} from "@openzeppelin/contracts/utils/RLP.sol";

/// @title EthPayloadBuilder
/// @notice Builds the beacon side of `EthBundlePayload` sections with real BLS signatures and real
///         SSZ folds: signed attested headers, the beacon state behind them, finalized light-client
///         headers, committee rotations, deliveries and the payload envelope.
/// @dev Each attested header's `state_root` is the root of ONE partial `BeaconState` tree that holds
///      both `finalized_checkpoint.root` (gindex 735) and `next_sync_committee` (gindex 2946). The two
///      branches share their top siblings and each carries the other's subtree root, so they must
///      come from the same tree; folding them separately would give two different state roots.
///      Committees are the synthetic `sk` committees of {EthCommitteeFixtures}: 512 distinct keys each.
abstract contract EthPayloadBuilder is EthCommitteeFixtures {
    uint64 internal constant BUILDER_PROPOSER_INDEX = 7;
    /// @dev How far a finalized header sits behind its attested header (two epochs, as on mainnet).
    uint64 internal constant FINALITY_LAG = 64;

    /// @dev One signed attested header and the finality material built under it, RLP-encoded.
    struct SignedFinality {
        bytes attestedRlp;
        /// @dev `attestedSlot + 1` by default; deliveries only. Not signed, so a test may overwrite it freely.
        bytes signatureSlotRlp;
        bytes syncAggregateRlp;
        bytes nonSignersRlp;
        bytes finalityBranchRlp;
        bytes nextCommitteeBranchRlp;
        bytes32 attestedRoot;
        bytes32 signingRoot;
        bytes32 stateRoot;
    }

    /// @dev A finalized block whose body holds `keccak256(executionHeader)` at gindex 2856, where
    ///      `executionHeader` is a synthetic RLP execution header carrying the caller's `stateRoot`.
    struct FinalizedBlock {
        ClprBeaconSpec.BeaconBlockHeader beacon;
        bytes executionHeader;
        bytes32[] executionBranch;
    }

    // ─────────────────────────────────────────────────────────────────────────
    //   Beacon state and signatures
    // ─────────────────────────────────────────────────────────────────────────

    /// @dev Partial `BeaconState` tree with `finalizedRoot` at gindex 735 and `nextCommitteeLeaf` at
    ///      gindex 2946; every other node is a tagged synthetic hash.
    function _stateTree(bytes32 finalizedRoot, bytes32 nextCommitteeLeaf)
        internal
        pure
        returns (bytes32 stateRoot, bytes32[] memory finalityBranch, bytes32[] memory nextCommitteeBranch)
    {
        uint256[] memory gindices = new uint256[](2);
        (gindices[0], gindices[1]) = (ClprBeaconSpec.FINALIZED_ROOT_GINDEX, ClprBeaconSpec.NEXT_SYNC_COMMITTEE_GINDEX);
        bytes32[] memory leaves = new bytes32[](2);
        (leaves[0], leaves[1]) = (finalizedRoot, nextCommitteeLeaf);
        bytes32[][] memory branches;
        (stateRoot, branches) = _sparseTree(gindices, leaves, "state");
        (finalityBranch, nextCommitteeBranch) = (branches[0], branches[1]);
    }

    /// @dev Attested header at `attestedSlot` whose state names `finalized` (and `nextCommitteeLeaf`),
    ///      signed by `signers` members of the committee at secret key `sk`.
    function _signFinality(
        uint64 attestedSlot,
        ClprBeaconSpec.BeaconBlockHeader memory finalized,
        bytes32 nextCommitteeLeaf,
        uint256 sk,
        uint256 signers
    ) internal view returns (SignedFinality memory) {
        return _signFinality(attestedSlot, finalized, nextCommitteeLeaf, sk, signers, keccak256("attested-body"));
    }

    /// @dev As above, with the attested header's own `body_root` chosen by the caller.
    function _signFinality(
        uint64 attestedSlot,
        ClprBeaconSpec.BeaconBlockHeader memory finalized,
        bytes32 nextCommitteeLeaf,
        uint256 sk,
        uint256 signers,
        bytes32 attestedBodyRoot
    ) internal view returns (SignedFinality memory s) {
        bytes32[] memory finalityBranch;
        bytes32[] memory nextCommitteeBranch;
        (s.stateRoot, finalityBranch, nextCommitteeBranch) =
            _stateTree(ClprBeaconSsz.beaconBlockHeaderRoot(finalized), nextCommitteeLeaf);

        ClprBeaconSpec.BeaconBlockHeader memory attested = ClprBeaconSpec.BeaconBlockHeader({
            slot: attestedSlot,
            proposerIndex: BUILDER_PROPOSER_INDEX,
            parentRoot: keccak256("attested-parent"),
            stateRoot: s.stateRoot,
            bodyRoot: attestedBodyRoot
        });
        s.attestedRoot = ClprBeaconSsz.beaconBlockHeaderRoot(attested);
        s.signingRoot = ClprBeaconSsz.computeSigningRoot(
            s.attestedRoot, ClprBeaconSsz.computeSyncCommitteeDomain(FORK_VERSION, GVR)
        );

        s.attestedRlp = _headerRlp(attested);
        s.signatureSlotRlp = RLP.encode(uint256(attestedSlot + 1));
        s.syncAggregateRlp = _syncAggregateRlp(_bits(signers), _aggSig(s.signingRoot, signers, sk));
        s.nonSignersRlp = _nonSignerListRlp(_committeeSize() - signers, sk);
        s.finalityBranchRlp = _encodeBranch(finalityBranch);
        s.nextCommitteeBranchRlp = _encodeBranch(nextCommitteeBranch);
    }

    /// @dev `nonSignerProofs` for the last `count` members of committee `sk`, each with its own path.
    function _nonSignerListRlp(uint256 count, uint256 sk) internal view returns (bytes memory) {
        return _nonSignerListOf(_nonSignerEntries(sk, _lastIndices(count)));
    }

    // ─────────────────────────────────────────────────────────────────────────
    //   Finalized block
    // ─────────────────────────────────────────────────────────────────────────

    /// @dev A finalized block at `slot` whose bid `parent_block_hash` (gindex 2856) is the hash of an
    ///      execution header with `stateRoot = executionStateRoot`.
    function _finalizedBlock(uint64 slot, bytes32 executionStateRoot) internal pure returns (FinalizedBlock memory f) {
        f.executionHeader = _executionHeaderRlp(executionStateRoot);
        f.executionBranch = new bytes32[](ClprBeaconSpec.EXECUTION_BLOCK_HASH_DEPTH);
        for (uint256 i = 0; i < f.executionBranch.length; i++) {
            f.executionBranch[i] = keccak256(abi.encodePacked("body-branch", i));
        }
        f.beacon = ClprBeaconSpec.BeaconBlockHeader({
            slot: slot,
            proposerIndex: BUILDER_PROPOSER_INDEX,
            parentRoot: keccak256("finalized-parent"),
            stateRoot: keccak256("finalized-state"),
            bodyRoot: _foldSsz(
                keccak256(f.executionHeader), f.executionBranch, ClprBeaconSpec.EXECUTION_BLOCK_HASH_GINDEX
            )
        });
    }

    /// @dev `[beacon, executionBlockHashBranch, executionHeader]`.
    function _finalizedExecutionRlp(
        ClprBeaconSpec.BeaconBlockHeader memory beacon,
        bytes memory executionHeader,
        bytes32[] memory executionBranch
    ) internal pure returns (bytes memory) {
        bytes[] memory f = new bytes[](EthMainnetCodec.FINALIZED_EXECUTION_FIELDS);
        f[0] = _headerRlp(beacon);
        f[1] = _encodeBranch(executionBranch);
        f[2] = RLP.encode(executionHeader);
        return RLP.encode(f);
    }

    function _finalizedExecutionRlp(FinalizedBlock memory f) internal pure returns (bytes memory) {
        return _finalizedExecutionRlp(f.beacon, f.executionHeader, f.executionBranch);
    }

    /// @dev A Prague-shaped (21-field) RLP execution header with `stateRoot` at item 3.
    function _executionHeaderRlp(bytes32 stateRoot) internal pure returns (bytes memory) {
        return RLP.encode(_executionHeaderFields(stateRoot));
    }

    function _executionHeaderFields(bytes32 stateRoot) internal pure returns (bytes[] memory h) {
        h = new bytes[](21);
        h[0] = RLP.encode(keccak256("exec-parent")); // parentHash
        h[1] = RLP.encode(keccak256(hex"c0")); // ommersHash: keccak256(rlp([]))
        h[2] = RLP.encode(abi.encodePacked(address(0xFEE))); // coinbase
        h[3] = RLP.encode(stateRoot);
        h[4] = RLP.encode(keccak256("exec-tx-root")); // transactionsRoot
        h[5] = RLP.encode(keccak256("exec-receipts-root")); // receiptsRoot
        h[6] = RLP.encode(new bytes(256)); // logsBloom
        h[7] = RLP.encode(uint256(0)); // difficulty
        h[8] = RLP.encode(uint256(22_000_000)); // number
        h[9] = RLP.encode(uint256(36_000_000)); // gasLimit
        h[10] = RLP.encode(uint256(12_000_000)); // gasUsed
        h[11] = RLP.encode(uint256(1_790_000_000)); // timestamp
        h[12] = RLP.encode(bytes("")); // extraData
        h[13] = RLP.encode(keccak256("exec-prev-randao")); // mixHash
        h[14] = RLP.encode(abi.encodePacked(bytes8(0))); // nonce
        h[15] = RLP.encode(uint256(7 gwei)); // baseFeePerGas
        h[16] = RLP.encode(keccak256("exec-withdrawals-root")); // withdrawalsRoot
        h[17] = RLP.encode(uint256(0)); // blobGasUsed
        h[18] = RLP.encode(uint256(0)); // excessBlobGas
        h[19] = RLP.encode(keccak256("exec-parent-beacon-root")); // parentBeaconBlockRoot
        h[20] = RLP.encode(keccak256("exec-requests-hash")); // requestsHash
    }

    // ─────────────────────────────────────────────────────────────────────────
    //   Payload sections
    // ─────────────────────────────────────────────────────────────────────────

    /// @dev A rotation attested in `period`, signed by the committee at `signerSk` (the window's `next`),
    ///      installing the committee at `nextSk`. Its finalized header sits in the same period, at the
    ///      period's first slot.
    function _rotationRlp(uint64 period, uint256 signerSk, uint256 nextSk, uint256 signers)
        internal
        view
        returns (bytes memory)
    {
        bytes memory nextAggregate = _committeeAggregate(nextSk);
        bytes32 nextCommitteeLeaf = _committeeRootFromCompressed(
            _compressedKeys(_committeeSize(), nextSk), ClprBls12381.compressG1(nextAggregate)
        );
        ClprBeaconSpec.BeaconBlockHeader memory finalized = ClprBeaconSpec.BeaconBlockHeader({
            slot: period * SLOTS_PER_SYNC_COMMITTEE_PERIOD,
            proposerIndex: BUILDER_PROPOSER_INDEX,
            parentRoot: keccak256("rotation-finalized-parent"),
            stateRoot: keccak256("rotation-finalized-state"),
            bodyRoot: keccak256("rotation-finalized-body")
        });
        SignedFinality memory s = _signFinality(
            period * SLOTS_PER_SYNC_COMMITTEE_PERIOD + FINALITY_LAG + 17,
            finalized,
            nextCommitteeLeaf,
            signerSk,
            signers
        );

        bytes[] memory f = new bytes[](EthMainnetCodec.ROTATION_FIELDS);
        f[0] = s.attestedRlp;
        f[1] = s.syncAggregateRlp;
        f[2] = s.nonSignersRlp;
        f[3] = _headerRlp(finalized);
        f[4] = s.finalityBranchRlp;
        f[5] = _encodeCommitteeCommitment(
            _committeeMerkleRoot(_uncompressedKeys(_committeeSize(), nextSk)), nextAggregate
        );
        f[6] = s.nextCommitteeBranchRlp;
        return RLP.encode(f);
    }

    /// @dev The eleven delivery fields. Pass empty `manifestStorageProofRlp` and `manifestPreimage` for a
    ///      delivery without an endpoint-manifest update.
    function _deliveryRlp(
        SignedFinality memory s,
        bytes memory finalizedExecutionRlp,
        bytes memory accountProofRlp,
        bytes memory storageProofsRlp,
        bytes memory bundleContent,
        bytes memory manifestStorageProofRlp,
        bytes memory manifestPreimage
    ) internal pure returns (bytes memory) {
        bytes[] memory f = new bytes[](EthMainnetCodec.DELIVERY_FIELDS);
        f[0] = s.attestedRlp;
        f[1] = s.signatureSlotRlp;
        f[2] = s.syncAggregateRlp;
        f[3] = s.nonSignersRlp;
        f[4] = finalizedExecutionRlp;
        f[5] = s.finalityBranchRlp;
        f[6] = accountProofRlp;
        f[7] = storageProofsRlp;
        f[8] = RLP.encode(bundleContent);
        f[9] = manifestStorageProofRlp.length == 0 ? RLP.encode(new bytes[](0)) : manifestStorageProofRlp;
        f[10] = RLP.encode(manifestPreimage);
        return RLP.encode(f);
    }

    /// @dev `[rotations, delivery]`.
    function _payloadRlp(bytes[] memory rotationRlps, bytes memory deliveryRlp) internal pure returns (bytes memory) {
        bytes[] memory top = new bytes[](EthMainnetCodec.PAYLOAD_FIELDS);
        top[0] = RLP.encode(rotationRlps);
        top[1] = deliveryRlp;
        return RLP.encode(top);
    }
}
