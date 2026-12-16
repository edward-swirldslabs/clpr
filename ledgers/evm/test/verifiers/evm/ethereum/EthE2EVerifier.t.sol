// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {EthPayloadBuilder} from "@test/verifiers/evm/ethereum/EthPayloadBuilder.sol";
import {EthE2EVerifier} from "@test/EthE2EVerifier.sol";
import {EthMainnetVerifier} from "@hiero-ledger/clpr/verifiers/evm/ethereum/EthMainnetVerifier.sol";
import {EthMainnetCodec} from "@hiero-ledger/clpr/verifiers/evm/ethereum/EthMainnetCodec.sol";
import {ClprTypes} from "@hiero-ledger/clpr/service/libraries/ClprTypes.sol";
import {ClprProtobuf} from "@hiero-ledger/clpr/service/libraries/codec/ClprProtobuf.sol";
import {ClprBeaconSpec} from "@hiero-ledger/clpr/verifiers/proof/beacon/ClprBeaconSpec.sol";
import {ClprBls12381} from "@hiero-ledger/clpr/verifiers/proof/beacon/ClprBls12381.sol";
import {RLP} from "@openzeppelin/contracts/utils/RLP.sol";
import {Memory} from "@openzeppelin/contracts/utils/Memory.sol";

/// @notice {EthE2EVerifier} at the consensus-specs minimal preset: 8 slots per epoch, 8 epochs per
///         period (64-slot periods) and 32-member sync committees. Every fixture builds 32-member
///         committees here, so signatures, non-signer proofs (depth 5) and committee roots are all
///         minimal-sized. Where it helps, the same payload also goes through a mainnet verifier, which
///         reads those slots as period 0.
/// @dev Accepted deliveries carry a forged execution header: `ExecutionBranchInvalid` is the last
///      beacon-side check, reached only after the rotations, the window choice, the participation
///      count, every non-signer proof and the BLS signature have all passed.
contract EthE2EVerifierTest is EthPayloadBuilder {
    uint64 internal constant MINIMAL_SLOTS_PER_EPOCH = 8;
    uint64 internal constant MINIMAL_EPOCHS_PER_PERIOD = 8;
    uint256 internal constant MINIMAL_COMMITTEE_DEPTH = 5;
    uint256 internal constant MINIMAL_COMMITTEE_SIZE = 32;
    uint64 internal constant MINIMAL_PERIOD_SLOTS = MINIMAL_SLOTS_PER_EPOCH * MINIMAL_EPOCHS_PER_PERIOD;
    uint64 internal constant MINIMAL_FINALITY_LAG = 2 * MINIMAL_SLOTS_PER_EPOCH;
    uint256 internal constant MINIMAL_SUPERMAJORITY = 22; // ceil(2/3 · 32)

    uint64 internal constant ANCHOR_PERIOD = 4;
    address internal constant PEER = 0x5e7c1Ce1acCE5E7C1Ce1ACCe5e7c1CE1ACce5e7C;

    EthE2EVerifier internal minimal;
    EthMainnetVerifier internal mainnet;

    function _committeeDepth() internal pure override returns (uint256) {
        return MINIMAL_COMMITTEE_DEPTH;
    }

    function setUp() public override {
        super.setUp();
        minimal = new EthE2EVerifier(MINIMAL_SLOTS_PER_EPOCH, MINIMAL_EPOCHS_PER_PERIOD, MINIMAL_COMMITTEE_DEPTH);
        mainnet = new EthMainnetVerifier();
    }

    // ── Constructor ──────────────────────────────────────────────────────────

    function test_constructor_storesPreset() public view {
        assertEq(minimal.SLOTS_PER_EPOCH(), MINIMAL_SLOTS_PER_EPOCH);
        assertEq(minimal.EPOCHS_PER_SYNC_COMMITTEE_PERIOD(), MINIMAL_EPOCHS_PER_PERIOD);
        assertEq(minimal.SYNC_COMMITTEE_DEPTH(), MINIMAL_COMMITTEE_DEPTH);
    }

    function test_constructor_mainnetPreset_isAccepted() public {
        EthE2EVerifier v = new EthE2EVerifier(32, 256, 9);
        assertEq(v.SYNC_COMMITTEE_DEPTH(), 9);
    }

    function test_constructor_slotsPerEpochBelowMinimal_reverts() public {
        vm.expectRevert(EthE2EVerifier.InvalidPreset.selector);
        new EthE2EVerifier(7, MINIMAL_EPOCHS_PER_PERIOD, MINIMAL_COMMITTEE_DEPTH);
    }

    function test_constructor_epochsPerPeriodBelowMinimal_reverts() public {
        vm.expectRevert(EthE2EVerifier.InvalidPreset.selector);
        new EthE2EVerifier(MINIMAL_SLOTS_PER_EPOCH, 7, MINIMAL_COMMITTEE_DEPTH);
    }

    function test_constructor_depthBelowMinimal_reverts() public {
        vm.expectRevert(EthE2EVerifier.InvalidPreset.selector);
        new EthE2EVerifier(MINIMAL_SLOTS_PER_EPOCH, MINIMAL_EPOCHS_PER_PERIOD, 4);
    }

    function test_constructor_depthAboveMainnet_reverts() public {
        vm.expectRevert(EthE2EVerifier.InvalidPreset.selector);
        new EthE2EVerifier(MINIMAL_SLOTS_PER_EPOCH, MINIMAL_EPOCHS_PER_PERIOD, 10);
    }

    // ── verifyConfig ─────────────────────────────────────────────────────────

    function test_verifyConfig_minimalPeriodAndCommittees() public {
        ClprTypes.LedgerConfiguration memory lc;
        bytes memory cfg =
            _configRlp(_minimalSlot(5, 17), 1, 2, ClprProtobuf.encodeControlMessage(lc), SERVICE_CODE_HASH);

        (,,,,, bytes memory anchor, bytes memory anchorId,) = minimal.verifyConfig(cfg, CHANNEL_ID, "");
        assertEq(anchorId, abi.encodePacked(uint64(5)), "minimal period");
        assertEq(anchor, _anchor(5, 1, 2, CHANNEL_ID, SERVICE_CODE_HASH), "window of 32-member committees");

        // The update's 32-member aggregate does not fit the mainnet preset's 512-member bitvector.
        vm.expectRevert(EthMainnetCodec.InvalidSyncAggregate.selector);
        mainnet.verifyConfig(cfg, CHANNEL_ID, "");
    }

    // ── Deliveries ───────────────────────────────────────────────────────────

    function test_delivery_fullParticipation_passesBeaconChecks() public {
        _expectDelivery(_delivery(ANCHOR_PERIOD, 1, MINIMAL_COMMITTEE_SIZE), _execBranchInvalid());
    }

    /// @dev 10 non-signers, each authenticated by a depth-5 proof in a 288-byte entry (`0xb90120`).
    function test_delivery_atSupermajority_withNonSigners_passesBeaconChecks() public {
        _expectDelivery(_delivery(ANCHOR_PERIOD, 1, MINIMAL_SUPERMAJORITY), _execBranchInvalid());
    }

    function test_delivery_belowSupermajority_isRejected() public {
        _expectDelivery(
            _delivery(ANCHOR_PERIOD, 1, MINIMAL_SUPERMAJORITY - 1),
            abi.encodeWithSelector(
                EthMainnetVerifier.InsufficientParticipation.selector, MINIMAL_SUPERMAJORITY - 1, MINIMAL_COMMITTEE_SIZE
            )
        );
    }

    /// @dev Window [sk 1, sk 2] at ANCHOR_PERIOD; attested one minimal period later, signed by `next`.
    function test_delivery_inNextMinimalPeriod_selectsNext() public {
        bytes memory payload = _payloadRlp(new bytes[](0), _delivery(ANCHOR_PERIOD + 1, 2, MINIMAL_SUPERMAJORITY));
        bytes memory anchor = _anchor(ANCHOR_PERIOD, 1, 2, CHANNEL_ID, SERVICE_CODE_HASH);

        vm.expectRevert(EthMainnetVerifier.ExecutionBranchInvalid.selector);
        minimal.verifyBundle(payload, anchor, _ctx());

        vm.expectRevert(
            abi.encodeWithSelector(EthMainnetVerifier.SignaturePeriodOutOfWindow.selector, 0, ANCHOR_PERIOD)
        );
        mainnet.verifyBundle(payload, anchor, _ctx());
    }

    /// @dev A mainnet-sized 64-byte bitvector does not describe a 32-member committee.
    function test_delivery_mainnetSizedBits_isRejected() public {
        bytes[] memory items = _rlpItems(_delivery(ANCHOR_PERIOD, 1, MINIMAL_COMMITTEE_SIZE));
        items[EthMainnetCodec.SF_IDX_SYNC_AGGREGATE] =
            _syncAggregateRlp(new bytes(64), new bytes(EthMainnetCodec.BLS_SIGNATURE_LENGTH));
        _expectDelivery(RLP.encode(items), abi.encodeWithSelector(EthMainnetCodec.InvalidSyncAggregate.selector));
    }

    /// @dev A non-signer entry framed for the mainnet depth (9 siblings) fails the minimal depth-5 framing.
    function test_delivery_mainnetDepthNonSignerEntry_isRejected() public {
        bytes[] memory items = _rlpItems(_delivery(ANCHOR_PERIOD, 1, MINIMAL_COMMITTEE_SIZE - 1));
        uint256[] memory last = new uint256[](1);
        last[0] = MINIMAL_COMMITTEE_SIZE - 1;
        bytes memory entry = _nonSignerEntries(1, last)[0];
        bytes[] memory padded = new bytes[](1);
        padded[0] = abi.encodePacked(entry, new bytes(4 * 32)); // 128 + 9·32 bytes
        items[EthMainnetCodec.SF_IDX_NON_SIGNER_PROOFS] = _nonSignerListOf(padded);
        _expectDelivery(
            RLP.encode(items),
            abi.encodeWithSelector(EthMainnetVerifier.NonSignerProofInvalid.selector, MINIMAL_COMMITTEE_SIZE - 1)
        );
    }

    // ── Rotations ────────────────────────────────────────────────────────────

    /// @dev Two rotations across minimal period boundaries at supermajority, then a delivery signed by
    ///      the committee the second rotation made `current`.
    function test_rotations_acrossMinimalPeriods_shiftTheWindow() public {
        bytes[] memory rotations = new bytes[](2);
        rotations[0] = _rotation(ANCHOR_PERIOD + 1, 2, 3);
        rotations[1] = _rotation(ANCHOR_PERIOD + 2, 3, 4);
        bytes memory payload = _payloadRlp(rotations, _delivery(ANCHOR_PERIOD + 2, 3, MINIMAL_SUPERMAJORITY));
        bytes memory anchor = _anchor(ANCHOR_PERIOD, 1, 2, CHANNEL_ID, SERVICE_CODE_HASH);

        vm.expectRevert(EthMainnetVerifier.ExecutionBranchInvalid.selector);
        minimal.verifyBundle(payload, anchor, _ctx());

        vm.expectRevert(
            abi.encodeWithSelector(EthMainnetVerifier.RotationPeriodMismatch.selector, 0, ANCHOR_PERIOD + 1)
        );
        mainnet.verifyBundle(payload, anchor, _ctx());
    }

    /// @dev The finalized header sits in the minimal period before the attested one.
    function test_rotation_finalizedInPreviousMinimalPeriod_isRejected() public {
        uint64 period = ANCHOR_PERIOD + 1;
        bytes[] memory rotations = new bytes[](1);
        rotations[0] = _rotationAt(2, 3, _minimalSlot(period, 0) - 1, _minimalSlot(period, 20));
        bytes memory payload = _payloadRlp(rotations, _delivery(period, 2, MINIMAL_COMMITTEE_SIZE));
        bytes memory anchor = _anchor(ANCHOR_PERIOD, 1, 2, CHANNEL_ID, SERVICE_CODE_HASH);

        vm.expectRevert(abi.encodeWithSelector(EthMainnetVerifier.RotationNotFinalized.selector, period - 1, period));
        minimal.verifyBundle(payload, anchor, _ctx());
    }

    // ── Helpers ──────────────────────────────────────────────────────────────

    function _minimalSlot(uint64 period, uint64 offset) internal pure returns (uint64) {
        return period * MINIMAL_PERIOD_SLOTS + offset;
    }

    function _ctx() internal pure returns (bytes memory) {
        return abi.encodePacked(CHANNEL_ID, abi.encodePacked(PEER));
    }

    function _execBranchInvalid() internal pure returns (bytes memory) {
        return abi.encodeWithSelector(EthMainnetVerifier.ExecutionBranchInvalid.selector);
    }

    /// @dev `delivery` alone against the window [sk 1, sk 2] at ANCHOR_PERIOD.
    function _expectDelivery(bytes memory delivery, bytes memory expected) internal {
        bytes memory payload = _payloadRlp(new bytes[](0), delivery);
        bytes memory anchor = _anchor(ANCHOR_PERIOD, 1, 2, CHANNEL_ID, SERVICE_CODE_HASH);
        vm.expectRevert(expected);
        minimal.verifyBundle(payload, anchor, _ctx());
    }

    /// @dev A delivery attested in `period`, signed by the first `signers` members of committee
    ///      `signerSk`, with a forged execution state root and placeholder MPT items.
    function _delivery(uint64 period, uint256 signerSk, uint256 signers) internal view returns (bytes memory) {
        uint64 attestedSlot = _minimalSlot(period, 40);
        FinalizedBlock memory fin = _finalizedBlock(attestedSlot - MINIMAL_FINALITY_LAG, keccak256("exec"));
        SignedFinality memory s = _signFinality(attestedSlot, fin.beacon, keccak256("no-rotation"), signerSk, signers);
        bytes memory fe =
            _finalizedExecutionRlp(fin.beacon, _executionHeaderRlp(keccak256("forged-exec")), fin.executionBranch);
        return _deliveryRlp(s, fe, hex"c0", hex"c0", "", "", "");
    }

    function _rotation(uint64 period, uint256 signerSk, uint256 nextSk) internal view returns (bytes memory) {
        uint64 finalizedSlot = _minimalSlot(period, 1);
        return _rotationAt(signerSk, nextSk, finalizedSlot, finalizedSlot + MINIMAL_FINALITY_LAG);
    }

    /// @dev A supermajority rotation signed by `signerSk` installing `nextSk`, with its finalized and
    ///      attested headers at the given slots.
    function _rotationAt(uint256 signerSk, uint256 nextSk, uint64 finalizedSlot, uint64 attestedSlot)
        internal
        view
        returns (bytes memory)
    {
        bytes memory nextAggregate = _committeeAggregate(nextSk);
        bytes32 nextLeaf = _committeeRootFromCompressed(
            _compressedKeys(MINIMAL_COMMITTEE_SIZE, nextSk), ClprBls12381.compressG1(nextAggregate)
        );
        ClprBeaconSpec.BeaconBlockHeader memory finalized = ClprBeaconSpec.BeaconBlockHeader({
            slot: finalizedSlot,
            proposerIndex: BUILDER_PROPOSER_INDEX,
            parentRoot: keccak256("rotation-finalized-parent"),
            stateRoot: keccak256("rotation-finalized-state"),
            bodyRoot: keccak256("rotation-finalized-body")
        });
        SignedFinality memory s = _signFinality(attestedSlot, finalized, nextLeaf, signerSk, MINIMAL_SUPERMAJORITY);

        bytes[] memory f = new bytes[](EthMainnetCodec.ROTATION_FIELDS);
        f[0] = s.attestedRlp;
        f[1] = s.syncAggregateRlp;
        f[2] = s.nonSignersRlp;
        f[3] = _headerRlp(finalized);
        f[4] = s.finalityBranchRlp;
        f[5] = _encodeCommitteeCommitment(
            _committeeMerkleRoot(_uncompressedKeys(MINIMAL_COMMITTEE_SIZE, nextSk)), nextAggregate
        );
        f[6] = s.nextCommitteeBranchRlp;
        return RLP.encode(f);
    }

    /// @dev The raw top-level RLP items of `list`, for tampering with one before re-encoding.
    function _rlpItems(bytes memory list) internal pure returns (bytes[] memory items) {
        Memory.Slice[] memory f = RLP.decodeList(list);
        items = new bytes[](f.length);
        for (uint256 i = 0; i < f.length; i++) {
            items[i] = Memory.toBytes(f[i]);
        }
    }
}
