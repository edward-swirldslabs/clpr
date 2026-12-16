// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {Test} from "forge-std/Test.sol";
import {HintsVerifier} from "@hiero-ledger/clpr/verifiers/hiero/HintsVerifier.sol";
import {HieroVerifier} from "@hiero-ledger/clpr/verifiers/hiero/HieroVerifier.sol";
import {ClprTypes} from "@hiero-ledger/clpr/service/libraries/ClprTypes.sol";
import {ClprHieroProofCodec} from "@hiero-ledger/clpr/verifiers/proof/hiero/ClprHieroProofCodec.sol";
import {HieroProofEnvelope} from "@test/helpers/HieroProofEnvelope.sol";
import {HieroAnchor} from "@test/helpers/HieroAnchor.sol";

/// @dev Per-channel hinTS key rotation in `HieroVerifier.verifyBundle`, against real tss-hints fixtures from
///      `fixtures/generate_rotation.py`: keys K0 -> K1 -> K2 with K0 = `fixtures/hintsVk.bin`, a candidate K1c that
///      K0 authorized but that never signed a block, and state proofs of the `stateProof.bin` channel signed by K1/K2.
contract HieroRotationTest is Test {
    string internal constant DIR = "test/verifiers/hiero/fixtures/rotation/";
    bytes32 internal constant CHANNEL_ID = 0xe1022276af73c7a88c9fa00f7e844bbc4a8fda0cc6051d9c99926b74cf9c3d84;
    bytes internal constant PEER_SERVICE_ADDRESS = hex"ade986b5973ec38f3996f3a128f7d8c3e8ffcd9d";

    HintsVerifier internal hints;
    HieroVerifier internal verifier;

    function setUp() public {
        hints = HintsVerifier(deployCode("HintsVerifier.sol:HintsVerifier"));
        verifier = HieroVerifier(deployCode("HieroVerifier.sol:HieroVerifier", abi.encode(address(hints))));
    }

    function _fixture(string memory name) internal view returns (bytes memory) {
        return vm.readFileBinary(string.concat(DIR, name, ".bin"));
    }

    function _keyHash(string memory key) internal view returns (bytes memory) {
        return abi.encodePacked(keccak256(_fixture(key)));
    }

    function _anchor(string memory key) internal view returns (bytes memory) {
        return HieroAnchor.uncached(keccak256(_fixture(key)));
    }

    function _ctx() internal pure returns (bytes memory) {
        return ClprTypes.encodeChannelContext(
            ClprTypes.ChannelContext({channelId: CHANNEL_ID, remoteServiceAddress: PEER_SERVICE_ADDRESS})
        );
    }

    /// @dev Chain from `head` through `keys`, each link the fixture `links[i]`.
    function _chain(string memory head, string[] memory keys, string[] memory links)
        internal
        view
        returns (bytes memory)
    {
        bytes[] memory k = new bytes[](keys.length);
        bytes[] memory s = new bytes[](links.length);
        for (uint256 i; i < keys.length; ++i) {
            k[i] = _fixture(keys[i]);
            s[i] = _fixture(links[i]);
        }
        return HieroProofEnvelope.encodeChain(_fixture(head), k, s);
    }

    function _oneLink(string memory head, string memory key, string memory link) internal view returns (bytes memory) {
        string[] memory keys = new string[](1);
        string[] memory links = new string[](1);
        keys[0] = key;
        links[0] = link;
        return _chain(head, keys, links);
    }

    function _k0ToK2() internal view returns (bytes memory) {
        string[] memory keys = new string[](2);
        string[] memory links = new string[](2);
        (keys[0], keys[1]) = ("key1", "key2");
        (links[0], links[1]) = ("link01", "link12");
        return _chain("key0", keys, links);
    }

    function _bundle(string memory proof, bytes memory chain) internal view returns (bytes memory) {
        return HieroProofEnvelope.wrapWithChain(_fixture(proof), chain);
    }

    // ── Rotations that succeed ──────────────────────────────────────────────────

    function test_noChain_signedByChannelKey_cachesAggregateUnderSameKey() public view {
        (, bytes[] memory payloads, bytes memory newAnchor, bytes memory newAnchorId,) =
            verifier.verifyBundle(HieroProofEnvelope.wrap(_fixture("bundle-k2")), _anchor("key2"), _ctx());

        assertEq(payloads.length, 1);
        assertEq(HieroAnchor.keyPart(newAnchor), _keyHash("key2"), "same key, aggregate commitment appended");
        assertEq(newAnchorId, abi.encodePacked(hex"01", _keyHash("key2")));
    }

    function test_oneLink_rotatesToSignerKey() public view {
        (, bytes[] memory payloads, bytes memory newAnchor, bytes memory newAnchorId,) =
            verifier.verifyBundle(_bundle("bundle-k1", _oneLink("key0", "key1", "link01")), _anchor("key0"), _ctx());

        assertEq(payloads.length, 1, "messages still delivered");
        assertEq(HieroAnchor.keyPart(newAnchor), _keyHash("key1"));
        assertEq(newAnchorId, abi.encodePacked(hex"01", _keyHash("key1")));
    }

    function test_twoLinks_rotatesToLastKey() public view {
        (,, bytes memory newAnchor,,) = verifier.verifyBundle(_bundle("bundle-k2", _k0ToK2()), _anchor("key0"), _ctx());
        assertEq(HieroAnchor.keyPart(newAnchor), _keyHash("key2"));
    }

    function test_rotationWithoutMessages_returnsQueueMetadata() public view {
        (ClprTypes.QueueMetadata memory metadata, bytes[] memory payloads, bytes memory newAnchor,,) = verifier.verifyBundle(
            _bundle("bundle-k2-nomsg", _oneLink("key1", "key2", "link12")), _anchor("key1"), _ctx()
        );

        assertEq(payloads.length, 0);
        assertEq(HieroAnchor.keyPart(newAnchor), _keyHash("key2"));
        // Real proven channel metadata, so the service's replay check sees a genuine queue position.
        assertEq(metadata.nextMessageId, 2);
        assertEq(metadata.receivedMessageId, 1);
    }

    // ── Rotations that must be rejected ─────────────────────────────────────────

    function test_noChain_signedByLaterKey_reverts() public {
        bytes memory proof = HieroProofEnvelope.wrap(_fixture("bundle-k2"));
        vm.expectRevert(HieroVerifier.ClprHieroHintsUntrustedVk.selector);
        verifier.verifyBundle(proof, _anchor("key1"), _ctx());
    }

    function test_chainHeadNotChannelKey_reverts() public {
        bytes memory proof = _bundle("bundle-k2", _oneLink("key1", "key2", "link12"));
        vm.expectRevert(HieroVerifier.ClprHieroAnchorMismatch.selector);
        verifier.verifyBundle(proof, _anchor("key0"), _ctx());
    }

    /// @dev The chain ends at K2 but the block was signed by K1: the last key is not shown to be adopted.
    function test_proofNotSignedByLastKey_reverts() public {
        bytes memory proof = _bundle("bundle-k1", _k0ToK2());
        vm.expectRevert(HieroVerifier.ClprHieroHintsUntrustedVk.selector);
        verifier.verifyBundle(proof, _anchor("key0"), _ctx());
    }

    /// @dev K0 really authorized K1c, but no block was signed by K1c, so no proof can pair with that chain.
    function test_authorizedButUnadoptedCandidate_reverts() public {
        bytes memory chain = _oneLink("key0", "keyCandidate", "link0c");
        string[2] memory proofs = ["bundle-k1", "bundle-k2"];
        for (uint256 i; i < proofs.length; ++i) {
            bytes memory proof = _bundle(proofs[i], chain);
            vm.expectRevert(HieroVerifier.ClprHieroHintsUntrustedVk.selector);
            verifier.verifyBundle(proof, _anchor("key0"), _ctx());
        }
    }

    function test_linkSignedByWrongPredecessor_reverts() public {
        // link12 is K1's aggregate over K2, presented as K0's.
        bytes memory proof = _bundle("bundle-k2", _oneLink("key0", "key2", "link12"));
        vm.expectRevert();
        verifier.verifyBundle(proof, _anchor("key0"), _ctx());
    }

    function test_tamperedLink_reverts() public {
        bytes[] memory k = new bytes[](1);
        bytes[] memory s = new bytes[](1);
        k[0] = _fixture("key1");
        s[0] = _fixture("link01");
        s[0][1000] ^= 0x01;
        bytes memory proof = _bundle("bundle-k1", HieroProofEnvelope.encodeChain(_fixture("key0"), k, s));

        vm.expectRevert();
        verifier.verifyBundle(proof, _anchor("key0"), _ctx());
    }

    function test_repeatedKey_reverts() public {
        string[] memory keys = new string[](2);
        string[] memory links = new string[](2);
        (keys[0], keys[1]) = ("key1", "key1");
        (links[0], links[1]) = ("link01", "link01");
        bytes memory proof = _bundle("bundle-k1", _chain("key0", keys, links));

        vm.expectRevert(HieroVerifier.ClprHieroRepeatedProvenanceKey.selector);
        verifier.verifyBundle(proof, _anchor("key0"), _ctx());
    }

    function test_headWithoutLinks_reverts() public {
        bytes memory proof =
            _bundle("bundle-k2", HieroProofEnvelope.encodeChain(_fixture("key2"), new bytes[](0), new bytes[](0)));
        vm.expectRevert(HieroVerifier.ClprHieroEmptyProvenanceChain.selector);
        verifier.verifyBundle(proof, _anchor("key2"), _ctx());
    }

    /// @dev `MAX_LINKS` valid links (the native key0 -> key8 chain in `fixtures/provenance/`) and one more: the
    ///      chain is walked link by link, so only the bound, not a bad key, can reject the extra link.
    function test_moreThanMaxLinks_reverts() public {
        string memory dir = "test/verifiers/hiero/fixtures/provenance/";
        uint256 n = ClprHieroProofCodec.MAX_LINKS + 1;
        bytes[] memory k = new bytes[](n);
        bytes[] memory s = new bytes[](n);
        for (uint256 i; i < n - 1; ++i) {
            k[i] = vm.readFileBinary(string.concat(dir, "key", vm.toString(i + 1), ".bin"));
            s[i] = vm.readFileBinary(string.concat(dir, "link", vm.toString(i), ".bin"));
        }
        k[n - 1] = _fixture("key1");
        s[n - 1] = _fixture("link01");
        bytes memory head = vm.readFileBinary(string.concat(dir, "key0.bin"));
        bytes memory proof = _bundle("bundle-k2", HieroProofEnvelope.encodeChain(head, k, s));

        vm.expectRevert(HieroVerifier.ClprHieroProvenanceChainTooLong.selector);
        verifier.verifyBundle(proof, HieroAnchor.uncached(keccak256(head)), _ctx());
    }
}
