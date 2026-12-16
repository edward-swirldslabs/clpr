// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {EthBundleProofFactory} from "@test/verifiers/evm/ethereum/EthBundleProofFactory.sol";
import {EthMainnetVerifier} from "@hiero-ledger/clpr/verifiers/evm/ethereum/EthMainnetVerifier.sol";
import {EthMainnetCodec} from "@hiero-ledger/clpr/verifiers/evm/ethereum/EthMainnetCodec.sol";
import {ClprTypes} from "@hiero-ledger/clpr/service/libraries/ClprTypes.sol";
import {ClprBeaconSpec} from "@hiero-ledger/clpr/verifiers/proof/beacon/ClprBeaconSpec.sol";
import {ClprBeaconBls} from "@hiero-ledger/clpr/verifiers/proof/beacon/ClprBeaconBls.sol";
import {ClprBls12381} from "@hiero-ledger/clpr/verifiers/proof/beacon/ClprBls12381.sol";
import {RLP} from "@openzeppelin/contracts/utils/RLP.sol";
import {Memory} from "@openzeppelin/contracts/utils/Memory.sol";

/// @notice Complete `EthBundlePayload`s through `verifyBundle`: deliveries proven from finalized
///         execution state, window rotations, and every check between the signature and the storage
///         proofs.
/// @dev Negative cases that fail before the account proof use placeholder MPT items (`0xc0`).
contract EthMainnetBundleTest is EthBundleProofFactory {
    address internal constant PEER = 0x5e7c1Ce1acCE5E7C1Ce1ACCe5e7c1CE1ACce5e7C;
    bytes32 internal constant EXEC_ROOT = keccak256("execution-state-root");

    EthMainnetVerifier internal verifier;

    function setUp() public override {
        super.setUp();
        verifier = new EthMainnetVerifier();
    }

    // ═════════════════════════════════════════════════════════════════════════
    //   Accepted payloads
    // ═════════════════════════════════════════════════════════════════════════

    function test_delivery_signedByCurrent_isAccepted() public {
        BuiltBundle memory b = _buildBundle(_spec(1, 0));
        (ClprTypes.QueueMetadata memory md, bytes[] memory payloads, bytes memory newAnchor, bytes memory newId,) =
            verifier.verifyBundle(b.proof, b.trustAnchor, b.channelContext);
        assertEq(payloads.length, 1, "one message");
        assertEq(md.sentRunningHash, b.sentRunningHash, "running hash proven from finalized state");
        assertEq(newAnchor.length, 0, "no rotation, no new anchor");
        assertEq(newId.length, 0, "no rotation, no new anchor id");
    }

    /// @dev The window absorbs one period: a delivery attested in `period + 1` is signed by `next` and
    ///      needs no rotation.
    function test_delivery_signedByNext_isAcceptedWithoutRotation() public {
        BuiltBundle memory b = _buildBundle(_spec(1, 0)); // signed by ANCHOR_SK in ATTESTED_PERIOD
        bytes memory window = _anchor(ATTESTED_PERIOD - 1, 7, ANCHOR_SK, CHANNEL_ID, SERVICE_CODE_HASH);
        (,, bytes memory newAnchor,,) = verifier.verifyBundle(b.proof, window, b.channelContext);
        assertEq(newAnchor.length, 0, "the window does not move without a rotation");
    }

    function test_delivery_atSupermajority_withNonSigners_isAccepted() public {
        BundleSpec memory s = _spec(1, 0);
        s.signers = SUPERMAJORITY;
        BuiltBundle memory b = _buildBundle(s);
        verifier.verifyBundle(b.proof, b.trustAnchor, b.channelContext);
    }

    function test_oneRotation_shiftsTheWindow() public {
        BuiltBundle memory b = _buildBundle(_spec(1, 1));
        (,, bytes memory newAnchor, bytes memory newId,) =
            verifier.verifyBundle(b.proof, b.trustAnchor, b.channelContext);
        // [ANCHOR_SK, ANCHOR_SK + 1] at ATTESTED_PERIOD - 1  →  [ANCHOR_SK + 1, ANCHOR_SK + 2] at ATTESTED_PERIOD
        assertEq(
            newAnchor,
            _anchor(ATTESTED_PERIOD, ANCHOR_SK + 1, ANCHOR_SK + 2, CHANNEL_ID, SERVICE_CODE_HASH),
            "current takes the old next, next takes the proven committee"
        );
        assertEq(newId, abi.encodePacked(ATTESTED_PERIOD), "anchor id is the window's new period");
    }

    function test_rotationsWithoutDelivery_shiftTheWindowAndReturnNoQueueState() public view {
        BuiltBundle memory b = _buildRotationOnlyBundle(_spec(0, 2));
        (
            ClprTypes.QueueMetadata memory md,
            bytes[] memory payloads,
            bytes memory newAnchor,
            bytes memory newId,
            ClprTypes.ClprEndpointManifest memory manifest
        ) = verifier.verifyBundle(b.proof, b.trustAnchor, b.channelContext);
        assertEq(
            newAnchor,
            _anchor(ATTESTED_PERIOD, ANCHOR_SK + 2, ANCHOR_SK + 3, CHANNEL_ID, SERVICE_CODE_HASH),
            "window shifted by both rotations"
        );
        assertEq(newId, abi.encodePacked(ATTESTED_PERIOD), "anchor id is the window's new period");
        assertEq(md.nextMessageId, 0, "zero nextMessageId marks an authority-only result");
        assertEq(
            abi.encode(md), abi.encode(ClprTypes.QueueMetadata(0, 0, 0, 0, ClprTypes.ChannelStatus.PENDING, 0, 0, 0))
        );
        assertEq(payloads.length, 0, "no messages");
        assertEq(manifest.version, 0, "no manifest");
    }

    function test_emptyDeliveryItem_isRejected() public {
        BuiltBundle memory b = _buildRotationOnlyBundle(_spec(0, 1));
        bytes[] memory top = new bytes[](2);
        top[0] = RLP.encode(new bytes[](0));
        top[1] = RLP.encode(new bytes[](0));
        vm.expectRevert(EthMainnetCodec.InvalidBundlePayload.selector);
        verifier.verifyBundle(RLP.encode(top), b.trustAnchor, b.channelContext);
    }

    function test_noRotationsAndNoDelivery_isRejected() public {
        BuiltBundle memory b = _buildRotationOnlyBundle(_spec(0, 0));
        vm.expectRevert(EthMainnetCodec.InvalidBundlePayload.selector);
        verifier.verifyBundle(b.proof, b.trustAnchor, b.channelContext);
    }

    function test_twoRotations_shiftTheWindowTwice() public {
        BuiltBundle memory b = _buildBundle(_spec(1, 2));
        (,, bytes memory newAnchor, bytes memory newId,) =
            verifier.verifyBundle(b.proof, b.trustAnchor, b.channelContext);
        assertEq(newAnchor, _anchor(ATTESTED_PERIOD, ANCHOR_SK + 2, ANCHOR_SK + 3, CHANNEL_ID, SERVICE_CODE_HASH));
        assertEq(newId, abi.encodePacked(ATTESTED_PERIOD));
    }

    /// @dev Five rotations in one bundle: the anchor sits at period 0, the delivery at period 5. Each
    ///      rotation is signed by the window's `next` and installs the committee after it.
    function test_fiveRotations_catchUpFromPeriodZero_thenDeliveryVerifies() public {
        BuiltBundle memory b = _buildBundle(_spec(1, 5));
        assertEq(b.trustAnchor, _anchor(0, ANCHOR_SK, ANCHOR_SK + 1, CHANNEL_ID, SERVICE_CODE_HASH), "anchor at 0");
        (ClprTypes.QueueMetadata memory md, bytes[] memory payloads, bytes memory newAnchor, bytes memory newId,) =
            verifier.verifyBundle(b.proof, b.trustAnchor, b.channelContext);
        assertEq(newAnchor, _anchor(ATTESTED_PERIOD, ANCHOR_SK + 5, ANCHOR_SK + 6, CHANNEL_ID, SERVICE_CODE_HASH));
        assertEq(newId, abi.encodePacked(ATTESTED_PERIOD));
        assertEq(payloads.length, 1, "delivery verified after the catch-up");
        assertEq(md.nextMessageId, b.nextMessageId, "proven nextMessageId");
    }

    /// @dev The delivery after a rotation is signed by a committee the rotations made trusted, so its
    ///      non-signer entries fold to that committee's root, not to a root stored in the anchor.
    function test_deliveryAfterRotation_nonSignersAgainstWindowCommittee() public {
        BundleSpec memory s = _spec(1, 1);
        s.signers = 400;
        BuiltBundle memory b = _buildBundle(s);
        verifier.verifyBundle(b.proof, b.trustAnchor, b.channelContext);
    }

    function test_deliveryWithManifest_isAccepted() public {
        BundleSpec memory s = _spec(1, 0);
        s.manifest = true;
        BuiltBundle memory b = _buildBundle(s);
        (,,,, ClprTypes.ClprEndpointManifest memory m) = verifier.verifyBundle(b.proof, b.trustAnchor, b.channelContext);
        assertEq(m.version, 1, "manifest proven from finalized storage");
    }

    // ═════════════════════════════════════════════════════════════════════════
    //   Delivery: finality and execution state
    // ═════════════════════════════════════════════════════════════════════════

    /// @dev The regression this design exists for: an execution header and branch that are valid
    ///      against the ATTESTED header's body, while the finalized header's body is different.
    function test_delivery_executionFromAttestedBody_isRejected() public {
        FinalizedBlock memory honestFin = _finalizedBlock(ATTESTED_SLOT - FINALITY_LAG, keccak256("finalized-exec"));
        FinalizedBlock memory headExec = _finalizedBlock(ATTESTED_SLOT, EXEC_ROOT);
        // The attested header's body commits to `headExec`'s execution header; its state names `honestFin`.
        SignedFinality memory s = _signFinality(
            ATTESTED_SLOT, honestFin.beacon, keccak256("no-rotation"), 1, SYNC_COMMITTEE_SIZE, headExec.beacon.bodyRoot
        );
        bytes memory fe = _finalizedExecutionRlp(honestFin.beacon, headExec.executionHeader, headExec.executionBranch);
        _expectDeliveryRevert(s, fe, abi.encodeWithSelector(EthMainnetVerifier.ExecutionBranchInvalid.selector));
    }

    function test_delivery_forgedExecutionStateRoot_isRejected() public {
        FinalizedBlock memory fin = _finalizedBlock(ATTESTED_SLOT - FINALITY_LAG, EXEC_ROOT);
        SignedFinality memory s = _signFinality(ATTESTED_SLOT, fin.beacon, keccak256("x"), 1, SYNC_COMMITTEE_SIZE);
        // F's real branch, a header with a different state root: a relay claiming other execution state.
        bytes memory fe =
            _finalizedExecutionRlp(fin.beacon, _executionHeaderRlp(keccak256("forged-state")), fin.executionBranch);
        _expectDeliveryRevert(s, fe, abi.encodeWithSelector(EthMainnetVerifier.ExecutionBranchInvalid.selector));
    }

    function test_delivery_shortExecutionBranch_isRejected() public {
        FinalizedBlock memory fin = _finalizedBlock(ATTESTED_SLOT - FINALITY_LAG, EXEC_ROOT);
        SignedFinality memory s = _signFinality(ATTESTED_SLOT, fin.beacon, keccak256("x"), 1, SYNC_COMMITTEE_SIZE);
        bytes32[] memory shortBranch = new bytes32[](ClprBeaconSpec.EXECUTION_BLOCK_HASH_DEPTH - 1);
        for (uint256 i = 0; i < shortBranch.length; i++) {
            shortBranch[i] = fin.executionBranch[i];
        }
        bytes memory fe = _finalizedExecutionRlp(fin.beacon, fin.executionHeader, shortBranch);
        _expectDeliveryRevert(s, fe, abi.encodeWithSelector(EthMainnetCodec.InvalidBranch.selector));
    }

    /// @dev The bid's own `block_hash` (gindex 11433: `ExecutionPayloadBid` field 2) names a payload
    ///      that may never be revealed, so it is not final with the beacon block. A header proven
    ///      there must be rejected, whether sent with its own 13-sibling branch or at gindex 2856.
    function test_delivery_executionFromBidBlockHash_isRejected() public {
        uint256 bidBlockHashGindex = 11433;
        bytes memory parentHeader = _executionHeaderRlp(keccak256("bid-parent-state"));
        bytes memory bidHeader = _executionHeaderRlp(EXEC_ROOT);
        uint256[] memory gindices = new uint256[](2);
        (gindices[0], gindices[1]) = (ClprBeaconSpec.EXECUTION_BLOCK_HASH_GINDEX, bidBlockHashGindex);
        bytes32[] memory leaves = new bytes32[](2);
        (leaves[0], leaves[1]) = (keccak256(parentHeader), keccak256(bidHeader));
        (bytes32 bodyRoot, bytes32[][] memory branches) = _sparseTree(gindices, leaves, "body");

        FinalizedBlock memory fin = _finalizedBlock(ATTESTED_SLOT - FINALITY_LAG, EXEC_ROOT);
        fin.beacon.bodyRoot = bodyRoot;
        SignedFinality memory s = _signFinality(ATTESTED_SLOT, fin.beacon, keccak256("x"), 1, SYNC_COMMITTEE_SIZE);

        _expectDeliveryRevert(
            s,
            _finalizedExecutionRlp(fin.beacon, bidHeader, branches[1]),
            abi.encodeWithSelector(EthMainnetCodec.InvalidBranch.selector)
        );
        _expectDeliveryRevert(
            s,
            _finalizedExecutionRlp(fin.beacon, bidHeader, branches[0]),
            abi.encodeWithSelector(EthMainnetVerifier.ExecutionBranchInvalid.selector)
        );
    }

    function test_delivery_wrongFinalityBranch_isRejected() public {
        FinalizedBlock memory fin = _finalizedBlock(ATTESTED_SLOT - FINALITY_LAG, EXEC_ROOT);
        SignedFinality memory s = _signFinality(ATTESTED_SLOT, fin.beacon, keccak256("x"), 1, SYNC_COMMITTEE_SIZE);
        s.finalityBranchRlp = _encodeBranch(new bytes32[](ClprBeaconSpec.FINALIZED_ROOT_DEPTH));
        _expectDeliveryRevert(
            s, _finalizedExecutionRlp(fin), abi.encodeWithSelector(EthMainnetVerifier.FinalityBranchInvalid.selector)
        );
    }

    /// @dev A finalized header that the signed state does not name: the leaf at gindex 735 differs.
    function test_delivery_otherFinalizedHeader_isRejected() public {
        FinalizedBlock memory named = _finalizedBlock(ATTESTED_SLOT - FINALITY_LAG, keccak256("named"));
        FinalizedBlock memory other = _finalizedBlock(ATTESTED_SLOT - FINALITY_LAG, EXEC_ROOT);
        SignedFinality memory s = _signFinality(ATTESTED_SLOT, named.beacon, keccak256("x"), 1, SYNC_COMMITTEE_SIZE);
        _expectDeliveryRevert(
            s, _finalizedExecutionRlp(other), abi.encodeWithSelector(EthMainnetVerifier.FinalityBranchInvalid.selector)
        );
    }

    function test_delivery_shortFinalityBranch_isRejected() public {
        FinalizedBlock memory fin = _finalizedBlock(ATTESTED_SLOT - FINALITY_LAG, EXEC_ROOT);
        SignedFinality memory s = _signFinality(ATTESTED_SLOT, fin.beacon, keccak256("x"), 1, SYNC_COMMITTEE_SIZE);
        s.finalityBranchRlp = _encodeBranch(new bytes32[](ClprBeaconSpec.FINALIZED_ROOT_DEPTH - 1));
        _expectDeliveryRevert(
            s, _finalizedExecutionRlp(fin), abi.encodeWithSelector(EthMainnetCodec.InvalidBranch.selector)
        );
    }

    function test_delivery_finalizedAfterAttested_isRejected() public {
        FinalizedBlock memory fin = _finalizedBlock(ATTESTED_SLOT + 1, EXEC_ROOT);
        SignedFinality memory s = _signFinality(ATTESTED_SLOT, fin.beacon, keccak256("x"), 1, SYNC_COMMITTEE_SIZE);
        _expectDeliveryRevert(
            s,
            _finalizedExecutionRlp(fin),
            abi.encodeWithSelector(
                EthMainnetVerifier.FinalizedSlotAfterAttested.selector, ATTESTED_SLOT + 1, ATTESTED_SLOT
            )
        );
    }

    /// @dev A window two periods behind the delivery and no rotation: neither member signs for it.
    function test_delivery_signedOutsideWindow_isRejected() public {
        BuiltBundle memory b = _buildBundle(_spec(1, 0));
        bytes memory staleWindow = _anchor(ATTESTED_PERIOD - 2, 7, 8, CHANNEL_ID, SERVICE_CODE_HASH);
        vm.expectRevert(
            abi.encodeWithSelector(
                EthMainnetVerifier.SignaturePeriodOutOfWindow.selector, ATTESTED_PERIOD, ATTESTED_PERIOD - 2
            )
        );
        verifier.verifyBundle(b.proof, staleWindow, b.channelContext);
    }

    /// @dev The other side of the window check: the window starts one period after the delivery.
    function test_delivery_signedBeforeWindow_isRejected() public {
        BuiltBundle memory b = _buildBundle(_spec(1, 0));
        bytes memory aheadWindow = _anchor(ATTESTED_PERIOD + 1, ANCHOR_SK, ANCHOR_SK + 1, CHANNEL_ID, SERVICE_CODE_HASH);
        vm.expectRevert(
            abi.encodeWithSelector(
                EthMainnetVerifier.SignaturePeriodOutOfWindow.selector, ATTESTED_PERIOD, ATTESTED_PERIOD + 1
            )
        );
        verifier.verifyBundle(b.proof, aheadWindow, b.channelContext);
    }

    // ═════════════════════════════════════════════════════════════════════════
    //   Signature slot (window [sk 1, sk 2] at ATTESTED_PERIOD)
    // ═════════════════════════════════════════════════════════════════════════
    // Accepted cases carry a forged execution header: `ExecutionBranchInvalid` is reached only after
    // the committee selection and the BLS signature have passed.

    /// @dev A header attested at the last slot of a period is signed in the next one, by `next`.
    function test_delivery_attestedAtPeriodEnd_signedInNextPeriod_selectsNext() public {
        uint64 attestedSlot = (ATTESTED_PERIOD + 1) * SLOTS_PER_SYNC_COMMITTEE_PERIOD - 1;
        FinalizedBlock memory fin = _finalizedBlock(attestedSlot - FINALITY_LAG, EXEC_ROOT);
        SignedFinality memory s = _signFinality(attestedSlot, fin.beacon, keccak256("x"), 2, SYNC_COMMITTEE_SIZE);
        assertEq(s.signatureSlotRlp, RLP.encode(uint256(attestedSlot + 1)), "signed in the next period");
        _expectDeliveryRevert(
            s, _forgedExecutionRlp(fin), abi.encodeWithSelector(EthMainnetVerifier.ExecutionBranchInvalid.selector)
        );
    }

    /// @dev Signed by `current`, but the wire claims a slot in the next period: `next` is selected and
    ///      the pairing fails.
    function test_delivery_signatureSlotInWrongPeriod_failsPairing() public {
        FinalizedBlock memory fin = _finalizedBlock(ATTESTED_SLOT - FINALITY_LAG, EXEC_ROOT);
        SignedFinality memory s = _signFinality(ATTESTED_SLOT, fin.beacon, keccak256("x"), 1, SYNC_COMMITTEE_SIZE);
        s.signatureSlotRlp = RLP.encode(uint256((ATTESTED_PERIOD + 1) * SLOTS_PER_SYNC_COMMITTEE_PERIOD));
        _expectDeliveryRevert(
            s, _finalizedExecutionRlp(fin), abi.encodeWithSelector(ClprBeaconBls.BlsSignatureInvalid.selector)
        );
    }

    /// @dev The previous period's committee signs a header attested after the boundary and claims a
    ///      signature slot in its own period. The slot must follow the attested one, so it cannot.
    function test_delivery_signatureSlotBeforeAttested_isRejected() public {
        uint64 attestedSlot = (ATTESTED_PERIOD + 1) * SLOTS_PER_SYNC_COMMITTEE_PERIOD;
        uint64 claimedSlot = attestedSlot - 1;
        FinalizedBlock memory fin = _finalizedBlock(attestedSlot - FINALITY_LAG, EXEC_ROOT);
        SignedFinality memory s = _signFinality(attestedSlot, fin.beacon, keccak256("x"), 1, SYNC_COMMITTEE_SIZE);
        s.signatureSlotRlp = RLP.encode(uint256(claimedSlot));
        _expectDeliveryRevert(
            s,
            _finalizedExecutionRlp(fin),
            abi.encodeWithSelector(EthMainnetVerifier.InvalidSignatureSlot.selector, claimedSlot, attestedSlot)
        );
    }

    function test_delivery_signatureSlotEqualToAttested_isRejected() public {
        FinalizedBlock memory fin = _finalizedBlock(ATTESTED_SLOT - FINALITY_LAG, EXEC_ROOT);
        SignedFinality memory s = _signFinality(ATTESTED_SLOT, fin.beacon, keccak256("x"), 1, SYNC_COMMITTEE_SIZE);
        s.signatureSlotRlp = RLP.encode(uint256(ATTESTED_SLOT));
        _expectDeliveryRevert(
            s,
            _finalizedExecutionRlp(fin),
            abi.encodeWithSelector(EthMainnetVerifier.InvalidSignatureSlot.selector, ATTESTED_SLOT, ATTESTED_SLOT)
        );
    }

    function test_delivery_signatureSlotTwoPeriodsAhead_isRejected() public {
        uint64 claimedSlot = (ATTESTED_PERIOD + 2) * SLOTS_PER_SYNC_COMMITTEE_PERIOD;
        FinalizedBlock memory fin = _finalizedBlock(ATTESTED_SLOT - FINALITY_LAG, EXEC_ROOT);
        SignedFinality memory s = _signFinality(ATTESTED_SLOT, fin.beacon, keccak256("x"), 1, SYNC_COMMITTEE_SIZE);
        s.signatureSlotRlp = RLP.encode(uint256(claimedSlot));
        _expectDeliveryRevert(
            s,
            _finalizedExecutionRlp(fin),
            abi.encodeWithSelector(EthMainnetVerifier.InvalidSignatureSlot.selector, claimedSlot, ATTESTED_SLOT)
        );
    }

    function _forgedExecutionRlp(FinalizedBlock memory fin) internal pure returns (bytes memory) {
        return _finalizedExecutionRlp(fin.beacon, _executionHeaderRlp(keccak256("forged")), fin.executionBranch);
    }

    function test_delivery_signedByUntrustedCommittee_isRejected() public {
        BuiltBundle memory b = _buildBundle(_spec(1, 0));
        bytes memory otherWindow = _anchor(ATTESTED_PERIOD, 9, 10, CHANNEL_ID, SERVICE_CODE_HASH);
        vm.expectRevert(ClprBeaconBls.BlsSignatureInvalid.selector);
        verifier.verifyBundle(b.proof, otherWindow, b.channelContext);
    }

    function test_delivery_manifestPairMismatch_isRejected() public {
        FinalizedBlock memory fin = _finalizedBlock(ATTESTED_SLOT - FINALITY_LAG, EXEC_ROOT);
        SignedFinality memory s = _signFinality(ATTESTED_SLOT, fin.beacon, keccak256("x"), 1, SYNC_COMMITTEE_SIZE);
        bytes memory delivery = _deliveryRlp(
            s,
            _finalizedExecutionRlp(fin),
            hex"c0",
            hex"c0",
            "",
            "",
            hex"0a01" // a preimage without its storage proof
        );
        bytes memory payload = _payloadRlp(new bytes[](0), delivery);
        bytes memory anchor = _anchor(ATTESTED_PERIOD, 1, 2, CHANNEL_ID, SERVICE_CODE_HASH);
        vm.expectRevert(EthMainnetCodec.ManifestPairMismatch.selector);
        verifier.verifyBundle(payload, anchor, _ctx());
    }

    // ═════════════════════════════════════════════════════════════════════════
    //   Rotations (window [sk 1, sk 2] at ROT_ANCHOR_PERIOD; rotations attested one period later)
    // ═════════════════════════════════════════════════════════════════════════

    uint64 internal constant ROT_ANCHOR_PERIOD = ATTESTED_PERIOD - 1;

    /// @dev G1: a rotation whose finalized header is still in the previous period is not final enough
    ///      to install the next committee.
    function test_rotation_finalizedInPreviousPeriod_isRejected() public {
        uint64 period = ROT_ANCHOR_PERIOD + 1;
        bytes memory nextAggregate = _committeeAggregate(3);
        bytes32 leaf = _committeeRootFromCompressed(
            _compressedKeys(SYNC_COMMITTEE_SIZE, 3), ClprBls12381.compressG1(nextAggregate)
        );
        ClprBeaconSpec.BeaconBlockHeader memory finalized = ClprBeaconSpec.BeaconBlockHeader({
            slot: period * SLOTS_PER_SYNC_COMMITTEE_PERIOD - 1, // last slot of the previous period
            proposerIndex: 1,
            parentRoot: bytes32(0),
            stateRoot: bytes32(0),
            bodyRoot: bytes32(0)
        });
        SignedFinality memory s = _signFinality(_slotIn(period) + 50, finalized, leaf, 2, SYNC_COMMITTEE_SIZE);
        bytes[] memory f = new bytes[](EthMainnetCodec.ROTATION_FIELDS);
        f[0] = s.attestedRlp;
        f[1] = s.syncAggregateRlp;
        f[2] = s.nonSignersRlp;
        f[3] = _headerRlp(finalized);
        f[4] = s.finalityBranchRlp;
        f[5] =
            _encodeCommitteeCommitment(_committeeMerkleRoot(_uncompressedKeys(SYNC_COMMITTEE_SIZE, 3)), nextAggregate);
        f[6] = s.nextCommitteeBranchRlp;
        _expectRotationRevert(
            RLP.encode(f), abi.encodeWithSelector(EthMainnetVerifier.RotationNotFinalized.selector, period - 1, period)
        );
    }

    /// @dev A rotation attested in the window's own period (signed by `current`) can only re-prove the
    ///      stored `next`: rejected.
    function test_rotation_inAnchorPeriod_isRejected() public {
        bytes memory rotation = _rotationRlp(ROT_ANCHOR_PERIOD, 1, 2, SYNC_COMMITTEE_SIZE);
        _expectRotationRevert(
            rotation,
            abi.encodeWithSelector(
                EthMainnetVerifier.RotationPeriodMismatch.selector, ROT_ANCHOR_PERIOD, ROT_ANCHOR_PERIOD + 1
            )
        );
    }

    /// @dev Rotations must be contiguous: one attested two periods after the window's start is rejected.
    /// @dev Rotations are decoded one at a time: a failing first rotation reverts on its own check,
    ///      before the malformed second item is ever decoded.
    function test_rotation_failingFirst_stopsBeforeDecodingTheRest() public {
        bytes[] memory rotations = new bytes[](2);
        rotations[0] = _rotationRlp(ROT_ANCHOR_PERIOD, 1, 2, SYNC_COMMITTEE_SIZE); // attested a period early
        rotations[1] = RLP.encode(new bytes[](0)); // not a 7-field rotation: InvalidBundlePayload if decoded
        FinalizedBlock memory fin = _finalizedBlock(ATTESTED_SLOT - FINALITY_LAG, EXEC_ROOT);
        SignedFinality memory s = _signFinality(ATTESTED_SLOT, fin.beacon, keccak256("x"), 2, SYNC_COMMITTEE_SIZE);
        bytes memory delivery = _deliveryRlp(s, _finalizedExecutionRlp(fin), hex"c0", hex"c0", "", "", "");
        bytes memory payload = _payloadRlp(rotations, delivery);
        bytes memory anchor = _anchor(ROT_ANCHOR_PERIOD, 1, 2, CHANNEL_ID, SERVICE_CODE_HASH);
        vm.expectRevert(
            abi.encodeWithSelector(
                EthMainnetVerifier.RotationPeriodMismatch.selector, ROT_ANCHOR_PERIOD, ROT_ANCHOR_PERIOD + 1
            )
        );
        verifier.verifyBundle(payload, anchor, _ctx());
    }

    function test_rotation_skippingAPeriod_isRejected() public {
        bytes memory rotation = _rotationRlp(ROT_ANCHOR_PERIOD + 2, 2, 3, SYNC_COMMITTEE_SIZE);
        _expectRotationRevert(
            rotation,
            abi.encodeWithSelector(
                EthMainnetVerifier.RotationPeriodMismatch.selector, ROT_ANCHOR_PERIOD + 2, ROT_ANCHOR_PERIOD + 1
            )
        );
    }

    /// @dev A rotation is verified against `next`, so one signed by the following period's committee
    ///      (here the committee it installs) fails the pairing.
    function test_rotation_signedInFollowingPeriod_isRejected() public {
        bytes memory rotation = _rotationRlp(ROT_ANCHOR_PERIOD + 1, 3, 3, SYNC_COMMITTEE_SIZE);
        _expectRotationRevert(rotation, abi.encodeWithSelector(ClprBeaconBls.BlsSignatureInvalid.selector));
    }

    /// @dev The next committee on the wire is not the one the signed state commits to.
    function test_rotation_substitutedCommittee_isRejected() public {
        bytes[] memory items = _rotationItems(_rotationRlp(ROT_ANCHOR_PERIOD + 1, 2, 3, SYNC_COMMITTEE_SIZE));
        items[EthMainnetCodec.ROT_IDX_NEXT_COMMITTEE] = _encodeCommitteeCommitment(
            _committeeMerkleRoot(_uncompressedKeys(SYNC_COMMITTEE_SIZE, 4)), _committeeAggregate(4)
        );
        _expectRotationRevert(
            RLP.encode(items), abi.encodeWithSelector(EthMainnetVerifier.NextCommitteeBranchInvalid.selector)
        );
    }

    /// @dev An off-curve aggregate sharing the real one's compressed encoding folds to the committed
    ///      root; installing it would make every later signature check against `next` fail.
    function test_rotation_offCurveAggregateWithSameEncoding_isRejected() public {
        bytes[] memory items = _rotationItems(_rotationRlp(ROT_ANCHOR_PERIOD + 1, 2, 3, SYNC_COMMITTEE_SIZE));
        bytes memory forged = _committeeAggregate(3);
        forged[127] ^= 0x01; // same x and sign half, y no longer on the curve
        assertEq(ClprBls12381.compressG1(forged), ClprBls12381.compressG1(_committeeAggregate(3)), "same encoding");
        items[EthMainnetCodec.ROT_IDX_NEXT_COMMITTEE] =
            _encodeCommitteeCommitment(_committeeMerkleRoot(_uncompressedKeys(SYNC_COMMITTEE_SIZE, 3)), forged);
        _expectRotationRevert(RLP.encode(items), abi.encodeWithSelector(ClprBeaconBls.BlsPointNotOnCurveG1.selector));
    }

    /// @dev Signed by the window's `current` instead of `next`.
    function test_rotation_signedByCurrent_isRejected() public {
        bytes memory rotation = _rotationRlp(ROT_ANCHOR_PERIOD + 1, 1, 3, SYNC_COMMITTEE_SIZE);
        _expectRotationRevert(rotation, abi.encodeWithSelector(ClprBeaconBls.BlsSignatureInvalid.selector));
    }

    // ═════════════════════════════════════════════════════════════════════════
    //   Helpers
    // ═════════════════════════════════════════════════════════════════════════

    function _spec(uint256 n, uint256 rotations) internal pure returns (BundleSpec memory) {
        return BundleSpec({
            messageCount: n,
            signers: SYNC_COMMITTEE_SIZE,
            accountDepth: 2,
            storageDepth: 1,
            denseBranches: false,
            rotations: rotations,
            manifest: false,
            ackedByPeer: 0,
            channelId: CHANNEL_ID,
            peerService: PEER,
            codeHash: SERVICE_CODE_HASH,
            connectorId: bytes32(uint256(0xC0)),
            targetApp: address(0xA99)
        });
    }

    function _ctx() internal pure returns (bytes memory) {
        return abi.encodePacked(CHANNEL_ID, abi.encodePacked(PEER));
    }

    /// @dev A K=0 payload with `s` and `finalizedExecution`, placeholder MPT items, against the window
    ///      `[sk 1, sk 2]` at the delivery's period.
    function _expectDeliveryRevert(SignedFinality memory s, bytes memory finalizedExecution, bytes memory expected)
        internal
    {
        bytes memory payload =
            _payloadRlp(new bytes[](0), _deliveryRlp(s, finalizedExecution, hex"c0", hex"c0", "", "", ""));
        bytes memory anchor = _anchor(ATTESTED_PERIOD, 1, 2, CHANNEL_ID, SERVICE_CODE_HASH);
        vm.expectRevert(expected);
        verifier.verifyBundle(payload, anchor, _ctx());
    }

    /// @dev `rotation` against the window `[sk 1, sk 2]` at `ROT_ANCHOR_PERIOD`, followed by a placeholder
    ///      delivery that is never reached.
    function _expectRotationRevert(bytes memory rotation, bytes memory expected) internal {
        bytes[] memory rotations = new bytes[](1);
        rotations[0] = rotation;
        FinalizedBlock memory fin = _finalizedBlock(ATTESTED_SLOT - FINALITY_LAG, EXEC_ROOT);
        SignedFinality memory s = _signFinality(ATTESTED_SLOT, fin.beacon, keccak256("x"), 2, SYNC_COMMITTEE_SIZE);
        bytes memory delivery = _deliveryRlp(s, _finalizedExecutionRlp(fin), hex"c0", hex"c0", "", "", "");
        bytes memory payload = _payloadRlp(rotations, delivery);
        bytes memory anchor = _anchor(ROT_ANCHOR_PERIOD, 1, 2, CHANNEL_ID, SERVICE_CODE_HASH);
        vm.expectRevert(expected);
        verifier.verifyBundle(payload, anchor, _ctx());
    }

    /// @dev The raw RLP items of an encoded rotation, for tampering.
    function _rotationItems(bytes memory rotation) internal pure returns (bytes[] memory items) {
        Memory.Slice[] memory f = RLP.decodeList(rotation);
        items = new bytes[](f.length);
        for (uint256 i = 0; i < f.length; i++) {
            items[i] = Memory.toBytes(f[i]);
        }
    }
}
