// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {Test} from "forge-std/Test.sol";
import {HintsVerifier} from "@hiero-ledger/clpr/verifiers/hiero/HintsVerifier.sol";
import {ClprBls12381} from "@hiero-ledger/clpr/verifiers/proof/beacon/ClprBls12381.sol";
import {HieroVerifier} from "@hiero-ledger/clpr/verifiers/hiero/HieroVerifier.sol";
import {ClprTypes} from "@hiero-ledger/clpr/service/libraries/ClprTypes.sol";
import {ClprHieroProofCodec} from "@hiero-ledger/clpr/verifiers/proof/hiero/ClprHieroProofCodec.sol";
import {ClprProtobufHelpers as PB} from "@hiero-ledger/clpr/service/libraries/codec/ClprProtobufHelpers.sol";
import {HieroProofEnvelope} from "@test/helpers/HieroProofEnvelope.sol";
import {HieroAnchor} from "@test/helpers/HieroAnchor.sol";

/// @dev Fixtures and builders for the witness form of the Hiero proof envelope (hiero-consensus-node #28083).
///      `rotation/` holds K0 -> K1 -> K2 and the never-adopted candidate K1c; `witness/` extends the chain to K3 and
///      K4 and holds block witnesses signed by K1, K2 and K3 (`generate_witness.py`); `witness/native/` holds the
///      upstream native vectors (`extract_native_witness.py`): g1 -> g2 -> g3 -> g4 and the candidate g5.
abstract contract HieroWitnessBase is Test {
    string internal constant ROTATION = "test/verifiers/hiero/fixtures/rotation/";
    string internal constant WITNESS = "test/verifiers/hiero/fixtures/witness/";
    string internal constant NATIVE = "test/verifiers/hiero/fixtures/witness/native/";

    bytes32 internal constant CHANNEL_ID = 0xe1022276af73c7a88c9fa00f7e844bbc4a8fda0cc6051d9c99926b74cf9c3d84;
    bytes internal constant PEER_SERVICE_ADDRESS = hex"ade986b5973ec38f3996f3a128f7d8c3e8ffcd9d";

    HintsVerifier internal hints;
    HieroVerifier internal verifier;

    function setUp() public virtual {
        hints = HintsVerifier(deployCode("HintsVerifier.sol:HintsVerifier"));
        verifier = HieroVerifier(deployCode("HieroVerifier.sol:HieroVerifier", abi.encode(address(hints))));
    }

    function _file(string memory dir, string memory name) internal view returns (bytes memory) {
        return vm.readFileBinary(string.concat(dir, name, ".bin"));
    }

    /// @dev K0, K1, K2 and K1c ("keyCandidate") live in `rotation/`, K3 and K4 in `witness/`.
    function _key(string memory name) internal view returns (bytes memory) {
        bytes32 h = keccak256(bytes(name));
        if (h == keccak256("key3") || h == keccak256("key4")) return _file(WITNESS, name);
        return _file(ROTATION, name);
    }

    function _link(string memory name) internal view returns (bytes memory) {
        bytes32 h = keccak256(bytes(name));
        if (h == keccak256("link23") || h == keccak256("link34")) return _file(WITNESS, name);
        return _file(ROTATION, name);
    }

    function _keyHash(bytes memory key) internal pure returns (bytes memory) {
        return abi.encodePacked(keccak256(key));
    }

    function _anchor(bytes memory key) internal pure returns (bytes memory) {
        return HieroAnchor.uncached(keccak256(key));
    }

    function _ctx() internal pure returns (bytes memory) {
        return ClprTypes.encodeChannelContext(
            ClprTypes.ChannelContext({channelId: CHANNEL_ID, remoteServiceAddress: PEER_SERVICE_ADDRESS})
        );
    }

    function _root(bytes memory timestamp, bytes memory sibling) internal pure returns (bytes memory) {
        return abi.encodePacked(
            sha256(abi.encodePacked(bytes1(0x02), sha256(abi.encodePacked(bytes1(0x00), timestamp)), sibling))
        );
    }

    /// @dev Chain over the fixture keys `names[0] -> names[1] -> ...`, each link the named fixture aggregate.
    function _chain(string[] memory names, string[] memory links) internal view returns (bytes memory) {
        bytes[] memory keys = new bytes[](links.length);
        bytes[] memory sigs = new bytes[](links.length);
        for (uint256 i; i < links.length; ++i) {
            keys[i] = _key(names[i + 1]);
            sigs[i] = _link(links[i]);
        }
        return HieroProofEnvelope.encodeChain(_key(names[0]), keys, sigs);
    }

    function _chain1(string memory a, string memory b, string memory link) internal view returns (bytes memory) {
        string[] memory names = new string[](2);
        string[] memory links = new string[](1);
        (names[0], names[1], links[0]) = (a, b, link);
        return _chain(names, links);
    }

    function _chainK0ToK2() internal view returns (bytes memory) {
        string[] memory names = new string[](3);
        string[] memory links = new string[](2);
        (names[0], names[1], names[2]) = ("key0", "key1", "key2");
        (links[0], links[1]) = ("link01", "link12");
        return _chain(names, links);
    }

    /// @dev Witness `name` from `dir`, read from its -timestamp, -sibling and -signature files.
    function _witness(string memory dir, string memory name)
        internal
        view
        returns (bytes memory ts, bytes memory sibling, bytes memory sig)
    {
        ts = _file(dir, string.concat(name, "-timestamp"));
        sibling = _file(dir, string.concat(name, "-sibling"));
        sig = _file(dir, string.concat(name, "-signature"));
    }

    function _encodedWitness(string memory dir, string memory name) internal view returns (bytes memory) {
        (bytes memory ts, bytes memory sibling, bytes memory sig) = _witness(dir, name);
        return HieroProofEnvelope.encodeWitness(ts, sibling, sig);
    }

    /// @dev An upstream rejected vector: g2's witness `w2` with only `part` replaced by `r-<name>-<part>.bin`.
    ///      `part` is "timestamp", "sibling" or "signature"; an empty `part` is `w2` unchanged.
    function _nativeRejected(string memory name, string memory part)
        internal
        view
        returns (bytes memory ts, bytes memory sibling, bytes memory sig)
    {
        (ts, sibling, sig) = _witness(NATIVE, "w2");
        bytes32 p = keccak256(bytes(part));
        if (p == keccak256("")) return (ts, sibling, sig);
        bytes memory replaced = _file(NATIVE, string.concat("r-", name, "-", part));
        if (p == keccak256("timestamp")) ts = replaced;
        else if (p == keccak256("sibling")) sibling = replaced;
        else if (p == keccak256("signature")) sig = replaced;
        else revert("unknown witness part");
    }

    /// @dev The error each `_nativeRejectedCases` entry fails with: a different key's transcript, a root the
    ///      aggregate does not sign, and an aggregate point off its curve.
    function _nativeRejectedErrors() internal pure returns (bytes4[5] memory) {
        return [
            HintsVerifier.HieroHintsMergedRelationFailed.selector,
            HintsVerifier.HieroHintsFinalPairingFailed.selector,
            HintsVerifier.HieroHintsFinalPairingFailed.selector,
            ClprBls12381.BlsPrecompileCallFailed.selector,
            HintsVerifier.HieroHintsFinalPairingFailed.selector
        ];
    }

    /// @dev The upstream `rejectedWitnesses` that apply to the CLPR envelope, and the key each is checked under:
    ///      `otherkey` is g2's valid witness checked under g5.
    function _nativeRejectedCases()
        internal
        pure
        returns (string[5] memory names, string[5] memory parts, string[5] memory lastKeys)
    {
        names = ["otherkey", "timestamp", "sibling", "signature", "swapped"];
        parts = ["", "timestamp", "sibling", "signature", "signature"];
        lastKeys = ["g5", "g2", "g2", "g2", "g2"];
    }

    /// @dev K0 -> K1 under K1's witness: the smallest valid witness-form bundle against a K0 anchor.
    function _validK0ToK1() internal view returns (bytes memory) {
        return HieroProofEnvelope.wrapWitness(_chain1("key0", "key1", "link01"), _encodedWitness(WITNESS, "w1"));
    }

    function _flip(bytes memory data, uint256 index) internal pure returns (bytes memory out) {
        out = bytes.concat(data);
        out[index] ^= 0x01;
    }
}

/// @dev The witness fixtures checked directly against `HintsVerifier`. These pass without witness support in
///      `HieroVerifier`, and pin down why each witness-form test below is expected to pass or revert.
contract HieroWitnessFixtureTest is HieroWitnessBase {
    function test_fixture_extendedChainLinksVerify() public view {
        hints.validateKey(_key("key3"));
        hints.validateKey(_key("key4"));
        hints.verifyAggregate(_key("key2"), _link("link23"), _key("key3"));
        hints.verifyAggregate(_key("key3"), _link("link34"), _key("key4"));
    }

    function test_fixture_witnessesVerifyUnderTheirKey() public view {
        string[3] memory names = ["w1", "w2", "w3"];
        string[3] memory keys = ["key1", "key2", "key3"];
        for (uint256 i; i < names.length; ++i) {
            (bytes memory ts, bytes memory sibling, bytes memory sig) = _witness(WITNESS, names[i]);
            assertEq(sibling.length, 32);
            hints.verifyAggregate(_key(keys[i]), sig, _root(ts, sibling));
        }
    }

    function test_fixture_witnessTimestampsPredateTheStateProofBlock() public view {
        // The state-proof fixtures' block timestamp is { seconds 1_790_000_000, nanos 1 }; every witness is older.
        assertEq(
            _file(WITNESS, "w1-timestamp"),
            abi.encodePacked(PB.encodeVarintField(1, 1_600_000_000), PB.encodeVarintField(2, 5))
        );
        assertEq(_file(WITNESS, "w2-timestamp"), PB.encodeVarintField(1, 1_650_000_000));
    }

    function test_fixture_oneThirdWitnessIsBelowThreshold() public {
        (bytes memory ts, bytes memory sibling, bytes memory sig) = _witness(WITNESS, "w3third");
        bytes memory root = _root(ts, sibling); // before expectRevert: sha256 is a precompile call
        vm.expectRevert(HintsVerifier.HieroHintsBelowThreshold.selector);
        hints.verifyAggregate(_key("key3"), sig, root);
    }

    function test_fixture_bundleK4IsSignedByK4() public view {
        (, bytes[] memory payloads,,,) =
            verifier.verifyBundle(HieroProofEnvelope.wrap(_file(WITNESS, "bundle-k4")), _anchor(_key("key4")), _ctx());
        assertEq(payloads.length, 1);
    }

    function test_fixture_nativeChainAndWitnessVerify() public view {
        for (uint256 g = 2; g <= 5; ++g) {
            hints.validateKey(_file(NATIVE, string.concat("g", vm.toString(g))));
        }
        hints.verifyAggregate(_file(NATIVE, "g1"), _file(NATIVE, "cert12"), _file(NATIVE, "g2"));
        hints.verifyAggregate(_file(NATIVE, "g2"), _file(NATIVE, "cert23"), _file(NATIVE, "g3"));
        hints.verifyAggregate(_file(NATIVE, "g3"), _file(NATIVE, "cert34"), _file(NATIVE, "g4"));
        hints.verifyAggregate(_file(NATIVE, "g1"), _file(NATIVE, "cert15"), _file(NATIVE, "g5"));
        (bytes memory ts, bytes memory sibling, bytes memory sig) = _witness(NATIVE, "w2");
        hints.verifyAggregate(_file(NATIVE, "g2"), sig, _root(ts, sibling));
    }

    function test_fixture_nativeRejectedWitnessesFailUnderTheirKey() public {
        (string[5] memory names, string[5] memory parts, string[5] memory lastKeys) = _nativeRejectedCases();
        bytes4[5] memory errors = _nativeRejectedErrors();
        for (uint256 i; i < names.length; ++i) {
            (bytes memory ts, bytes memory sibling, bytes memory sig) = _nativeRejected(names[i], parts[i]);
            bytes memory key = _file(NATIVE, lastKeys[i]);
            bytes memory root = _root(ts, sibling); // before expectRevert: sha256 is a precompile call
            vm.expectRevert(errors[i]);
            hints.verifyAggregate(key, sig, root);
        }
        (bytes memory ts3, bytes memory sibling3, bytes memory sig3) = _nativeRejected("onethird", "signature");
        bytes memory root3 = _root(ts3, sibling3);
        vm.expectRevert(HintsVerifier.HieroHintsBelowThreshold.selector);
        hints.verifyAggregate(_file(NATIVE, "g2"), sig3, root3);
    }
}

/// @dev `HieroVerifier.verifyBundle` on the witness form `{1, 3, 4}`: a provenance chain from the channel's key plus a
///      block witness signed by the chain's last key. The result is authority-only: zero metadata, no payloads, an
///      empty manifest, and the last key's hash and tagged anchor ID.
contract HieroWitnessBundleTest is HieroWitnessBase {
    function _assertAuthorityOnly(
        ClprTypes.QueueMetadata memory metadata,
        bytes[] memory payloads,
        bytes memory newAnchor,
        bytes memory newAnchorId,
        ClprTypes.ClprEndpointManifest memory manifest,
        bytes memory expectedKey
    ) internal pure {
        ClprTypes.QueueMetadata memory zero;
        assertEq(abi.encode(metadata), abi.encode(zero), "metadata all zero");
        assertEq(payloads.length, 0, "no payloads");
        assertEq(manifest.version, 0, "no manifest");
        assertEq(manifest.serviceAddress.length, 0);
        assertEq(manifest.endpoints.length, 0);
        assertEq(HieroAnchor.keyPart(newAnchor), _keyHash(expectedKey), "anchor moves to the witnessed key");
        assertEq(newAnchorId, abi.encodePacked(hex"01", _keyHash(expectedKey)));
    }

    // ── Accepted ────────────────────────────────────────────────────────────────

    function test_witnessForm_oneLink_rotatesToWitnessedKey() public view {
        (
            ClprTypes.QueueMetadata memory metadata,
            bytes[] memory payloads,
            bytes memory newAnchor,
            bytes memory newAnchorId,
            ClprTypes.ClprEndpointManifest memory manifest
        ) = verifier.verifyBundle(_validK0ToK1(), _anchor(_key("key0")), _ctx());
        _assertAuthorityOnly(metadata, payloads, newAnchor, newAnchorId, manifest, _key("key1"));
    }

    /// @dev K1 is passed through as a middle link; only the endpoint K2 needs a witness.
    function test_witnessForm_middleKeyNeedsNoWitness() public view {
        bytes memory proof = HieroProofEnvelope.wrapWitness(_chainK0ToK2(), _encodedWitness(WITNESS, "w2"));
        (
            ClprTypes.QueueMetadata memory metadata,
            bytes[] memory payloads,
            bytes memory newAnchor,
            bytes memory newAnchorId,
            ClprTypes.ClprEndpointManifest memory manifest
        ) = verifier.verifyBundle(proof, _anchor(_key("key0")), _ctx());
        _assertAuthorityOnly(metadata, payloads, newAnchor, newAnchorId, manifest, _key("key2"));
    }

    function test_witnessForm_continuesFromCommittedAnchor() public view {
        bytes memory proof =
            HieroProofEnvelope.wrapWitness(_chain1("key2", "key3", "link23"), _encodedWitness(WITNESS, "w3"));
        (,, bytes memory newAnchor,,) = verifier.verifyBundle(proof, _anchor(_key("key2")), _ctx());
        assertEq(HieroAnchor.keyPart(newAnchor), _keyHash(_key("key3")));
    }

    /// @dev The witness binds no channel: the same proof verifies under any channel context.
    function test_witnessForm_channelContextUnused() public view {
        (,, bytes memory newAnchor,,) = verifier.verifyBundle(_validK0ToK1(), _anchor(_key("key0")), hex"");
        assertEq(HieroAnchor.keyPart(newAnchor), _keyHash(_key("key1")));
    }

    // ── Witness checkpoint ──────────────────────────────────────────────────────

    /// @dev `ClprHieroProofCodec.witnessTime` of the `w1` and `w2` fixture timestamps.
    uint256 internal constant W1_TIME = (uint256(1_600_000_000) << 32) | 5;
    uint256 internal constant W2_TIME = uint256(1_650_000_000) << 32;

    /// @dev The new key's anchor caches only the witness signature's aggregate, with the witness time as checkpoint.
    function test_witnessForm_recordsWitnessTimeAsCheckpoint() public view {
        bytes memory anchor = abi.encodePacked(keccak256(_key("key0")), uint256(3) << 248, bytes32(uint256(1)));
        (,, bytes memory newAnchor,,) = verifier.verifyBundle(_validK0ToK1(), anchor, _ctx());
        assertEq(HieroAnchor.checkpoint(newAnchor), W1_TIME);
        assertEq(HieroAnchor.cursor(newAnchor), 0, "cursor reset");
        assertEq(HieroAnchor.cached(newAnchor).length, 1, "one cached aggregate");
    }

    /// @dev A K0 -> K1 -> K0 roster history leaves the channel on K0 with a later checkpoint; the retained
    ///      K0 -> K1 witness bundle must not move it back to K1.
    function test_witnessForm_retainedBundleAfterKeyRecurs_reverts() public {
        bytes memory anchor = HieroAnchor.withCheckpoint(keccak256(_key("key0")), W2_TIME);
        vm.expectRevert(abi.encodeWithSelector(HieroVerifier.ClprHieroStaleWitness.selector, W2_TIME, W1_TIME));
        verifier.verifyBundle(_validK0ToK1(), anchor, _ctx());
    }

    function test_witnessForm_witnessAtCheckpoint_reverts() public {
        bytes memory anchor = HieroAnchor.withCheckpoint(keccak256(_key("key0")), W1_TIME);
        vm.expectRevert(abi.encodeWithSelector(HieroVerifier.ClprHieroStaleWitness.selector, W1_TIME, W1_TIME));
        verifier.verifyBundle(_validK0ToK1(), anchor, _ctx());
    }

    function test_witnessForm_witnessJustAfterCheckpoint_accepted() public view {
        bytes memory anchor = HieroAnchor.withCheckpoint(keccak256(_key("key0")), W1_TIME - 1);
        (,, bytes memory newAnchor,,) = verifier.verifyBundle(_validK0ToK1(), anchor, _ctx());
        assertEq(HieroAnchor.keyPart(newAnchor), _keyHash(_key("key1")));
    }

    /// @dev The staleness check runs before any pairing.
    function test_witnessForm_staleWitness_runsNoPairing() public {
        bytes memory anchor = HieroAnchor.withCheckpoint(keccak256(_key("key0")), W2_TIME);
        vm.expectCall(address(hints), abi.encodeWithSelector(HintsVerifier.verifyAggregate.selector), 0);
        vm.expectRevert(abi.encodeWithSelector(HieroVerifier.ClprHieroStaleWitness.selector, W2_TIME, W1_TIME));
        verifier.verifyBundle(_validK0ToK1(), anchor, _ctx());
    }

    // ── Rejected: the witness does not prove the last key signed a block ──────────

    /// @dev K0 certified K1c, but K1c never signed a block, so no witness under K1c exists. K1's witness does not
    ///      stand in for it.
    function test_witnessForm_abandonedCandidate_reverts() public {
        verifier.verifyBundle(_validK0ToK1(), _anchor(_key("key0")), _ctx());

        bytes memory proof =
            HieroProofEnvelope.wrapWitness(_chain1("key0", "keyCandidate", "link0c"), _encodedWitness(WITNESS, "w1"));
        vm.expectRevert(HintsVerifier.HieroHintsWeightAboveTotal.selector);
        verifier.verifyBundle(proof, _anchor(_key("key0")), _ctx());
    }

    /// @dev The witness must be signed by the chain's last key, not by a key earlier in the chain.
    function test_witnessForm_witnessOfMiddleKey_reverts() public {
        verifier.verifyBundle(_validK0ToK1(), _anchor(_key("key0")), _ctx());

        bytes memory proof = HieroProofEnvelope.wrapWitness(_chainK0ToK2(), _encodedWitness(WITNESS, "w1"));
        vm.expectRevert(HintsVerifier.HieroHintsMergedRelationFailed.selector);
        verifier.verifyBundle(proof, _anchor(_key("key0")), _ctx());
    }

    function test_witnessForm_tamperedTimestamp_reverts() public {
        (bytes memory ts, bytes memory sibling, bytes memory sig) = _witness(WITNESS, "w1");
        bytes memory proof = HieroProofEnvelope.wrapWitness(
            _chain1("key0", "key1", "link01"), HieroProofEnvelope.encodeWitness(_flip(ts, ts.length - 1), sibling, sig)
        );
        vm.expectRevert(HintsVerifier.HieroHintsFinalPairingFailed.selector);
        verifier.verifyBundle(proof, _anchor(_key("key0")), _ctx());
    }

    function test_witnessForm_tamperedSibling_reverts() public {
        (bytes memory ts, bytes memory sibling, bytes memory sig) = _witness(WITNESS, "w1");
        bytes memory proof = HieroProofEnvelope.wrapWitness(
            _chain1("key0", "key1", "link01"), HieroProofEnvelope.encodeWitness(ts, _flip(sibling, 0), sig)
        );
        vm.expectRevert(HintsVerifier.HieroHintsFinalPairingFailed.selector);
        verifier.verifyBundle(proof, _anchor(_key("key0")), _ctx());
    }

    /// @dev Children swapped: the 32-byte sibling sits where the timestamp goes, and the codec's timestamp bound
    ///      rejects it before any signature check. That bound is what pins the timestamp to the left child; a
    ///      signature over a swapped root is covered by the native `swapped` vector in `HieroWitnessNativeTest`.
    function test_witnessForm_swappedChildren_reverts() public {
        verifier.verifyBundle(_validK0ToK1(), _anchor(_key("key0")), _ctx());

        (bytes memory ts, bytes memory sibling, bytes memory sig) = _witness(WITNESS, "w1");
        bytes memory proof = HieroProofEnvelope.wrapWitness(
            _chain1("key0", "key1", "link01"),
            HieroProofEnvelope.encodeWitness(sibling, abi.encodePacked(sha256(abi.encodePacked(bytes1(0x00), ts))), sig)
        );
        vm.expectRevert(ClprHieroProofCodec.MalformedHieroProof.selector);
        verifier.verifyBundle(proof, _anchor(_key("key0")), _ctx());
    }

    function test_witnessForm_tamperedSignature_reverts() public {
        verifier.verifyBundle(_validK0ToK1(), _anchor(_key("key0")), _ctx());

        (bytes memory ts, bytes memory sibling, bytes memory sig) = _witness(WITNESS, "w1");
        bytes memory chain = _chain1("key0", "key1", "link01");
        uint256[3] memory offsets = [uint256(0), 96, sig.length - 1];
        // aggPk off its curve, aggWeight above the total, a changed evaluation.
        bytes4[3] memory errors = [
            ClprBls12381.BlsPrecompileCallFailed.selector,
            HintsVerifier.HieroHintsWeightAboveTotal.selector,
            HintsVerifier.HieroHintsMergedRelationFailed.selector
        ];
        for (uint256 i; i < offsets.length; ++i) {
            bytes memory proof = HieroProofEnvelope.wrapWitness(
                chain, HieroProofEnvelope.encodeWitness(ts, sibling, _flip(sig, offsets[i]))
            );
            vm.expectRevert(errors[i]);
            verifier.verifyBundle(proof, _anchor(_key("key0")), _ctx());
        }
    }

    function test_witnessForm_exactlyOneThird_reverts() public {
        bytes memory proof =
            HieroProofEnvelope.wrapWitness(_chain1("key2", "key3", "link23"), _encodedWitness(WITNESS, "w3third"));
        vm.expectRevert(HintsVerifier.HieroHintsBelowThreshold.selector);
        verifier.verifyBundle(proof, _anchor(_key("key2")), _ctx());
    }

    // ── Rejected: the chain ─────────────────────────────────────────────────────

    /// @dev What a resubmitted witness bundle meets once its anchor was applied.
    function test_witnessForm_chainNotFromAnchor_reverts() public {
        vm.expectRevert(HieroVerifier.ClprHieroAnchorMismatch.selector);
        verifier.verifyBundle(_validK0ToK1(), _anchor(_key("key1")), _ctx());
    }

    function test_witnessForm_chainWithoutLinks_reverts() public {
        bytes memory proof =
            HieroProofEnvelope.wrapWitness(PB.encodeBytesField(1, _key("key1")), _encodedWitness(WITNESS, "w1"));
        vm.expectRevert(HieroVerifier.ClprHieroEmptyProvenanceChain.selector);
        verifier.verifyBundle(proof, _anchor(_key("key1")), _ctx());
    }

    function test_witnessForm_tamperedLink_reverts() public {
        verifier.verifyBundle(_validK0ToK1(), _anchor(_key("key0")), _ctx());

        bytes[] memory keys = new bytes[](1);
        bytes[] memory sigs = new bytes[](1);
        (keys[0], sigs[0]) = (_key("key1"), _flip(_link("link01"), 200));
        bytes memory proof = HieroProofEnvelope.wrapWitness(
            HieroProofEnvelope.encodeChain(_key("key0"), keys, sigs), _encodedWitness(WITNESS, "w1")
        );
        vm.expectRevert(ClprBls12381.BlsPrecompileCallFailed.selector);
        verifier.verifyBundle(proof, _anchor(_key("key0")), _ctx());
    }

    // ── Rejected: envelope and witness encoding ───────────────────────────────────

    /// @dev Each case first needs the well-formed witness form to verify, so the rejections are only meaningful
    ///      once that form exists.
    function test_witnessForm_malformedWitness_reverts() public {
        verifier.verifyBundle(_validK0ToK1(), _anchor(_key("key0")), _ctx());

        (bytes memory ts, bytes memory sibling, bytes memory sig) = _witness(WITNESS, "w1");
        bytes memory chain = _chain1("key0", "key1", "link01");
        bytes[] memory witnesses = new bytes[](10);
        // Wrong lengths.
        witnesses[0] = HieroProofEnvelope.encodeWitness(ts, _slice(sibling, 31), sig);
        witnesses[1] = HieroProofEnvelope.encodeWitness(ts, bytes.concat(sibling, hex"00"), sig);
        witnesses[2] = HieroProofEnvelope.encodeWitness(ts, sibling, _slice(sig, sig.length - 1));
        witnesses[3] = HieroProofEnvelope.encodeWitness(ts, sibling, bytes.concat(sig, hex"00"));
        witnesses[4] = HieroProofEnvelope.encodeWitness(new bytes(17), sibling, sig);
        // A field missing: the empty timestamp is omitted.
        witnesses[5] = HieroProofEnvelope.encodeWitness(hex"", sibling, sig);
        // Fields out of order, repeated, or followed by anything.
        witnesses[6] =
            abi.encodePacked(PB.encodeBytesField(2, sibling), PB.encodeBytesField(1, ts), PB.encodeBytesField(3, sig));
        witnesses[7] = abi.encodePacked(HieroProofEnvelope.encodeWitness(ts, sibling, sig), PB.encodeBytesField(3, sig));
        witnesses[8] = abi.encodePacked(HieroProofEnvelope.encodeWitness(ts, sibling, sig), hex"00");
        witnesses[9] = abi.encodePacked(HieroProofEnvelope.encodeWitness(ts, sibling, sig), PB.encodeVarintField(4, 1));
        for (uint256 i; i < witnesses.length; ++i) {
            vm.expectRevert(ClprHieroProofCodec.MalformedHieroProof.selector);
            verifier.verifyBundle(HieroProofEnvelope.wrapWitness(chain, witnesses[i]), _anchor(_key("key0")), _ctx());
        }
    }

    /// @dev Only `{1,2}`, `{1,2,3}` and `{1,3,4}` are valid envelopes.
    function test_witnessForm_mixedWithStateProof_reverts() public {
        verifier.verifyBundle(_validK0ToK1(), _anchor(_key("key0")), _ctx());

        bytes memory chain = _chain1("key0", "key1", "link01");
        bytes memory witness = _encodedWitness(WITNESS, "w1");
        bytes memory stateProof = _file(ROTATION, "bundle-k1");
        bytes[] memory proofs = new bytes[](4);
        // {1,2,3,4}
        proofs[0] =
            abi.encodePacked(HieroProofEnvelope.wrapWithChain(stateProof, chain), PB.encodeBytesField(4, witness));
        // {1,2,4}
        proofs[1] = abi.encodePacked(HieroProofEnvelope.wrap(stateProof), PB.encodeBytesField(4, witness));
        // {1,4,3}
        proofs[2] = abi.encodePacked(
            PB.encodeVarintField(1, 1), PB.encodeBytesField(4, witness), PB.encodeBytesField(3, chain)
        );
        // {1,3,4,4}
        proofs[3] = abi.encodePacked(HieroProofEnvelope.wrapWitness(chain, witness), PB.encodeBytesField(4, witness));
        for (uint256 i; i < proofs.length; ++i) {
            vm.expectRevert(ClprHieroProofCodec.MalformedHieroProof.selector);
            verifier.verifyBundle(proofs[i], _anchor(_key("key0")), _ctx());
        }
    }

    function _slice(bytes memory data, uint256 length) internal pure returns (bytes memory out) {
        out = new bytes(length);
        for (uint256 i; i < length; ++i) {
            out[i] = data[i];
        }
    }
}

/// @dev The upstream native vectors (hiero-consensus-node #28085 `native-v1.json`) on the witness form. Only the
///      SHA-256 vectors apply: the CLPR envelope carries no hash algorithm, and a 48-byte SHA-384 sibling is rejected.
contract HieroWitnessNativeTest is HieroWitnessBase {
    function _nativeChain(string memory last) internal view returns (bytes memory) {
        bytes[] memory keys = new bytes[](1);
        bytes[] memory sigs = new bytes[](1);
        keys[0] = _file(NATIVE, last);
        sigs[0] = _file(NATIVE, keccak256(bytes(last)) == keccak256("g5") ? "cert15" : "cert12");
        return HieroProofEnvelope.encodeChain(_file(NATIVE, "g1"), keys, sigs);
    }

    function _validG1ToG2() internal view returns (bytes memory) {
        return HieroProofEnvelope.wrapWitness(_nativeChain("g2"), _encodedWitness(NATIVE, "w2"));
    }

    /// @dev `validBatches[0]`: g1 -> g2 under g2's SHA-256 witness.
    function test_native_batch0_rotatesToG2() public view {
        (,, bytes memory newAnchor, bytes memory newAnchorId,) =
            verifier.verifyBundle(_validG1ToG2(), _anchor(_file(NATIVE, "g1")), _ctx());
        assertEq(HieroAnchor.keyPart(newAnchor), _keyHash(_file(NATIVE, "g2")));
        assertEq(newAnchorId, abi.encodePacked(hex"01", _keyHash(_file(NATIVE, "g2"))));
    }

    /// @dev `abandonedCandidateCertificate`: g1 certified g5, which never signed a block; g2's witness relabeled
    ///      to g5 is rejected.
    function test_native_abandonedCandidate_reverts() public {
        verifier.verifyBundle(_validG1ToG2(), _anchor(_file(NATIVE, "g1")), _ctx());

        bytes memory proof = HieroProofEnvelope.wrapWitness(_nativeChain("g5"), _encodedWitness(NATIVE, "w2"));
        vm.expectRevert(HintsVerifier.HieroHintsMergedRelationFailed.selector);
        verifier.verifyBundle(proof, _anchor(_file(NATIVE, "g1")), _ctx());
    }

    /// @dev `rejectedWitnesses`, each checked under the key the native consumer checks it under.
    function test_native_rejectedWitnesses_revert() public {
        verifier.verifyBundle(_validG1ToG2(), _anchor(_file(NATIVE, "g1")), _ctx());

        (string[5] memory names, string[5] memory parts, string[5] memory lastKeys) = _nativeRejectedCases();
        bytes4[5] memory errors = _nativeRejectedErrors();
        for (uint256 i; i < names.length; ++i) {
            (bytes memory ts, bytes memory sibling, bytes memory sig) = _nativeRejected(names[i], parts[i]);
            bytes memory proof = HieroProofEnvelope.wrapWitness(
                _nativeChain(lastKeys[i]), HieroProofEnvelope.encodeWitness(ts, sibling, sig)
            );
            vm.expectRevert(errors[i]);
            verifier.verifyBundle(proof, _anchor(_file(NATIVE, "g1")), _ctx());
        }

        (bytes memory ts3, bytes memory sibling3, bytes memory sig3) = _nativeRejected("onethird", "signature");
        bytes memory oneThird =
            HieroProofEnvelope.wrapWitness(_nativeChain("g2"), HieroProofEnvelope.encodeWitness(ts3, sibling3, sig3));
        vm.expectRevert(HintsVerifier.HieroHintsBelowThreshold.selector);
        verifier.verifyBundle(oneThird, _anchor(_file(NATIVE, "g1")), _ctx());
    }

    /// @dev `validBatches[1]` ends at g4 under a SHA-384 witness, whose 48-byte sibling the envelope rejects.
    function test_native_sha384Witness_reverts() public {
        verifier.verifyBundle(_validG1ToG2(), _anchor(_file(NATIVE, "g1")), _ctx());

        bytes[] memory keys = new bytes[](2);
        bytes[] memory sigs = new bytes[](2);
        (keys[0], keys[1]) = (_file(NATIVE, "g3"), _file(NATIVE, "g4"));
        (sigs[0], sigs[1]) = (_file(NATIVE, "cert23"), _file(NATIVE, "cert34"));
        bytes memory proof = HieroProofEnvelope.wrapWitness(
            HieroProofEnvelope.encodeChain(_file(NATIVE, "g2"), keys, sigs), _encodedWitness(NATIVE, "w4sha384")
        );
        vm.expectRevert(ClprHieroProofCodec.MalformedHieroProof.selector);
        verifier.verifyBundle(proof, _anchor(_file(NATIVE, "g2")), _ctx());
    }
}
