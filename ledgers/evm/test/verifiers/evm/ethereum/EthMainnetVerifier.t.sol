// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {EthMainnetVerifier} from "@hiero-ledger/clpr/verifiers/evm/ethereum/EthMainnetVerifier.sol";
import {EthCommitteeFixtures} from "@test/verifiers/evm/ethereum/EthCommitteeFixtures.sol";
import {EthMainnetVerifierTestHarness} from "@test/verifiers/evm/ethereum/EthVerifierHarnesses.sol";
import {ClprBeaconSsz} from "@hiero-ledger/clpr/verifiers/proof/beacon/ClprBeaconSsz.sol";
import {ClprBeaconBls} from "@hiero-ledger/clpr/verifiers/proof/beacon/ClprBeaconBls.sol";
import {ClprCommitteeMerkle} from "@hiero-ledger/clpr/verifiers/proof/beacon/ClprCommitteeMerkle.sol";
import {ClprBls12381} from "@hiero-ledger/clpr/verifiers/proof/beacon/ClprBls12381.sol";
import {ClprTypes} from "@hiero-ledger/clpr/service/libraries/ClprTypes.sol";
import {ClprProtobufHelpers as PB} from "@hiero-ledger/clpr/service/libraries/codec/ClprProtobufHelpers.sol";
import {RLP} from "@openzeppelin/contracts/utils/RLP.sol";
import {Memory} from "@openzeppelin/contracts/utils/Memory.sol";
import {ClprProtobuf} from "@hiero-ledger/clpr/service/libraries/codec/ClprProtobuf.sol";
import {ClprBeaconSpec} from "@hiero-ledger/clpr/verifiers/proof/beacon/ClprBeaconSpec.sol";
import {EthMainnetCodec} from "@hiero-ledger/clpr/verifiers/evm/ethereum/EthMainnetCodec.sol";

/// @dev Unit tests for the sync-committee EthMainnetVerifier: the SSZ primitives, the trust-anchor
///      round-trip, the decoders, verifyConfig, the payload-shape guards and the BLS. Complete
///      bundles (rotations and deliveries) are covered in EthMainnetBundle.t.sol.
contract EthMainnetVerifierTest is EthCommitteeFixtures {
    bytes32 internal constant BEACON_BLOCK_ROOT = bytes32(uint256(0x1234));
    uint64 internal constant ANCHOR_PERIOD = 4;

    EthMainnetVerifierTestHarness internal exposed;

    function setUp() public override {
        super.setUp();
        exposed = new EthMainnetVerifierTestHarness();
    }

    // ── Constant lockstep (committee size ↔ tree depth) ──────────────────────

    function test_preset_isMainnet() public view {
        assertEq(exposed.slotsPerEpoch(), 32, "SLOTS_PER_EPOCH");
        assertEq(exposed.epochsPerSyncCommitteePeriod(), 256, "EPOCHS_PER_SYNC_COMMITTEE_PERIOD");
        assertEq(exposed.syncCommitteeDepth(), 9, "sync committee depth (512 members)");
    }

    /// @dev Every committee-shaped length derives from the depth; pinned for mainnet and minimal.
    function test_committeeShape_derivesFromDepth() public pure {
        assertEq(ClprCommitteeMerkle.committeeSize(9), 512, "mainnet size");
        assertEq(ClprCommitteeMerkle.bitsLength(9), 64, "mainnet bitvector bytes");
        assertEq(ClprCommitteeMerkle.entryLength(9), 416, "mainnet non-signer entry");
        assertEq(ClprCommitteeMerkle.committeeSize(5), 32, "minimal size");
        assertEq(ClprCommitteeMerkle.bitsLength(5), 4, "minimal bitvector bytes");
        assertEq(ClprCommitteeMerkle.entryLength(5), 288, "minimal non-signer entry");
    }

    function test_committeeMerkle_constantsConsistent() public pure {
        assertEq(ClprCommitteeMerkle.COMMITTEE_SIZE, ClprBeaconSpec.SYNC_COMMITTEE_SIZE, "size mirrors SSZ constant");
        assertEq(uint256(1) << ClprCommitteeMerkle.DEPTH, ClprCommitteeMerkle.COMMITTEE_SIZE, "DEPTH = log2(size)");
    }

    // ── SSZ: beacon header root ───────────────────────────────────────────────

    function test_beaconBlockHeaderRoot_deterministic_nonZero() public pure {
        bytes32 r1 = ClprBeaconSsz.beaconBlockHeaderRoot(
            1000, 42, bytes32(uint256(1)), bytes32(uint256(2)), bytes32(uint256(3))
        );
        bytes32 r2 = ClprBeaconSsz.beaconBlockHeaderRoot(
            1000, 42, bytes32(uint256(1)), bytes32(uint256(2)), bytes32(uint256(3))
        );
        assertEq(r1, r2);
        assertTrue(r1 != bytes32(0));
    }

    // ── SSZ: Merkle branch ────────────────────────────────────────────────────

    function test_verifyProof_twoLeafTree() public pure {
        bytes32 left = keccak256("left");
        bytes32 right = keccak256("right");
        bytes32 root = sha256(abi.encodePacked(left, right));

        bytes32[] memory proof = new bytes32[](1);
        proof[0] = right;
        assertTrue(ClprBeaconSsz.verifyProof(left, proof, root, 2)); // left child, gindex 2
        proof[0] = left;
        assertTrue(ClprBeaconSsz.verifyProof(right, proof, root, 3)); // right child, gindex 3
        // wrong root → false
        proof[0] = right;
        assertFalse(ClprBeaconSsz.verifyProof(left, proof, bytes32(uint256(1)), 2));
    }

    // ── SSZ: sync-committee domain ────────────────────────────────────────────

    function test_computeSyncCommitteeDomain_prefixAndDeterminism() public pure {
        bytes32 d1 = ClprBeaconSsz.computeSyncCommitteeDomain(FORK_VERSION, GVR);
        bytes32 d2 = ClprBeaconSsz.computeSyncCommitteeDomain(FORK_VERSION, GVR);
        assertEq(d1, d2);
        assertEq(d1 >> 224, bytes32(uint256(0x07000000)), "top 4 bytes are DOMAIN_SYNC_COMMITTEE");
        assertTrue(ClprBeaconSsz.computeSyncCommitteeDomain(0x90000076, GVR) != d1, "fork version changes it");
    }

    // ── Trust anchor ──────────────────────────────────────────────────────────

    function test_trustAnchor_encodeDecode_roundtrip() public view {
        EthMainnetCodec.TrustAnchor memory a;
        a.gvr = GVR;
        a.forkVersion = FORK_VERSION;
        a.channelId = CHANNEL_ID;
        a.codeHash = SERVICE_CODE_HASH;
        a.period = ANCHOR_PERIOD;
        a.current = EthMainnetCodec.Committee({aggregatePubkey: _committeeAggregate(3), root: keccak256("current")});
        a.next = EthMainnetCodec.Committee({aggregatePubkey: _committeeAggregate(4), root: keccak256("next")});
        bytes memory encoded = exposed.encodeTrustAnchor(a);
        assertEq(encoded.length, EthMainnetCodec.TRUST_ANCHOR_LENGTH, "window anchor is 428 bytes");
        assertEq(encoded, _anchorBytes(a), "matches the documented layout");

        EthMainnetCodec.TrustAnchor memory got = exposed.decodeTrustAnchor(encoded);
        assertEq(got.gvr, a.gvr);
        assertEq(got.forkVersion, a.forkVersion);
        assertEq(got.channelId, a.channelId);
        assertEq(got.codeHash, a.codeHash);
        assertEq(got.period, a.period);
        assertEq(got.current.aggregatePubkey, a.current.aggregatePubkey, "current aggregate");
        assertEq(got.current.root, a.current.root, "current root");
        assertEq(got.next.aggregatePubkey, a.next.aggregatePubkey, "next aggregate");
        assertEq(got.next.root, a.next.root, "next root");
    }

    function test_decodeTrustAnchor_revertsOnWrongLength() public {
        vm.expectRevert(EthMainnetCodec.InvalidTrustAnchor.selector);
        exposed.decodeTrustAnchor(new bytes(EthMainnetCodec.TRUST_ANCHOR_LENGTH - EthMainnetCodec.COMMITTEE_STRIDE));
    }

    // ── verifyBundle shape guards ─────────────────────────────────────────────

    function test_verifyBundle_revertsOnEmptyPayload() public {
        bytes memory anchor = _anchor(ANCHOR_PERIOD, 1, 2, CHANNEL_ID, SERVICE_CODE_HASH);
        vm.expectRevert(EthMainnetCodec.InvalidBundlePayload.selector);
        exposed.verifyBundle("", anchor, "");
    }

    function test_verifyBundle_revertsOnWrongTopLevelShape() public {
        bytes[] memory items = new bytes[](3);
        for (uint256 i = 0; i < 3; i++) {
            items[i] = RLP.encode(new bytes[](0));
        }
        bytes memory payload = RLP.encode(items);
        bytes memory anchor = _anchor(ANCHOR_PERIOD, 1, 2, CHANNEL_ID, SERVICE_CODE_HASH);
        vm.expectRevert(EthMainnetCodec.InvalidBundlePayload.selector);
        exposed.verifyBundle(payload, anchor, "");
    }

    function test_verifyBundle_revertsOnWrongDeliveryShape() public {
        bytes[] memory top = new bytes[](2);
        top[0] = RLP.encode(new bytes[](0));
        bytes[] memory nine = new bytes[](EthMainnetCodec.DELIVERY_FIELDS - 1);
        for (uint256 i = 0; i < nine.length; i++) {
            nine[i] = RLP.encode(new bytes(0));
        }
        top[1] = RLP.encode(nine);
        bytes memory payload = RLP.encode(top);
        bytes memory anchor = _anchor(ANCHOR_PERIOD, 1, 2, CHANNEL_ID, SERVICE_CODE_HASH);
        vm.expectRevert(EthMainnetCodec.InvalidBundlePayload.selector);
        exposed.verifyBundle(payload, anchor, "");
    }

    function test_verifyBundle_revertsOnTooManyRotations() public {
        uint256 count = exposed.MAX_ROTATIONS() + 1;
        bytes[] memory rotations = new bytes[](count);
        for (uint256 i = 0; i < count; i++) {
            rotations[i] = RLP.encode(new bytes[](0));
        }
        bytes[] memory top = new bytes[](2);
        top[0] = RLP.encode(rotations);
        top[1] = RLP.encode(new bytes[](0));
        bytes memory payload = RLP.encode(top);
        bytes memory anchor = _anchor(ANCHOR_PERIOD, 1, 2, CHANNEL_ID, SERVICE_CODE_HASH);
        vm.expectRevert(
            abi.encodeWithSelector(EthMainnetCodec.TooManyRotations.selector, count, exposed.MAX_ROTATIONS())
        );
        exposed.verifyBundle(payload, anchor, "");
    }

    // ── Execution header ──────────────────────────────────────────────────────

    /// @dev Execution forks append header fields; `stateRoot` stays item 3 and the count is not pinned.
    function test_executionHeaderStateRoot_acceptsExtraTrailingFields() public view {
        bytes32 stateRoot = keccak256("exec-state");
        assertEq(exposed.executionHeaderStateRoot(_execHeader(stateRoot, 21)), stateRoot);
        assertEq(exposed.executionHeaderStateRoot(_execHeader(stateRoot, 24)), stateRoot);
    }

    function test_executionHeaderStateRoot_revertsWithoutStateRoot() public {
        vm.expectRevert(EthMainnetCodec.InvalidExecutionHeader.selector);
        exposed.executionHeaderStateRoot(_execHeader(keccak256("exec-state"), 3));
    }

    function test_executionHeaderStateRoot_revertsOnShortStateRoot() public {
        bytes[] memory items = new bytes[](21);
        for (uint256 i = 0; i < items.length; i++) {
            items[i] = RLP.encode(keccak256(abi.encodePacked("field", i)));
        }
        items[3] = RLP.encode(abi.encodePacked(bytes31(keccak256("short"))));
        bytes memory header = RLP.encode(items);
        vm.expectRevert(EthMainnetCodec.InvalidExecutionHeader.selector);
        exposed.executionHeaderStateRoot(header);
    }

    function test_executionHeaderStateRoot_revertsOnNonList() public {
        vm.expectRevert(EthMainnetCodec.InvalidExecutionHeader.selector);
        exposed.executionHeaderStateRoot(RLP.encode(keccak256("not a list")));
    }

    function test_executionHeaderStateRoot_revertsOnTrailingBytes() public {
        bytes memory header = abi.encodePacked(_execHeader(keccak256("exec-state"), 21), hex"00");
        vm.expectRevert(EthMainnetCodec.InvalidExecutionHeader.selector);
        exposed.executionHeaderStateRoot(header);
    }

    /// @dev `fieldCount` 32-byte fields with `stateRoot` at item 3 when present.
    function _execHeader(bytes32 stateRoot, uint256 fieldCount) private pure returns (bytes memory) {
        bytes[] memory items = new bytes[](fieldCount);
        for (uint256 i = 0; i < fieldCount; i++) {
            items[i] = RLP.encode(i == 3 ? stateRoot : keccak256(abi.encodePacked("field", i)));
        }
        return RLP.encode(items);
    }

    // ── Bundle content decode ─────────────────────────────────────────────────

    function test_decodeBundleContent_collectsField2() public view {
        bytes memory data = abi.encodePacked(PB.encodeBytesField(2, hex"deadbeef"), PB.encodeBytesField(2, hex"cafe"));
        bytes[] memory msgs = exposed.decodeBundleContent(data);
        assertEq(msgs.length, 2);
        assertEq(keccak256(msgs[0]), keccak256(hex"deadbeef"));
        assertEq(keccak256(msgs[1]), keccak256(hex"cafe"));
    }

    // ── BLS ──────────────────────────────────────────────────────────────

    function test_verifyBls_succeeds_atSupermajority() public view {
        bytes32 signingRoot = _signingRoot();
        // aggregate − 170 Merkle-authenticated non-participants = 342 participants, matching 342·H.
        exposed.verifyBlsExt(
            _committeeRoot(1),
            _committeeAggregate(),
            _nonSignerList(SYNC_COMMITTEE_SIZE - SUPERMAJORITY),
            _aggSig(signingRoot, SUPERMAJORITY),
            _bits(SUPERMAJORITY),
            BEACON_BLOCK_ROOT,
            FORK_VERSION,
            GVR
        );
    }

    /// @dev Guards the fixture generalisation the rotation tests rest on: two committees at different
    ///      secret keys must differ in BOTH the stored aggregate and the committee Merkle root.
    function test_fixtures_distinctSecretKeys_produceDistinctCommittees() public view {
        bytes[] memory keys1 = _uncompressedKeys(SYNC_COMMITTEE_SIZE, 1);
        bytes[] memory keys2 = _uncompressedKeys(SYNC_COMMITTEE_SIZE, 2);
        bytes memory agg1 = _committeeAggregate(1);
        bytes memory agg2 = _committeeAggregate(2);

        assertTrue(keccak256(keys1[0]) != keccak256(keys2[0]), "member keys must differ");
        assertTrue(keccak256(agg1) != keccak256(agg2), "aggregates must differ");
        assertTrue(_committeeMerkleRoot(keys1) != _committeeMerkleRoot(keys2), "committee roots must differ");
        assertTrue(
            ClprBeaconSsz.syncCommitteeRoot(_committeeMerkleRoot(keys1), agg1)
                != ClprBeaconSsz.syncCommitteeRoot(_committeeMerkleRoot(keys2), agg2),
            "SSZ committee roots must differ"
        );
    }

    function test_verifyBls_signatureFromOtherCommittee_reverts() public {
        bytes32 root1 = _committeeRoot(1);
        bytes memory agg1 = _committeeAggregate(1);
        bytes memory wrongSig = _aggSig(_signingRoot(), SYNC_COMMITTEE_SIZE, 2); // signed by committee 2
        bytes memory bits = _bits(SYNC_COMMITTEE_SIZE);
        bytes memory noNonSigners = _nonSignerList(0);
        vm.expectRevert();
        exposed.verifyBlsExt(root1, agg1, noNonSigners, wrongSig, bits, BEACON_BLOCK_ROOT, FORK_VERSION, GVR);
    }

    function test_verifyBls_revertsBelowSupermajority() public {
        bytes32 root1 = _committeeRoot(1);
        bytes memory agg1 = _committeeAggregate();
        bytes memory sig = _aggSig(_signingRoot(), SUPERMAJORITY - 1);
        bytes memory bits = _bits(SUPERMAJORITY - 1);
        // Supermajority is decided from the bits before any proof material is touched.
        bytes memory noNonSigners = _nonSignerList(0);
        vm.expectRevert(
            abi.encodeWithSelector(
                EthMainnetVerifier.InsufficientParticipation.selector, SUPERMAJORITY - 1, SYNC_COMMITTEE_SIZE
            )
        );
        exposed.verifyBlsExt(root1, agg1, noNonSigners, sig, bits, BEACON_BLOCK_ROOT, FORK_VERSION, GVR);
    }

    /// @dev THE attack the Merkle authentication exists to stop: a relay passing an arbitrary point
    ///      as a "non-signer" (steering the complement aggregate to a key it controls). The forged
    ///      entry folds correctly for its own key but cannot reproduce the committee root.
    function test_verifyBls_revertsOnForgedNonSignerKey() public {
        bytes32 root1 = _committeeRoot(1);
        bytes memory agg1 = _committeeAggregate();
        bytes memory sig = _aggSig(_signingRoot(), SUPERMAJORITY);
        bytes memory bits = _bits(SUPERMAJORITY);
        bytes[] memory entries = _nonSignerEntries(1, _lastIndices(SYNC_COMMITTEE_SIZE - SUPERMAJORITY));
        entries[0] = _withKey(entries[0], _memberKey(7)); // a real member's key, at the wrong index
        bytes memory forged = _nonSignerListOf(entries);
        vm.expectRevert(
            abi.encodeWithSelector(EthMainnetVerifier.NonSignerProofInvalid.selector, uint256(SUPERMAJORITY))
        );
        exposed.verifyBlsExt(root1, agg1, forged, sig, bits, BEACON_BLOCK_ROOT, FORK_VERSION, GVR);
    }

    /// @dev An off-curve non-signer sharing a real member's compressed encoding passes the Merkle fold;
    ///      the G1MSM's input validation is what rejects it.
    function test_verifyBls_revertsOnOffCurveNonSignerWithSameEncoding() public {
        bytes[] memory entries = _nonSignerEntries(1, _lastIndices(SYNC_COMMITTEE_SIZE - SUPERMAJORITY));
        bytes memory realKey = _memberKeys(1, SUPERMAJORITY, 1)[0];
        bytes memory forgedKey = bytes.concat(realKey);
        forgedKey[127] ^= 0x01; // same x and sign half, y no longer on the curve
        assertEq(ClprBls12381.compressG1(forgedKey), ClprBls12381.compressG1(realKey), "same encoding");
        entries[0] = _withKey(entries[0], forgedKey);
        bytes memory forged = _nonSignerListOf(entries);
        bytes32 root1 = _committeeRoot(1);
        bytes memory agg1 = _committeeAggregate();
        bytes memory sig = _aggSig(_signingRoot(), SUPERMAJORITY);
        bytes memory bits = _bits(SUPERMAJORITY);
        vm.expectRevert(ClprBls12381.BlsPrecompileCallFailed.selector);
        exposed.verifyBlsExt(root1, agg1, forged, sig, bits, BEACON_BLOCK_ROOT, FORK_VERSION, GVR);
    }

    function test_verifyBls_revertsOnNonSignerCountMismatch() public {
        bytes32 root1 = _committeeRoot(1);
        bytes memory agg1 = _committeeAggregate();
        bytes memory sig = _aggSig(_signingRoot(), SUPERMAJORITY);
        bytes memory bits = _bits(SUPERMAJORITY); // 170 clear bits…
        bytes memory none = _nonSignerList(0); // …but zero entries supplied
        vm.expectRevert(
            abi.encodeWithSelector(
                EthMainnetVerifier.NonSignerProofCountMismatch.selector, SYNC_COMMITTEE_SIZE - SUPERMAJORITY, uint256(0)
            )
        );
        exposed.verifyBlsExt(root1, agg1, none, sig, bits, BEACON_BLOCK_ROOT, FORK_VERSION, GVR);
    }

    // ── Non-signer index binding ──────────────────────────────────────────────
    //  Each committee member holds a distinct key, so every index has its own leaf and path: a wrong
    //  index, a swapped entry or a wrong bit order fails the fold.

    function test_committeeRoot_matchesIndependentSszRoot() public view {
        bytes[] memory keys = _uncompressedKeys(SYNC_COMMITTEE_SIZE);
        assertEq(_committeeMerkleRoot(keys), _pubkeysLevels(keys)[ClprCommitteeMerkle.DEPTH][0]);
    }

    function test_verifyAndExtractKey_bindsKeyToItsIndex() public view {
        bytes32 root = _committeeRoot(1);
        uint256[] memory indices = new uint256[](4);
        (indices[0], indices[1], indices[2], indices[3]) = (0, 9, 255, 511);
        bytes[] memory entries = _nonSignerEntries(1, indices);
        for (uint256 k = 0; k < indices.length; k++) {
            uint256 i = indices[k];
            (bool ok, bytes memory key) =
                ClprCommitteeMerkle.verifyAndExtractKey(Memory.asSlice(entries[k]), i, root, ClprCommitteeMerkle.DEPTH);
            assertTrue(ok, "entry verifies at its own index");
            assertEq(key, _memberKeys(1, i, 1)[0], "extracted key");
            (ok,) = ClprCommitteeMerkle.verifyAndExtractKey(
                Memory.asSlice(entries[k]), i ^ 1, root, ClprCommitteeMerkle.DEPTH
            );
            assertFalse(ok, "same entry at the sibling index");
            (ok,) = ClprCommitteeMerkle.verifyAndExtractKey(
                Memory.asSlice(entries[k]), i ^ 256, root, ClprCommitteeMerkle.DEPTH
            );
            assertFalse(ok, "same entry with the top index bit flipped");
        }
    }

    function test_verifyBls_scatteredNonSigners_isAccepted() public view {
        uint256[] memory ns = _bindingNonSigners();
        exposed.verifyBlsExt(
            _committeeRoot(1),
            _committeeAggregate(),
            _nonSignerListOf(_nonSignerEntries(1, ns)),
            _aggSigExcept(ns),
            _bitsExcept(ns),
            BEACON_BLOCK_ROOT,
            FORK_VERSION,
            GVR
        );
    }

    /// @dev Entries for indices 9 and 42 swapped: each is a valid proof, at the wrong position.
    function test_verifyBls_swappedNonSignerEntries_reverts() public {
        uint256[] memory ns = _bindingNonSigners();
        uint256[] memory order = _bindingNonSigners();
        (order[1], order[2]) = (order[2], order[1]);
        bytes memory proofs = _nonSignerListOf(_nonSignerEntries(1, order));
        bytes32 root = _committeeRoot(1);
        bytes memory agg = _committeeAggregate();
        bytes memory sig = _aggSigExcept(ns);
        bytes memory bits = _bitsExcept(ns);
        vm.expectRevert(abi.encodeWithSelector(EthMainnetVerifier.NonSignerProofInvalid.selector, uint256(9)));
        exposed.verifyBlsExt(root, agg, proofs, sig, bits, BEACON_BLOCK_ROOT, FORK_VERSION, GVR);
    }

    /// @dev Index 42's entry replaced by member 43's key with member 43's valid proof.
    function test_verifyBls_neighbourKeyAtIndex_reverts() public {
        uint256[] memory ns = _bindingNonSigners();
        uint256[] memory order = _bindingNonSigners();
        order[2] = 43;
        bytes memory proofs = _nonSignerListOf(_nonSignerEntries(1, order));
        bytes32 root = _committeeRoot(1);
        bytes memory agg = _committeeAggregate();
        bytes memory sig = _aggSigExcept(ns);
        bytes memory bits = _bitsExcept(ns);
        vm.expectRevert(abi.encodeWithSelector(EthMainnetVerifier.NonSignerProofInvalid.selector, uint256(42)));
        exposed.verifyBlsExt(root, agg, proofs, sig, bits, BEACON_BLOCK_ROOT, FORK_VERSION, GVR);
    }

    /// @dev The bitvector written MSB-first while the entries follow the real indices: the verifier reads
    ///      the first clear bit as index 7, where member 0's proof does not fold.
    function test_verifyBls_msbFirstBitvector_reverts() public {
        uint256[] memory ns = _bindingNonSigners();
        uint256[] memory msb = new uint256[](ns.length);
        for (uint256 k = 0; k < ns.length; k++) {
            msb[k] = (ns[k] & ~uint256(7)) | (7 - (ns[k] & 7));
        }
        bytes memory proofs = _nonSignerListOf(_nonSignerEntries(1, ns));
        bytes32 root = _committeeRoot(1);
        bytes memory agg = _committeeAggregate();
        bytes memory sig = _aggSigExcept(msb);
        bytes memory bits = _bitsExcept(msb);
        vm.expectRevert(abi.encodeWithSelector(EthMainnetVerifier.NonSignerProofInvalid.selector, uint256(7)));
        exposed.verifyBlsExt(root, agg, proofs, sig, bits, BEACON_BLOCK_ROOT, FORK_VERSION, GVR);
    }

    // ── verifyConfig ──────────────────────────────────────────────────────────

    function test_verifyConfig_emptyInput_reverts() public {
        vm.expectRevert(EthMainnetVerifier.InvalidPayloadShape.selector);
        exposed.verifyConfig("", bytes32(0), "");
    }

    function test_verifyConfig_returnsWindowAnchorAndPeriodId() public view {
        bytes memory configRlp = _configPayload(_slotIn(5), abi.encodePacked(FORK_VERSION));
        (,,,,, bytes memory anchor, bytes memory anchorId,) = exposed.verifyConfig(configRlp, CHANNEL_ID, "");
        assertEq(anchorId, abi.encodePacked(uint64(5)), "anchor id is the config slot's period");
        assertEq(anchor, _anchor(5, 1, 2, CHANNEL_ID, SERVICE_CODE_HASH), "window trusts both config committees");
    }

    /// @notice At full participation both committees travel as `[pubkeysRoot, aggregate]` plus a
    ///         branch, with two headers and one aggregate, far below Hiero's 6 KB standard transaction
    ///         limit. Each non-signer adds a 128-byte key and a 9-sibling path, so the submitter must
    ///         pick a high-participation update header.
    function test_verifyConfig_payloadIsCompact() public view {
        assertLt(_configPayload(_slotIn(5), abi.encodePacked(FORK_VERSION)).length, 1800, "config payload size");
    }

    function test_verifyConfig_revertsWhenCurrentCommitteeNotInState() public {
        bytes[] memory cfg = _defaultConfigItems();
        cfg[EthMainnetCodec.CONFIG_IDX_COMMITTEE_BRANCH] = _unrelatedCommitteeBranch();
        vm.expectRevert(EthMainnetVerifier.CurrentCommitteeBranchInvalid.selector);
        exposed.verifyConfig(RLP.encode(cfg), CHANNEL_ID, "");
    }

    function test_verifyConfig_revertsWhenNextCommitteeNotInState() public {
        bytes[] memory cfg = _defaultConfigItems();
        cfg[EthMainnetCodec.CONFIG_IDX_NEXT_COMMITTEE_BRANCH] = _unrelatedCommitteeBranch();
        vm.expectRevert(EthMainnetVerifier.NextCommitteeBranchInvalid.selector);
        exposed.verifyConfig(RLP.encode(cfg), CHANNEL_ID, "");
    }

    /// @notice A committee the state does hold is still rejected when claimed for a committee it is not:
    ///         the gindex, not just membership in the state, binds `current` and `next`.
    function test_verifyConfig_revertsWhenCommitteesAreSwapped() public {
        bytes[] memory cfg = _defaultConfigItems();
        (cfg[EthMainnetCodec.CONFIG_IDX_COMMITTEE], cfg[EthMainnetCodec.CONFIG_IDX_NEXT_COMMITTEE]) =
        (cfg[EthMainnetCodec.CONFIG_IDX_NEXT_COMMITTEE], cfg[EthMainnetCodec.CONFIG_IDX_COMMITTEE]);
        (cfg[EthMainnetCodec.CONFIG_IDX_COMMITTEE_BRANCH], cfg[EthMainnetCodec.CONFIG_IDX_NEXT_COMMITTEE_BRANCH]) =
        (cfg[EthMainnetCodec.CONFIG_IDX_NEXT_COMMITTEE_BRANCH], cfg[EthMainnetCodec.CONFIG_IDX_COMMITTEE_BRANCH]);
        vm.expectRevert(EthMainnetVerifier.CurrentCommitteeBranchInvalid.selector);
        exposed.verifyConfig(RLP.encode(cfg), CHANNEL_ID, "");
    }

    /// @notice `current` is bound to `anchorHeader.stateRoot`: the same branch under another state fails.
    function test_verifyConfig_revertsWhenAnchorHeaderStateRootDiffers() public {
        bytes[] memory cfg = _defaultConfigItems();
        ClprBeaconSpec.BeaconBlockHeader memory anchorHeader = _headerAt(cfg, EthMainnetCodec.CONFIG_IDX_ANCHOR_HEADER);
        anchorHeader.stateRoot = keccak256("some-other-state");
        cfg[EthMainnetCodec.CONFIG_IDX_ANCHOR_HEADER] = _headerRlp(anchorHeader);
        vm.expectRevert(EthMainnetVerifier.CurrentCommitteeBranchInvalid.selector);
        exposed.verifyConfig(RLP.encode(cfg), CHANNEL_ID, "");
    }

    /// @notice `next` is opened under `updateHeader`, not `anchorHeader`: signing the anchor header
    ///         instead does not make the anchor's state vouch for `next`.
    function test_verifyConfig_revertsWhenNextOpenedUnderAnchorHeader() public {
        bytes[] memory cfg = _defaultConfigItems();
        cfg[EthMainnetCodec.CONFIG_IDX_UPDATE_HEADER] = cfg[EthMainnetCodec.CONFIG_IDX_ANCHOR_HEADER];
        vm.expectRevert(EthMainnetVerifier.NextCommitteeBranchInvalid.selector);
        exposed.verifyConfig(RLP.encode(cfg), CHANNEL_ID, "");
    }

    /// @notice The aggregate must be `current`'s. An update header from the next period is signed by
    ///         that period's committee (`next`), so it fails even though its state opens a `next`.
    function test_verifyConfig_revertsWhenUpdateSignedByNextCommittee() public {
        EthCommitteeFixtures.ConfigSpec memory spec = _defaultConfigSpec();
        spec.updateSlot = _slotIn(6);
        spec.signerSk = 2;
        spec.nextSk = 3;
        bytes memory configRlp = RLP.encode(_configItems(spec));
        vm.expectRevert(ClprBeaconBls.BlsSignatureInvalid.selector);
        exposed.verifyConfig(configRlp, CHANNEL_ID, "");
    }

    /// @notice The signature covers the whole update header, not only the `stateRoot` the branch opens.
    function test_verifyConfig_revertsWhenUpdateHeaderTampered() public {
        bytes[] memory cfg = _defaultConfigItems();
        ClprBeaconSpec.BeaconBlockHeader memory updateHeader = _headerAt(cfg, EthMainnetCodec.CONFIG_IDX_UPDATE_HEADER);
        updateHeader.bodyRoot = keccak256("some-other-body");
        cfg[EthMainnetCodec.CONFIG_IDX_UPDATE_HEADER] = _headerRlp(updateHeader);
        vm.expectRevert(ClprBeaconBls.BlsSignatureInvalid.selector);
        exposed.verifyConfig(RLP.encode(cfg), CHANNEL_ID, "");
    }

    /// @notice `gvr` feeds the signing domain, so a config claiming another network's GVR fails.
    function test_verifyConfig_revertsWhenGvrDiffersFromSigningDomain() public {
        bytes[] memory cfg = _defaultConfigItems();
        cfg[EthMainnetCodec.CONFIG_IDX_GVR] = RLP.encode(keccak256("other-network"));
        vm.expectRevert(ClprBeaconBls.BlsSignatureInvalid.selector);
        exposed.verifyConfig(RLP.encode(cfg), CHANNEL_ID, "");
    }

    function test_verifyConfig_revertsBelowSupermajority() public {
        EthCommitteeFixtures.ConfigSpec memory spec = _defaultConfigSpec();
        spec.signers = SUPERMAJORITY - 1;
        bytes memory configRlp = RLP.encode(_configItems(spec));
        vm.expectRevert(
            abi.encodeWithSelector(
                EthMainnetVerifier.InsufficientParticipation.selector, SUPERMAJORITY - 1, SYNC_COMMITTEE_SIZE
            )
        );
        exposed.verifyConfig(configRlp, CHANNEL_ID, "");
    }

    function test_verifyConfig_acceptsSupermajorityWithNonSignerProofs() public view {
        EthCommitteeFixtures.ConfigSpec memory spec = _defaultConfigSpec();
        spec.signers = SUPERMAJORITY;
        (,,,,, bytes memory anchor,,) = exposed.verifyConfig(RLP.encode(_configItems(spec)), CHANNEL_ID, "");
        assertEq(anchor, _anchor(5, 1, 2, CHANNEL_ID, SERVICE_CODE_HASH), "window from a 2/3 update");
    }

    /// @notice `current` can sign an update header from the period before the anchor's (in its own
    ///         period's first slot), and that state's `next_sync_committee` is `current` itself. Only the
    ///         distinct-window check rejects it; there is no period check on `updateHeader`.
    function test_verifyConfig_revertsWhenUpdateHeaderFromPreviousPeriod() public {
        EthCommitteeFixtures.ConfigSpec memory spec = _defaultConfigSpec();
        spec.updateSlot = 5 * SLOTS_PER_SYNC_COMMITTEE_PERIOD - 1;
        spec.nextSk = spec.currentSk;
        bytes memory configRlp = RLP.encode(_configItems(spec));
        vm.expectRevert(EthMainnetVerifier.ConfigWindowNotDistinct.selector);
        exposed.verifyConfig(configRlp, CHANNEL_ID, "");
    }

    /// @notice The endpoint-limit throttles embedded in the config proof's ledger configuration
    ///         round-trip through verifyConfig.
    function test_verifyConfig_carriesEndpointLimits() public view {
        ClprTypes.LedgerConfiguration memory lc;
        lc.throttles.maxLocalEndpoints = 7;
        lc.throttles.maxPeerEndpoints = 13;
        bytes memory configRlp = _configPayload(_slotIn(5), abi.encodePacked(FORK_VERSION), lc);
        (,,,, ClprTypes.Throttles memory throttles,,,) = exposed.verifyConfig(configRlp, CHANNEL_ID, "");
        assertEq(throttles.maxLocalEndpoints, 7, "maxLocalEndpoints must survive the config proof");
        assertEq(throttles.maxPeerEndpoints, 13, "maxPeerEndpoints must survive the config proof");
    }

    function test_verifyConfig_revertsOnWrongFieldCount() public {
        bytes[] memory items = new bytes[](EthMainnetCodec.CONFIG_FIELDS + 1);
        for (uint256 i = 0; i < items.length; i++) {
            items[i] = RLP.encode(uint256(0));
        }
        vm.expectRevert(EthMainnetCodec.InvalidConfigPayload.selector);
        exposed.verifyConfig(RLP.encode(items), CHANNEL_ID, "");
    }

    function test_verifyConfig_revertsOnBadForkVersionLength() public {
        bytes memory configRlp = _configPayload(_slotIn(5), abi.encodePacked(bytes3(0x040000)));
        vm.expectRevert(EthMainnetCodec.InvalidConfigPayload.selector);
        exposed.verifyConfig(configRlp, CHANNEL_ID, "");
    }

    function test_verifyConfig_revertsOnMalformedManifestProof() public {
        bytes memory configRlp = _configPayload(_slotIn(5), abi.encodePacked(FORK_VERSION));
        bytes[] memory badManifestProof = new bytes[](3); // must be CONFIG_MANIFEST_PROOF_FIELDS
        for (uint256 i = 0; i < 3; i++) {
            badManifestProof[i] = RLP.encode(uint256(0));
        }
        vm.expectRevert(EthMainnetCodec.InvalidBundlePayload.selector);
        exposed.verifyConfig(configRlp, CHANNEL_ID, RLP.encode(badManifestProof));
    }

    // ── Helpers ───────────────────────────────────────────────────────────────

    function _signingRoot() internal pure returns (bytes32) {
        return ClprBeaconSsz.computeSigningRoot(
            BEACON_BLOCK_ROOT, ClprBeaconSsz.computeSyncCommitteeDomain(FORK_VERSION, GVR)
        );
    }

    function _committeeRoot(uint256 sk) internal view returns (bytes32) {
        return _committeeMerkleRoot(_uncompressedKeys(SYNC_COMMITTEE_SIZE, sk));
    }

    /// @dev `nonSignerProofs` for the last `count` members of committee 1, each with its own path.
    function _nonSignerList(uint256 count) internal view returns (bytes memory) {
        return _nonSignerListOf(_nonSignerEntries(1, _lastIndices(count)));
    }

    /// @dev `entry` with its 128-byte key replaced and its Merkle path kept.
    function _withKey(bytes memory entry, bytes memory key) internal pure returns (bytes memory out) {
        out = bytes.concat(entry);
        for (uint256 i = 0; i < ClprCommitteeMerkle.KEY_LENGTH; i++) {
            out[i] = key[i];
        }
    }

    /// @dev Every bit set except `nonSigners`.
    function _bitsExcept(uint256[] memory nonSigners) internal pure returns (bytes memory bits) {
        bits = _bits(SYNC_COMMITTEE_SIZE);
        for (uint256 k = 0; k < nonSigners.length; k++) {
            uint256 i = nonSigners[k];
            // casting to 'uint8' is safe because `2 ** (i & 7)` <= 128 and the byte is a uint8 already.
            // forge-lint: disable-next-line(unsafe-typecast)
            bits[i >> 3] = bytes1(uint8(bits[i >> 3]) & ~uint8(2 ** (i & 7)));
        }
    }

    /// @dev Signature by every member of committee 1 except `nonSigners`.
    function _aggSigExcept(uint256[] memory nonSigners) internal view returns (bytes memory) {
        uint256 secret = _committeeSecret(1);
        for (uint256 k = 0; k < nonSigners.length; k++) {
            secret -= _secret(1, nonSigners[k]);
        }
        return _aggSigOf(_signingRoot(), secret);
    }

    /// @dev Index 9 is a clear bit inside an otherwise full byte, which pins LSB-first bit order.
    function _bindingNonSigners() internal pure returns (uint256[] memory out) {
        out = new uint256[](6);
        (out[0], out[1], out[2], out[3], out[4], out[5]) = (0, 9, 42, 255, 300, 511);
    }

    function _anchorBytes(EthMainnetCodec.TrustAnchor memory a) internal pure returns (bytes memory) {
        return abi.encodePacked(
            a.gvr,
            a.forkVersion,
            a.channelId,
            a.codeHash,
            a.period,
            a.current.aggregatePubkey,
            a.current.root,
            a.next.aggregatePubkey,
            a.next.root
        );
    }

    function _configPayload(uint64 slot, bytes memory forkVersion) internal view returns (bytes memory) {
        ClprTypes.LedgerConfiguration memory lc;
        return _configPayload(slot, forkVersion, lc, 1, 2);
    }

    function _configPayload(uint64 slot, bytes memory forkVersion, uint256 currentSk, uint256 nextSk)
        internal
        view
        returns (bytes memory)
    {
        ClprTypes.LedgerConfiguration memory lc;
        return _configPayload(slot, forkVersion, lc, currentSk, nextSk);
    }

    function _configPayload(uint64 slot, bytes memory forkVersion, ClprTypes.LedgerConfiguration memory lc)
        internal
        view
        returns (bytes memory)
    {
        return _configPayload(slot, forkVersion, lc, 1, 2);
    }

    function _configPayload(
        uint64 slot,
        bytes memory forkVersion,
        ClprTypes.LedgerConfiguration memory lc,
        uint256 currentSk,
        uint256 nextSk
    ) internal view returns (bytes memory) {
        return RLP.encode(
            _configItems(slot, currentSk, nextSk, forkVersion, ClprProtobuf.encodeControlMessage(lc), SERVICE_CODE_HASH)
        );
    }

    /// @dev The default config's items, for tests that replace one before encoding.
    function _defaultConfigItems() internal view returns (bytes[] memory) {
        return _configItems(_defaultConfigSpec());
    }

    /// @dev The default config: anchor in period 5 with committee 1, `next` committee 2, update header
    ///      one slot later signed by all of committee 1.
    function _defaultConfigSpec() internal pure returns (EthCommitteeFixtures.ConfigSpec memory) {
        ClprTypes.LedgerConfiguration memory lc;
        return EthCommitteeFixtures.ConfigSpec({
            anchorSlot: _slotIn(5),
            updateSlot: _slotIn(5) + 1,
            currentSk: 1,
            nextSk: 2,
            signerSk: 1,
            signers: _committeeSize(),
            forkVersion: abi.encodePacked(FORK_VERSION),
            ledgerConfiguration: ClprProtobuf.encodeControlMessage(lc),
            codeHash: SERVICE_CODE_HASH
        });
    }

    function _headerAt(bytes[] memory cfg, uint256 index)
        internal
        pure
        returns (ClprBeaconSpec.BeaconBlockHeader memory)
    {
        return EthMainnetCodec.decodeBeaconHeader(Memory.asSlice(cfg[index]));
    }

    /// @dev A well-formed branch of `next_sync_committee` depth that opens nothing in the config state.
    function _unrelatedCommitteeBranch() internal pure returns (bytes memory) {
        bytes32[] memory branch = new bytes32[](ClprBeaconSpec.NEXT_SYNC_COMMITTEE_DEPTH);
        for (uint256 i = 0; i < branch.length; i++) {
            branch[i] = keccak256(abi.encodePacked("unrelated-sibling", i));
        }
        return _encodeBranch(branch);
    }
}
