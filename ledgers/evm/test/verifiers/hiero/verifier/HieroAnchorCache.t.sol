// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {Test} from "forge-std/Test.sol";
import {
    HintsVerifier,
    HINTS_VK_LEN,
    HINTS_SIG_LEN,
    HINTS_AGG_COMMITMENT_LEN
} from "@hiero-ledger/clpr/verifiers/hiero/HintsVerifier.sol";
import {HieroVerifier} from "@hiero-ledger/clpr/verifiers/hiero/HieroVerifier.sol";
import {ClprTypes} from "@hiero-ledger/clpr/service/libraries/ClprTypes.sol";
import {HieroProofEnvelope} from "@test/helpers/HieroProofEnvelope.sol";
import {HieroAnchor} from "@test/helpers/HieroAnchor.sol";
import {HieroProofHarness} from "@test/helpers/HieroProofHarness.sol";

/// @dev The aggregate cache in `HieroVerifier`'s trust anchor: which path runs, what each returns, how entries are
///      added and evicted, and that the cache never stands in for a full check it did not record.
contract HieroAnchorCacheTest is Test {
    string internal constant ROTATION = "test/verifiers/hiero/fixtures/rotation/";
    string internal constant SIGNER_SETS = "test/verifiers/hiero/fixtures/signer-sets/";
    bytes32 internal constant CHANNEL_ID = 0xe1022276af73c7a88c9fa00f7e844bbc4a8fda0cc6051d9c99926b74cf9c3d84;
    bytes internal constant PEER_SERVICE_ADDRESS = hex"ade986b5973ec38f3996f3a128f7d8c3e8ffcd9d";
    uint256 internal constant MAX_CACHED = 10;
    uint256 internal constant BLOCK_SIGNATURE_LEN = HINTS_VK_LEN + HINTS_SIG_LEN;

    HintsVerifier internal hints;
    HieroVerifier internal verifier;
    HieroProofHarness internal proofs;

    bytes internal proof;
    bytes32 internal keyHash;
    bytes32 internal commitment;

    function setUp() public {
        hints = HintsVerifier(deployCode("HintsVerifier.sol:HintsVerifier"));
        verifier = HieroVerifier(deployCode("HieroVerifier.sol:HieroVerifier", abi.encode(address(hints))));
        proofs = new HieroProofHarness();
        proof = vm.readFileBinary("test/verifiers/hiero/fixtures/stateProof.bin");
        keyHash = bytes32(vm.readFileBinary("test/verifiers/hiero/fixtures/trustAnchor.bin"));
        commitment = _commitmentOf(proof);
    }

    // ── Hits and misses ─────────────────────────────────────────────────────────

    function test_miss_appendsCommitment_keepsCheckpoint() public {
        bytes32[] memory entries = _fillers(1);
        vm.expectCall(address(hints), abi.encodeWithSelector(HintsVerifier.verifyAggregate.selector), 1);
        vm.expectCall(address(hints), abi.encodeWithSelector(HintsVerifier.verifyCachedAggregate.selector), 0);
        (,, bytes memory newAnchor, bytes memory newAnchorId,) =
            verifier.verifyBundle(HieroProofEnvelope.wrap(proof), _anchor(keyHash, 0, 7, entries), _ctx());

        assertEq(newAnchor, _anchor(keyHash, 0, 7, _with(entries, commitment)));
        assertEq(newAnchorId, abi.encodePacked(hex"01", keyHash));
    }

    /// @dev A hit at any entry of a cache of any size runs only the cached check and reports no anchor change.
    function testFuzz_hit_anyEntry_runsCachedCheckOnly(uint8 sizeSeed, uint8 slotSeed, uint64 checkpoint) public {
        uint256 size = 1 + uint256(sizeSeed) % MAX_CACHED;
        bytes32[] memory entries = _fillers(size);
        entries[uint256(slotSeed) % size] = commitment;

        vm.expectCall(address(hints), abi.encodeWithSelector(HintsVerifier.verifyAggregate.selector), 0);
        vm.expectCall(address(hints), abi.encodeWithSelector(HintsVerifier.verifyCachedAggregate.selector), 1);
        (,, bytes memory newAnchor, bytes memory newAnchorId,) =
            verifier.verifyBundle(HieroProofEnvelope.wrap(proof), _anchor(keyHash, 0, checkpoint, entries), _ctx());

        assertEq(newAnchor.length, 0);
        assertEq(newAnchorId.length, 0);
    }

    function test_hit_provesTheSameQueueAsAMiss() public view {
        (ClprTypes.QueueMetadata memory mdMiss, bytes[] memory msgsMiss,,,) =
            verifier.verifyBundle(HieroProofEnvelope.wrap(proof), HieroAnchor.uncached(keyHash), _ctx());
        (ClprTypes.QueueMetadata memory mdHit, bytes[] memory msgsHit,,,) = verifier.verifyBundle(
            HieroProofEnvelope.wrap(proof), _anchor(keyHash, 0, 0, _with(_fillers(0), commitment)), _ctx()
        );
        assertEq(abi.encode(mdHit), abi.encode(mdMiss));
        assertEq(abi.encode(msgsHit), abi.encode(msgsMiss));
    }

    // ── Eviction ───────────────────────────────────────────────────────────────

    /// @dev A miss on a full cache overwrites the entry at the cursor and advances it; the other entries and the
    ///      checkpoint stay, and the anchor keeps its length.
    function testFuzz_fullCacheMiss_overwritesCursorEntry(uint8 cursorSeed, uint64 checkpoint) public view {
        uint256 cursor = uint256(cursorSeed) % MAX_CACHED;
        bytes32[] memory entries = _fillers(MAX_CACHED);

        (,, bytes memory newAnchor,,) =
            verifier.verifyBundle(HieroProofEnvelope.wrap(proof), _anchor(keyHash, cursor, checkpoint, entries), _ctx());

        entries[cursor] = commitment;
        assertEq(newAnchor, _anchor(keyHash, (cursor + 1) % MAX_CACHED, checkpoint, entries));
    }

    /// @dev Eleven real signer sets of one key over one block, each with its own aggregate: the first ten fill the
    ///      cache, then all ten hit; the eleventh evicts the oldest, which then misses again.
    function test_elevenSignerSets_fillThenEvictOldest() public view {
        bytes memory key = vm.readFileBinary(string.concat(SIGNER_SETS, "hintsVk.bin"));
        bytes32 cacheKeyHash = keccak256(key);
        bytes[] memory signed = new bytes[](11);
        for (uint256 n; n < 11; ++n) {
            signed[n] = HieroProofEnvelope.wrap(_signedBy(key, n));
        }

        bytes memory anchor = HieroAnchor.uncached(cacheKeyHash);
        for (uint256 n; n < MAX_CACHED; ++n) {
            anchor = _expectMiss(signed[n], anchor);
        }
        bytes32[] memory cached = HieroAnchor.cached(anchor);
        assertEq(cached.length, MAX_CACHED, "full");
        assertEq(cached[0], _commitmentOf(_signedBy(key, 9)), "filler evicted first, newest at slot 0");

        // The filler went first; set 0, now at slot 1 under the cursor, is the next to go.
        for (uint256 n; n < MAX_CACHED; ++n) {
            _expectHit(signed[n], anchor);
        }

        anchor = _expectMiss(signed[10], anchor);
        assertEq(HieroAnchor.cached(anchor).length, MAX_CACHED, "still full");
        _expectMiss(signed[0], anchor);
        for (uint256 n = 1; n < 11; ++n) {
            _expectHit(signed[n], anchor);
        }
    }

    // ── Chains, keys and malformed anchors ─────────────────────────────────────────

    /// @dev The anchor caches the commitment the K2 state proof carries, but under K0, so after the chain moves to K2
    ///      the state proof is still fully verified. The new anchor caches only that commitment, keeps the
    ///      checkpoint and resets the cursor.
    function test_chain_resetsCacheToLastKey_keepsCheckpoint() public {
        bytes memory k2Proof = vm.readFileBinary(string.concat(ROTATION, "bundle-k2.bin"));
        bytes memory head = vm.readFileBinary(string.concat(ROTATION, "key0.bin"));
        bytes32 k2Commitment = _commitmentOf(k2Proof);
        bytes memory anchor = _anchor(keccak256(head), 2, 9, _with(_fillers(3), k2Commitment));

        bytes[] memory keys = new bytes[](2);
        bytes[] memory links = new bytes[](2);
        keys[0] = vm.readFileBinary(string.concat(ROTATION, "key1.bin"));
        keys[1] = vm.readFileBinary(string.concat(ROTATION, "key2.bin"));
        links[0] = vm.readFileBinary(string.concat(ROTATION, "link01.bin"));
        links[1] = vm.readFileBinary(string.concat(ROTATION, "link12.bin"));
        bytes memory bundle =
            HieroProofEnvelope.wrapWithChain(k2Proof, HieroProofEnvelope.encodeChain(head, keys, links));

        // Two links and the state proof, all full checks.
        vm.expectCall(address(hints), abi.encodeWithSelector(HintsVerifier.verifyAggregate.selector), 3);
        vm.expectCall(address(hints), abi.encodeWithSelector(HintsVerifier.verifyCachedAggregate.selector), 0);
        (,, bytes memory newAnchor, bytes memory newAnchorId,) = verifier.verifyBundle(bundle, anchor, _ctx());
        assertEq(newAnchor, _anchor(keccak256(keys[1]), 0, 9, _with(_fillers(0), k2Commitment)));
        assertEq(newAnchorId, abi.encodePacked(hex"01", keccak256(keys[1])));
    }

    /// @dev A lowered aggWeight misses the cache, so the full check runs and rejects it.
    function test_tamperedWeight_missesCacheAndFailsFullCheck() public {
        bytes memory tampered = bytes.concat(proof);
        uint256 weightLowByte = proof.length - HINTS_SIG_LEN + 96;
        tampered[weightLowByte] = bytes1(uint8(tampered[weightLowByte]) - 1);
        vm.expectRevert(HintsVerifier.HieroHintsMergedRelationFailed.selector);
        verifier.verifyBundle(
            HieroProofEnvelope.wrap(tampered), _anchor(keyHash, 0, 0, _with(_fillers(0), commitment)), _ctx()
        );
    }

    function test_cachedCommitment_otherKey_reverts() public {
        bytes memory otherKey = _anchor(keccak256("other key"), 0, 0, _with(_fillers(0), commitment));
        vm.expectRevert(HieroVerifier.ClprHieroHintsUntrustedVk.selector);
        verifier.verifyBundle(HieroProofEnvelope.wrap(proof), otherKey, _ctx());
    }

    function test_badAnchorLength_reverts() public {
        uint256[6] memory lengths = [uint256(0), 32, 64, 95, 97, 64 + 32 * (MAX_CACHED + 1)];
        for (uint256 i; i < lengths.length; ++i) {
            vm.expectRevert(abi.encodeWithSelector(HieroVerifier.ClprHieroBadTrustAnchor.selector, lengths[i]));
            verifier.verifyBundle(HieroProofEnvelope.wrap(proof), new bytes(lengths[i]), _ctx());
        }
    }

    // ── Helpers ───────────────────────────────────────────────────────────────

    function _expectMiss(bytes memory bundle, bytes memory anchor) internal view returns (bytes memory newAnchor) {
        (,, newAnchor,,) = verifier.verifyBundle(bundle, anchor, _ctx());
        assertGt(newAnchor.length, 0, "expected a miss");
    }

    function _expectHit(bytes memory bundle, bytes memory anchor) internal view {
        (,, bytes memory newAnchor,,) = verifier.verifyBundle(bundle, anchor, _ctx());
        assertEq(newAnchor.length, 0, "expected a hit");
    }

    /// @dev `stateProof.bin` with its closing block signature replaced by `key` and signer set `n`'s signature.
    function _signedBy(bytes memory key, uint256 n) internal view returns (bytes memory) {
        string memory name = string.concat(SIGNER_SETS, n < 10 ? "sig-0" : "sig-", vm.toString(n), ".bin");
        bytes memory head = new bytes(proof.length - BLOCK_SIGNATURE_LEN);
        for (uint256 i; i < head.length; ++i) {
            head[i] = proof[i];
        }
        return bytes.concat(head, key, vm.readFileBinary(name));
    }

    function _anchor(bytes32 key, uint256 cursor, uint256 checkpoint, bytes32[] memory entries)
        internal
        pure
        returns (bytes memory)
    {
        return abi.encodePacked(key, (cursor << 248) | checkpoint, entries);
    }

    /// @dev `count` commitments no signature matches.
    function _fillers(uint256 count) internal pure returns (bytes32[] memory entries) {
        entries = new bytes32[](count);
        for (uint256 i; i < count; ++i) {
            entries[i] = keccak256(abi.encode("filler", i));
        }
    }

    function _with(bytes32[] memory entries, bytes32 entry) internal pure returns (bytes32[] memory out) {
        out = new bytes32[](entries.length + 1);
        for (uint256 i; i < entries.length; ++i) {
            out[i] = entries[i];
        }
        out[entries.length] = entry;
    }

    function _commitmentOf(bytes memory stateProof) internal view returns (bytes32) {
        bytes memory signature = proofs.signature(stateProof);
        bytes memory prefix = new bytes(HINTS_AGG_COMMITMENT_LEN);
        for (uint256 i = 0; i < HINTS_AGG_COMMITMENT_LEN; i++) {
            prefix[i] = signature[HINTS_VK_LEN + i];
        }
        return keccak256(prefix);
    }

    function _ctx() internal pure returns (bytes memory) {
        return ClprTypes.encodeChannelContext(
            ClprTypes.ChannelContext({channelId: CHANNEL_ID, remoteServiceAddress: PEER_SERVICE_ADDRESS})
        );
    }
}
