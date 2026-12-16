// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {Test} from "forge-std/Test.sol";
import {SafeCast} from "@openzeppelin/contracts/utils/math/SafeCast.sol";
import {ClprProtobufHelpers as PB} from "@hiero-ledger/clpr/service/libraries/codec/ClprProtobufHelpers.sol";
import {ClprHieroStateProof} from "@hiero-ledger/clpr/verifiers/proof/hiero/ClprHieroStateProof.sol";
import {ClprHieroMerkleProof} from "@hiero-ledger/clpr/verifiers/proof/hiero/ClprHieroMerkleProof.sol";
import {ClprHieroProofIndex as Idx} from "@hiero-ledger/clpr/verifiers/proof/hiero/ClprHieroProofIndex.sol";
import {HieroProofHarness} from "@test/helpers/HieroProofHarness.sol";
import {HieroProofWire as W} from "@test/helpers/HieroProofWire.sol";
import {HieroMemoryProofHarness} from "@test/helpers/HieroMemoryStateProof.sol";

/// @notice `ClprHieroStateProof.index` and `ClprHieroMerkleProof.computeChainedRoot` are Yul that cannot reference Solidity
///         error selectors, so their revert data is hand-typed. `forge coverage --ir-minimum` records no hits
///         inside inline assembly, so `ClprHieroProofIndex` is excluded from coverage and these tests are its safety
///         net: deterministic vectors pin every hardcoded selector and boundary, and differential fuzzes compare the
///         index and the chained-root fold against Solidity references built from the bounded
///         `ClprProtobufHelpers` readers they mirror.
contract ClprHieroProofIndexTest is Test {
    HieroProofHarness internal h;

    uint64 internal constant HASH = ClprHieroStateProof.MP_HASH;
    uint64 internal constant STATE_ITEM = ClprHieroStateProof.MP_STATE_ITEM_LEAF;
    uint64 internal constant BLOCK_ITEM = ClprHieroStateProof.MP_BLOCK_ITEM_LEAF;
    uint64 internal constant TIMESTAMP = ClprHieroStateProof.MP_TIMESTAMP_LEAF;

    HieroMemoryProofHarness internal memoryDecoder;

    function setUp() public {
        h = new HieroProofHarness();
        memoryDecoder = new HieroMemoryProofHarness();
    }

    // ── Wire builders ───────────────────────────────────────────────────

    function _path(bytes memory body) internal pure returns (bytes memory) {
        return W.path(body);
    }

    function _paths(uint256 count) internal pure returns (bytes memory out) {
        for (uint256 i = 0; i < count; i++) {
            out = bytes.concat(out, _path(W.len(HASH, abi.encodePacked(keccak256(abi.encode(i))))));
        }
    }

    /// @dev A 10-byte varint whose last byte is 0x02: bit 64 is set, so it does not fit in a uint64.
    function _overflowingVarint() internal pure returns (bytes memory) {
        return hex"80808080808080808002";
    }

    function _dump(bytes memory wire) internal view returns (bytes memory sig, uint8[] memory kinds, bytes[] memory c) {
        return h.indexDump(wire);
    }

    // ── Index shape ─────────────────────────────────────────────────────

    function test_index_emptyWire_hasNoPathsAndNoSignature() public view {
        assertEq(h.pathCount(""), 0);
        assertEq(h.signatureLength(""), 0);
        assertEq(h.firstStateItemPath(""), type(uint256).max);
    }

    function test_index_signatureOnly() public view {
        bytes memory wire = W.signed(hex"01020304deadbeef");
        assertEq(h.pathCount(wire), 0);
        assertEq(h.signature(wire), hex"01020304deadbeef");
    }

    function test_index_noSignatureField_isLengthZero() public view {
        assertEq(h.signatureLength(_path(W.len(STATE_ITEM, hex"cafe"))), 0);
    }

    function test_index_signatureLastFieldWins_andEmptyClearsIt() public view {
        assertEq(h.signature(abi.encodePacked(W.signed(hex"01"), W.signed(hex"0203"))), hex"0203");
        assertEq(h.signatureLength(abi.encodePacked(W.signed(hex"01"), W.signed(""))), 0);
    }

    function test_index_pathKinds_andFirstStateItem() public view {
        bytes memory wire = abi.encodePacked(
            _path(W.len(TIMESTAMP, hex"aa")),
            _path(W.len(STATE_ITEM, hex"bb")),
            _path(W.len(HASH, hex"cc")),
            W.signed(hex"01")
        );
        (, uint8[] memory kinds, bytes[] memory contents) = _dump(wire);
        assertEq(kinds.length, 3);
        assertEq(kinds[0], 6);
        assertEq(kinds[1], 4);
        assertEq(kinds[2], 3);
        assertEq(contents[1], hex"bb");
        assertEq(h.firstStateItemPath(wire), 1);
        assertFalse(h.hasStateItemLeaf(wire, 0));
        assertTrue(h.hasStateItemLeaf(wire, 1));
        assertEq(h.stateItemLeaf(wire, 1), hex"bb");
        assertEq(h.stateItemLeaf(wire, 0).length, 0, "no leaf on a timestamp path");
    }

    function test_index_blockItemLeaf_isNotAStateItemLeaf() public view {
        bytes memory wire = _path(W.len(BLOCK_ITEM, hex"aa"));
        assertEq(h.firstStateItemPath(wire), type(uint256).max);
    }

    function test_index_unknownFieldsInsideAPathAreSkipped() public view {
        bytes memory unknownLen = W.len(99, hex"ffff");
        bytes memory unknownVarint = W.varint(98, 0xaaaa);
        bytes memory wire = _path(abi.encodePacked(unknownLen, unknownVarint, W.len(STATE_ITEM, hex"cafe"), unknownLen));
        assertEq(h.pathCount(wire), 1);
        assertEq(h.stateItemLeaf(wire, 0), hex"cafe");
    }

    function test_index_unknownTopLevelLengthField_reverts() public {
        vm.expectRevert(abi.encodeWithSelector(ClprHieroStateProof.StateProofUnknownField.selector, uint64(99)));
        h.indexDump(W.len(99, hex"ffff"));
    }

    function test_index_unknownTopLevelVarintField_reverts() public {
        vm.expectRevert(abi.encodeWithSelector(ClprHieroStateProof.StateProofUnknownField.selector, uint64(98)));
        h.indexDump(W.varint(98, 0xaaaa));
    }

    function test_index_fieldZero_reverts() public {
        vm.expectRevert(abi.encodeWithSelector(ClprHieroStateProof.StateProofUnknownField.selector, uint64(0)));
        h.indexDump(W.len(0, hex"ff"));
    }

    function test_index_knownTopLevelFieldWithWrongWireType_reverts() public {
        vm.expectRevert(
            abi.encodeWithSelector(ClprHieroStateProof.StateProofUnknownField.selector, ClprHieroStateProof.SP_PATHS)
        );
        h.indexDump(W.varint(ClprHieroStateProof.SP_PATHS, 1));
    }

    function test_index_unknownSignatureProofField_reverts() public {
        bytes memory sbp = abi.encodePacked(W.len(1, hex"abcd"), W.varint(98, 0xaaaa));
        vm.expectRevert(abi.encodeWithSelector(ClprHieroStateProof.StateProofUnknownField.selector, uint64(98)));
        h.indexDump(W.len(ClprHieroStateProof.SP_SIGNED_BLOCK_PROOF, sbp));
    }

    function test_index_signatureFieldWithWrongWireType_reverts() public {
        vm.expectRevert(abi.encodeWithSelector(ClprHieroStateProof.StateProofUnknownField.selector, uint64(1)));
        h.indexDump(W.len(ClprHieroStateProof.SP_SIGNED_BLOCK_PROOF, W.varint(1, 42)));
    }

    function test_index_pathCount_hasNoCap() public view {
        assertEq(h.pathCount(_paths(64)), 64);
        assertEq(h.pathCount(_paths(65)), 65);
        assertEq(h.pathCount(_paths(1000)), 1000);
    }

    function test_index_nextPathIndex_uint32MaxAccepted() public view {
        assertEq(h.pathCount(_path(W.varint(ClprHieroStateProof.MP_NEXT_PATH_INDEX, type(uint32).max))), 1);
    }

    /// @dev An omitted `next_path_index` reads as 0, not as the terminator, so a content path then hops to path 0.
    function test_fold_omittedNextPathIndex_hopsToPathZero() public {
        bytes memory wire = _path(W.len(HASH, abi.encodePacked(keccak256("h"))));
        vm.expectRevert(abi.encodeWithSelector(ClprHieroMerkleProof.MerkleProofChainHasContent.selector, uint256(0)));
        h.root(wire, 0);
    }

    // ── Reverts: hand-typed selectors ───────────────────────────────────

    function test_selectorConstants_matchErrors() public pure {
        assertEq(bytes4(Idx.TRUNCATED_INPUT), PB.TruncatedInput.selector);
        assertEq(bytes4(Idx.VARINT_OVERFLOW), PB.VarintOverflow.selector);
        assertEq(bytes4(Idx.PATH_AMBIGUOUS_CONTENT), ClprHieroStateProof.StateProofPathAmbiguousContent.selector);
        assertEq(bytes4(Idx.UINT_DOWNCAST_OVERFLOW), SafeCast.SafeCastOverflowedUintDowncast.selector);
        assertEq(bytes4(Idx.NO_BASE_HASH), ClprHieroMerkleProof.MerkleProofNoBaseHash.selector);
        assertEq(bytes4(Idx.CHAIN_CYCLE), ClprHieroMerkleProof.MerkleProofChainCycle.selector);
        assertEq(bytes4(Idx.CHAIN_OUT_OF_RANGE), ClprHieroMerkleProof.MerkleProofChainOutOfRange.selector);
        assertEq(bytes4(Idx.CHAIN_HAS_CONTENT), ClprHieroMerkleProof.MerkleProofChainHasContent.selector);
        assertEq(bytes4(Idx.BAD_HASH_LENGTH), ClprHieroMerkleProof.MerkleProofBadHashLength.selector);
        assertEq(bytes4(Idx.UNKNOWN_FIELD), ClprHieroStateProof.StateProofUnknownField.selector);
        assertEq(bytes4(Idx.UNSUPPORTED_WIRE_TYPE), ClprHieroStateProof.StateProofUnsupportedWireType.selector);
    }

    function test_index_truncatedTopLevelKey_revertsTruncatedInput() public {
        vm.expectRevert(PB.TruncatedInput.selector);
        h.indexDump(hex"80"); // continuation bit set, nothing follows
    }

    function test_index_topLevelLengthPastBuffer_revertsTruncatedInput() public {
        bytes memory wire = abi.encodePacked(PB.encodeFieldKey(ClprHieroStateProof.SP_PATHS, 2), uint8(5), hex"aabb");
        vm.expectRevert(PB.TruncatedInput.selector);
        h.indexDump(wire);
    }

    /// @dev The nested bound is the enclosing span, not the buffer: the inner length fits in the buffer (a later
    ///      signature field supplies the bytes) but not in the path.
    function test_index_nestedLengthPastEnclosingSpan_revertsTruncatedInput() public {
        bytes memory path = abi.encodePacked(PB.encodeFieldKey(STATE_ITEM, 2), uint8(10));
        bytes memory wire = bytes.concat(_path(path), W.signed(new bytes(32)));
        vm.expectRevert(PB.TruncatedInput.selector);
        h.indexDump(wire);
    }

    function test_index_truncatedLengthInsideSignature_revertsTruncatedInput() public {
        bytes memory sbp = abi.encodePacked(PB.encodeFieldKey(1, 2), uint8(9), hex"01");
        vm.expectRevert(PB.TruncatedInput.selector);
        h.indexDump(W.len(ClprHieroStateProof.SP_SIGNED_BLOCK_PROOF, sbp));
    }

    function test_index_overflowingTopLevelVarint_revertsVarintOverflow() public {
        vm.expectRevert(PB.VarintOverflow.selector);
        h.indexDump(_overflowingVarint());
    }

    function test_index_overflowingVarintInsidePath_revertsVarintOverflow() public {
        bytes memory body =
            abi.encodePacked(PB.encodeFieldKey(ClprHieroStateProof.MP_NEXT_PATH_INDEX, 0), _overflowingVarint());
        vm.expectRevert(PB.VarintOverflow.selector);
        h.indexDump(_path(body));
    }

    function test_index_maxUint64Varint_isNotOverflow() public view {
        bytes memory body = abi.encodePacked(PB.encodeFieldKey(99, 0), PB.encodeVarint(type(uint64).max));
        assertEq(h.pathCount(_path(body)), 1);
    }

    function test_index_nextPathIndex_aboveUint32Reverts() public {
        uint64 tooBig = uint64(type(uint32).max) + 1;
        bytes memory wire = _path(W.varint(ClprHieroStateProof.MP_NEXT_PATH_INDEX, tooBig));
        vm.expectRevert(
            abi.encodeWithSelector(SafeCast.SafeCastOverflowedUintDowncast.selector, uint8(32), uint256(tooBig))
        );
        h.indexDump(wire);
    }

    function test_index_nextPathIndex_maxUint64RevertsWithValue() public {
        bytes memory wire = _path(W.varint(ClprHieroStateProof.MP_NEXT_PATH_INDEX, type(uint64).max));
        vm.expectRevert(
            abi.encodeWithSelector(
                SafeCast.SafeCastOverflowedUintDowncast.selector, uint8(32), uint256(type(uint64).max)
            )
        );
        h.indexDump(wire);
    }

    function test_index_stateItemAndBlockItemLeaf_revertsAmbiguousContent() public {
        bytes memory body = abi.encodePacked(W.len(STATE_ITEM, hex"01"), W.len(BLOCK_ITEM, hex"02"));
        vm.expectRevert(ClprHieroStateProof.StateProofPathAmbiguousContent.selector);
        h.indexDump(_path(body));
    }

    function test_index_explicitHashAndTimestampLeaf_revertsAmbiguousContent() public {
        bytes memory body = abi.encodePacked(W.len(HASH, hex"01"), W.len(TIMESTAMP, hex"02"));
        vm.expectRevert(ClprHieroStateProof.StateProofPathAmbiguousContent.selector);
        h.indexDump(_path(body));
    }

    function test_index_emptyContentFieldDoesNotCountAsContent() public view {
        bytes memory body = abi.encodePacked(W.len(HASH, ""), W.len(STATE_ITEM, hex"01"));
        (, uint8[] memory kinds, bytes[] memory contents) = _dump(_path(body));
        assertEq(kinds[0], 4);
        assertEq(contents[0], hex"01");
    }

    function test_index_repeatedContentField_lastWinsAndIsNotAmbiguous() public view {
        bytes memory body = abi.encodePacked(W.len(STATE_ITEM, hex"01"), W.len(STATE_ITEM, hex"0203"));
        (, uint8[] memory kinds, bytes[] memory contents) = _dump(_path(body));
        assertEq(kinds[0], 4);
        assertEq(contents[0], hex"0203");
    }

    /// @dev A later empty occurrence of a content field clears an earlier one, so the path has no content.
    function test_index_laterEmptyContentField_clearsEarlierOne() public view {
        bytes memory body = abi.encodePacked(W.len(STATE_ITEM, hex"01"), W.len(STATE_ITEM, ""));
        (, uint8[] memory kinds,) = _dump(_path(body));
        assertEq(kinds[0], 0);
    }

    function test_index_unsupportedWireTypeAtTopLevel_revertsUnknownField() public {
        vm.expectRevert(abi.encodeWithSelector(ClprHieroStateProof.StateProofUnknownField.selector, uint64(99)));
        h.indexDump(abi.encodePacked(PB.encodeFieldKey(99, 1), bytes8(0)));
    }

    function test_index_unsupportedWireTypeInSignature_revertsUnknownField() public {
        bytes memory sbp = abi.encodePacked(PB.encodeFieldKey(99, 5), bytes4(0));
        vm.expectRevert(abi.encodeWithSelector(ClprHieroStateProof.StateProofUnknownField.selector, uint64(99)));
        h.indexDump(W.len(ClprHieroStateProof.SP_SIGNED_BLOCK_PROOF, sbp));
    }

    function test_index_unsupportedWireTypeInPath_reverts() public {
        bytes memory body = abi.encodePacked(PB.encodeFieldKey(99, 1), bytes8(0));
        vm.expectRevert(ClprHieroStateProof.StateProofUnsupportedWireType.selector);
        h.indexDump(_path(body));
    }

    // ── Siblings are read only when their path is folded ────────────────

    function test_fold_truncatedVarintInsideSibling_revertsTruncatedInput() public {
        bytes memory sibling = abi.encodePacked(PB.encodeFieldKey(ClprHieroStateProof.SIB_IS_LEFT, 0), hex"80");
        bytes memory wire = _path(
            abi.encodePacked(
                W.len(ClprHieroStateProof.MP_SIBLINGS, sibling),
                W.len(HASH, abi.encodePacked(keccak256("h"))),
                W.varint(2, type(uint32).max)
            )
        );
        assertEq(h.pathCount(wire), 1, "the index does not read siblings");
        vm.expectRevert(PB.TruncatedInput.selector);
        h.root(wire, 0);
    }

    function test_fold_unsupportedWireTypeInSibling_reverts() public {
        bytes memory sibling = abi.encodePacked(PB.encodeFieldKey(99, 1), bytes8(0));
        bytes memory wire = _path(
            abi.encodePacked(
                W.len(ClprHieroStateProof.MP_SIBLINGS, sibling),
                W.len(HASH, abi.encodePacked(keccak256("h"))),
                W.varint(2, type(uint32).max)
            )
        );
        vm.expectRevert(ClprHieroStateProof.StateProofUnsupportedWireType.selector);
        h.root(wire, 0);
    }

    /// @dev A malformed sibling on a path that is never folded does not reject the proof.
    function test_index_malformedSiblingOnUnfoldedPath_isNotRejected() public view {
        bytes memory sibling = abi.encodePacked(PB.encodeFieldKey(99, 1), bytes8(0));
        assertEq(h.pathCount(_path(W.len(ClprHieroStateProof.MP_SIBLINGS, sibling))), 1);
    }

    function test_fold_siblingBoolIsAnyNonZeroVarint() public view {
        bytes memory leaf = hex"cafe01";
        bytes32 hash_ = keccak256("sib");
        bytes memory sibling = abi.encodePacked(
            W.varint(ClprHieroStateProof.SIB_IS_LEFT, 300), W.len(ClprHieroStateProof.SIB_HASH, abi.encodePacked(hash_))
        );
        bytes memory wire = _path(
            abi.encodePacked(
                W.len(ClprHieroStateProof.MP_SIBLINGS, sibling), W.varint(2, type(uint32).max), W.len(STATE_ITEM, leaf)
            )
        );
        assertEq(h.root(wire, 0), ClprHieroMerkleProof.hashInternalNode(hash_, ClprHieroMerkleProof.hashLeaf(leaf)));
    }

    function test_fold_siblingIsLeftOmitted_defaultsToRight() public view {
        bytes memory leaf = hex"cafe01";
        bytes32 hash_ = keccak256("sib");
        bytes memory sibling = W.len(ClprHieroStateProof.SIB_HASH, abi.encodePacked(hash_));
        bytes memory wire = _path(
            abi.encodePacked(
                W.len(ClprHieroStateProof.MP_SIBLINGS, sibling), W.varint(2, type(uint32).max), W.len(STATE_ITEM, leaf)
            )
        );
        assertEq(h.root(wire, 0), ClprHieroMerkleProof.hashInternalNode(ClprHieroMerkleProof.hashLeaf(leaf), hash_));
    }

    /// @dev Sibling count has no cap: 200 siblings fold to the reference root.
    function test_fold_manySiblings_matchReference() public view {
        bytes memory leaf = hex"cafe01";
        bytes memory siblings;
        bytes32 acc = ClprHieroMerkleProof.hashLeaf(leaf);
        for (uint256 i = 0; i < 200; i++) {
            bytes32 sib = keccak256(abi.encode(i));
            bool isLeft = i % 2 == 0;
            siblings = bytes.concat(siblings, W.sibling(isLeft, abi.encodePacked(sib)));
            acc = isLeft
                ? ClprHieroMerkleProof.hashInternalNode(sib, acc)
                : ClprHieroMerkleProof.hashInternalNode(acc, sib);
        }
        bytes memory wire = _path(abi.encodePacked(siblings, W.varint(2, type(uint32).max), W.len(STATE_ITEM, leaf)));
        assertEq(h.root(wire, 0), acc);
    }

    // ── Differential fuzz: Yul index vs Solidity reference ──────────────

    function testFuzz_index_matchesReference_arbitraryBytes(bytes memory wire) public view {
        _assertSameOutcome(wire);
    }

    /// @dev Builds a mostly-valid proof from `seed`, then optionally truncates it and corrupts one byte, so the
    ///      fuzzer reaches the deep paths (ambiguity, nested bounds) that random bytes never would.
    function testFuzz_index_matchesReference_structured(
        uint256 seed,
        uint8 pathCount,
        uint8 siblingCount,
        uint8 cut,
        uint16 flipIndex,
        uint8 flipMask
    ) public view {
        bytes memory wire = _structuredProof(seed, uint256(pathCount) % 72, uint256(siblingCount) % 72);
        _mutate(wire, cut, flipIndex, flipMask);
        _assertSameOutcome(wire);
    }

    // ── Differential fuzz: Yul index vs the memory-based decoder ─────────

    /// @dev Where the memory-based decoder (`MemoryStateProof.decode`) accepts a proof and the index does too, both
    ///      read the same signature, content kinds and content bytes. The index may reject what the memory decoder
    ///      accepts (it rejects wire types other than 0 and 2), and accept what it rejects (it reads siblings only on
    ///      fold).
    /// forge-config: default.fuzz.runs = 2000
    /// forge-config: test.fuzz.runs = 2000
    function testFuzz_index_matchesMemoryDecoder_structured(
        uint256 seed,
        uint8 pathCount,
        uint8 siblingCount,
        uint8 cut,
        uint16 flipIndex,
        uint8 flipMask
    ) public view {
        // Few paths and every other run unmutated: each path's generator faults compound, and a proof either decoder
        // rejects compares nothing.
        bytes memory wire = _structuredProof(seed, uint256(pathCount) % 6 + 1, uint256(siblingCount) % 40);
        if (cut % 2 == 1) _mutate(wire, cut, flipIndex, flipMask);
        (bool okMemory, bytes memory dataMemory) =
            address(memoryDecoder).staticcall(abi.encodeCall(memoryDecoder.memoryDump, (wire)));
        (bool okIndex, bytes memory dataIndex) = address(h).staticcall(abi.encodeCall(h.indexDump, (wire)));
        if (okMemory && okIndex) assertEq(dataIndex, dataMemory, "index and memory decoder read different proofs");
    }

    /// @dev On a proof the memory decoder accepts, every root the index folds is one the memory fold also reaches;
    ///      the index additionally rejects siblings that are not 32 bytes.
    /// forge-config: default.fuzz.runs = 2000
    /// forge-config: test.fuzz.runs = 2000
    function testFuzz_fold_matchesMemoryDecoder_structured(
        uint256 seed,
        uint8 pathCount,
        uint8 start,
        uint8 mutation,
        uint16 flipIndex,
        uint8 flipMask
    ) public view {
        uint256 count = uint256(pathCount) % 8 + 1;
        bytes memory wire = _structuredChain(seed, count);
        if (mutation % 4 == 2) _mutate(wire, 0, flipIndex, flipMask);
        if (mutation % 4 == 3) _mutate(wire, mutation, flipIndex, flipMask);
        uint256 from = start < 192 ? 0 : uint256(start) % (count + 1);

        (bool okDecode,) = address(memoryDecoder).staticcall(abi.encodeCall(memoryDecoder.memoryDump, (wire)));
        if (!okDecode) return;
        (bool okMemory, bytes memory dataMemory) =
            address(memoryDecoder).staticcall(abi.encodeCall(memoryDecoder.memoryRoot, (wire, from)));
        (bool okIndex, bytes memory dataIndex) = address(h).staticcall(abi.encodeCall(h.root, (wire, from)));
        if (okIndex) {
            assertTrue(okMemory, "index folds a path the memory fold rejects");
            assertEq(dataIndex, dataMemory, "index and memory fold reach different roots");
        }
    }

    /// @dev Builds a chain from `seed` in which path 0 carries content and each path hops to the next, with
    ///      per-path deviations (stray content, a hop that is random, omitted, terminating or out of range,
    ///      unary, left, right and bad-length siblings) so valid roots and every `fold` revert are both reached.
    ///      `start` is 0 three times in four, since only path 0 is sure to carry a base hash. Half the runs are
    ///      left unmutated: a truncated proof mostly fails framing in `index` and never reaches `fold`.
    function testFuzz_fold_matchesReference_structured(
        uint256 seed,
        uint8 pathCount,
        uint8 start,
        uint8 mutation,
        uint16 flipIndex,
        uint8 flipMask
    ) public view {
        uint256 count = uint256(pathCount) % 8 + 1;
        bytes memory wire = _structuredChain(seed, count);
        if (mutation % 4 == 2) _mutate(wire, 0, flipIndex, flipMask);
        if (mutation % 4 == 3) _mutate(wire, mutation, flipIndex, flipMask);
        _assertSameRoot(wire, start < 192 ? 0 : uint256(start) % (count + 1));
    }

    /// @dev Folding several start paths on one index gives, for each, the root or revert of folding it alone on a
    ///      fresh index, whatever the order, with repeats, over leaves that share spine paths.
    function testFuzz_fold_sharedIndex_matchesFreshIndex(
        uint256 seed,
        uint8 leafCount,
        uint8 spineCount,
        uint8 mutation,
        uint16 flipIndex,
        uint8 flipMask
    ) public view {
        uint256 leaves = uint256(leafCount) % 6 + 1;
        uint256 spines = uint256(spineCount) % 5;
        bytes memory wire = _structuredForest(seed, leaves, spines);
        if (mutation % 8 == 7) _mutate(wire, 0, flipIndex, flipMask);

        uint256[] memory starts = new uint256[](uint256(mutation) % 6 + 2);
        for (uint256 k = 0; k < starts.length; k++) {
            uint256 r = uint256(keccak256(abi.encode(seed, "start", k)));
            // Mostly leaves (repeats included); sometimes a spine path or an index past the end.
            starts[k] = r % 8 == 0 ? r % (leaves + spines + 1) : r % leaves;
        }
        _assertSharedMatchesFresh(wire, starts);
    }

    /// @dev A start path folded a second time on the same index costs a small fraction of the first fold.
    function test_fold_sameStartTwice_secondIsCached() public view {
        bytes memory wire = _structuredForest(7, 2, 3);
        (uint256 firstGas, uint256 secondGas) = h.foldGas(wire, 0, 0);
        assertEq(h.roots(wire, _pair(0, 0))[1], h.root(wire, 0));
        assertLt(secondGas * 4, firstGas, "second fold not served from the index");
    }

    /// @dev A leaf that joins a spine another leaf already folded through, carrying a different hash, gets the root
    ///      of its own hash, not the cached one.
    function test_fold_differentLeafIntoFoldedSpine_getsItsOwnRoot() public view {
        bytes memory spine = W.sibling(false, abi.encodePacked(keccak256("spine")));
        bytes memory wire = bytes.concat(
            _path(W.pathBody("", 2, STATE_ITEM, hex"0a01")),
            _path(W.pathBody("", 2, STATE_ITEM, hex"0a02")),
            _path(W.pathBody(spine, W.TERMINATOR, 0, ""))
        );
        bytes32[] memory shared = h.roots(wire, _pair(0, 1));
        assertEq(shared[0], h.root(wire, 0));
        assertEq(shared[1], h.root(wire, 1));
        assertTrue(shared[0] != shared[1], "distinct leaves through one spine must not share a root");
    }

    function _pair(uint256 a, uint256 b) internal pure returns (uint256[] memory out) {
        out = new uint256[](2);
        out[0] = a;
        out[1] = b;
    }

    function _assertSharedMatchesFresh(bytes memory wire, uint256[] memory starts) internal view {
        bytes32[] memory expected = new bytes32[](starts.length);
        bool expectOk = true;
        bytes memory expectedRevert;
        for (uint256 k = 0; k < starts.length; k++) {
            (bool ok, bytes memory data) = address(h).staticcall(abi.encodeCall(h.root, (wire, starts[k])));
            if (!ok) {
                expectOk = false;
                expectedRevert = data;
                break;
            }
            expected[k] = abi.decode(data, (bytes32));
        }
        (bool okShared, bytes memory dataShared) = address(h).staticcall(abi.encodeCall(h.roots, (wire, starts)));
        assertEq(okShared, expectOk, "shared vs fresh success disagree");
        assertEq(dataShared, expectOk ? abi.encode(expected) : expectedRevert, "shared vs fresh result disagree");
    }

    /// @dev `leaves` state-item paths (indices `0 .. leaves-1`), then `spines` content-free paths chained in order
    ///      to a terminator. Each leaf hops into a random spine path or terminates. Occasional deviations (a spine
    ///      hop backwards or out of range, a bad-length sibling) reach the `fold` reverts.
    function _structuredForest(uint256 seed, uint256 leaves, uint256 spines) internal pure returns (bytes memory out) {
        for (uint256 i = 0; i < leaves; i++) {
            uint256 r = uint256(keccak256(abi.encode(seed, "leaf", i)));
            // casting to 'uint64' is safe because path indices here are below 16.
            // forge-lint: disable-next-line(unsafe-typecast)
            uint64 next = spines == 0 || r % 4 == 0 ? W.TERMINATOR : uint64(leaves + (r >> 8) % spines);
            out = bytes.concat(out, _path(W.pathBody(_forestSiblings(r, r % 3), next, STATE_ITEM, abi.encode(r))));
        }
        for (uint256 k = 0; k < spines; k++) {
            uint256 r = uint256(keccak256(abi.encode(seed, "spine", k)));
            // casting to 'uint64' is safe because path indices here are below 16.
            // forge-lint: disable-next-line(unsafe-typecast)
            uint64 next = k + 1 < spines ? uint64(leaves + k + 1) : W.TERMINATOR;
            // casting to 'uint64' is safe because path indices here are below 16.
            // forge-lint: disable-next-line(unsafe-typecast)
            if (r % 32 == 0) next = uint64(leaves + (r >> 8) % (k + 1));
            // casting to 'uint64' is safe because path indices here are below 16.
            // forge-lint: disable-next-line(unsafe-typecast)
            if (r % 32 == 1) next = uint64(leaves + spines + 3);
            out = bytes.concat(out, _path(W.pathBody(_forestSiblings(r, r % 3 + 1), next, 0, "")));
        }
    }

    function _forestSiblings(uint256 r, uint256 n) internal pure returns (bytes memory out) {
        for (uint256 j = 0; j < n; j++) {
            uint256 s = uint256(keccak256(abi.encode(r, j)));
            if (s % 64 == 0) out = bytes.concat(out, W.sibling(false, abi.encodePacked(bytes31(bytes32(s)))));
            else if (s % 8 == 0) out = bytes.concat(out, W.sibling(false, ""));
            else out = bytes.concat(out, W.sibling(s % 2 == 0, abi.encodePacked(bytes32(s))));
        }
    }

    /// @dev Truncates `wire` to `cut / 256` of its length (0 keeps it whole), then XORs one byte with `flipMask`.
    function _mutate(bytes memory wire, uint8 cut, uint16 flipIndex, uint8 flipMask) internal pure {
        if (cut != 0 && wire.length > 0) {
            uint256 newLength = (wire.length * cut) / 256;
            assembly ("memory-safe") {
                mstore(wire, newLength)
            }
        }
        if (flipMask != 0 && wire.length > 0) wire[flipIndex % wire.length] ^= bytes1(flipMask);
    }

    function _assertSameOutcome(bytes memory wire) internal view {
        (bool okDut, bytes memory dataDut) = address(h).staticcall(abi.encodeCall(h.indexDump, (wire)));
        (bool okRef, bytes memory dataRef) = address(this).staticcall(abi.encodeCall(this.ref, (wire)));
        assertEq(okDut, okRef, "success/revert disagree");
        assertEq(dataDut, dataRef, "return or revert data disagree");
    }

    function _assertSameRoot(bytes memory wire, uint256 start) internal view {
        (bool okDut, bytes memory dataDut) = address(h).staticcall(abi.encodeCall(h.root, (wire, start)));
        (bool okRef, bytes memory dataRef) = address(this).staticcall(abi.encodeCall(this.refRoot, (wire, start)));
        assertEq(okDut, okRef, "fold success/revert disagree");
        assertEq(dataDut, dataRef, "fold return or revert data disagree");
    }

    function _structuredChain(uint256 seed, uint256 count) internal pure returns (bytes memory out) {
        for (uint256 i = 0; i < count; i++) {
            uint256 h_ = uint256(keccak256(abi.encode(seed, i)));
            bytes memory body;
            for (uint256 j = 0; j < h_ % 5; j++) {
                body = bytes.concat(body, _structuredSibling(uint256(keccak256(abi.encode(h_, j)))));
            }
            uint256 next = i + 1 == count ? W.TERMINATOR : i + 1;
            uint256 hop = (h_ >> 8) % 16;
            if (hop == 0) next = (h_ >> 16) % count;
            if (hop == 2) next = W.TERMINATOR;
            if (hop == 3) next = count;
            // hop == 1 omits the field, which reads as a hop to path 0.
            // casting to 'uint64' is safe because `next` is at most `count` or the uint32 terminator.
            // forge-lint: disable-next-line(unsafe-typecast)
            if (hop != 1) body = bytes.concat(body, W.varint(ClprHieroStateProof.MP_NEXT_PATH_INDEX, uint64(next)));
            if (i == 0 || (h_ >> 24) % 6 == 0) body = bytes.concat(body, _structuredContent(h_ >> 32));
            out = bytes.concat(out, _path(body));
        }
    }

    function _structuredSibling(uint256 r) internal pure returns (bytes memory) {
        uint256 hashKind = r % 32;
        bytes memory hash_;
        if (hashKind >= 8) hash_ = abi.encodePacked(bytes32(r));
        else if (hashKind == 2) hash_ = abi.encodePacked(bytes31(bytes32(r)));
        // hashKind in {0, 1, 3..7} leaves `hash_` empty: a unary climb.
        bytes memory node = W.len(ClprHieroStateProof.SIB_HASH, hash_);
        uint256 leftKind = (r >> 8) % 4; // 0 omitted, 1 false, 2 true, 3 a non-1 truthy varint
        // casting to 'uint64' is safe because the value is at most 7.
        // forge-lint: disable-next-line(unsafe-typecast)
        if (leftKind != 0) {
            node =
                bytes.concat(W.varint(ClprHieroStateProof.SIB_IS_LEFT, uint64(leftKind == 3 ? 7 : leftKind - 1)), node);
        }
        if ((r >> 16) % 16 == 0) node = bytes.concat(node, W.len(9, hex"ff")); // unknown field
        return W.len(ClprHieroStateProof.MP_SIBLINGS, node);
    }

    function _structuredContent(uint256 r) internal pure returns (bytes memory) {
        uint256 kind = r % 4;
        if (kind == 0) {
            return W.len(
                HASH,
                (r >> 8) % 16 == 0 ? abi.encodePacked(bytes31(bytes32(r))) : abi.encodePacked(keccak256(abi.encode(r)))
            );
        }
        bytes memory leaf =
            abi.encodePacked(keccak256(abi.encode(r, 0)), keccak256(abi.encode(r, 1)), keccak256(abi.encode(r, 2)));
        uint256 leafLength = (r >> 8) % 70;
        assembly ("memory-safe") {
            mstore(leaf, leafLength)
        }
        return W.len(kind == 1 ? STATE_ITEM : kind == 2 ? BLOCK_ITEM : TIMESTAMP, leaf);
    }

    function _structuredProof(uint256 seed, uint256 pathCount, uint256 siblingCount)
        internal
        pure
        returns (bytes memory out)
    {
        for (uint256 i = 0; i < pathCount; i++) {
            uint256 h_ = uint256(keccak256(abi.encode(seed, i)));
            out = bytes.concat(out, _path(_structuredPathBody(h_, i == 0 ? siblingCount : h_ % 3)));
            if (h_ % 7 == 0) out = bytes.concat(out, W.len(99, abi.encodePacked(h_))); // unknown LEN field
            // casting to 'uint64' is safe because the unknown field's value is arbitrary filler.
            // forge-lint: disable-next-line(unsafe-typecast)
            if (h_ % 11 == 0) out = bytes.concat(out, W.varint(98, uint64(h_))); // unknown varint field
        }
        if (seed % 2 == 0) out = bytes.concat(out, W.signed(abi.encodePacked(seed)));
    }

    function _structuredPathBody(uint256 h_, uint256 siblingCount) internal pure returns (bytes memory body) {
        for (uint256 j = 0; j < siblingCount; j++) {
            body = bytes.concat(body, W.sibling((h_ >> j) & 1 == 1, abi.encodePacked(h_, j)));
        }
        uint256 kind = (h_ >> 8) % 5;
        if (kind == 1) body = bytes.concat(body, W.len(HASH, abi.encodePacked(h_)));
        if (kind == 2) body = bytes.concat(body, W.len(STATE_ITEM, abi.encodePacked(h_)));
        if (kind == 3) body = bytes.concat(body, W.len(BLOCK_ITEM, abi.encodePacked(h_)));
        if (kind == 4) body = bytes.concat(body, W.len(TIMESTAMP, abi.encodePacked(h_)));
        if ((h_ >> 16) % 13 == 0) body = bytes.concat(body, W.len(STATE_ITEM, hex"ee")); // may be ambiguous
        if ((h_ >> 20) % 17 == 0) body = bytes.concat(body, W.len(STATE_ITEM, "")); // may clear the content
        uint256 idxKind = (h_ >> 24) % 9;
        if (idxKind < 6) {
            // casting to 'uint64' is safe because the value is masked to 32 bits.
            // forge-lint: disable-next-line(unsafe-typecast)
            uint64 nextIndex = uint64(h_ >> 32) & type(uint32).max;
            body = bytes.concat(body, W.varint(ClprHieroStateProof.MP_NEXT_PATH_INDEX, nextIndex));
        }
        if (idxKind == 6) {
            body = bytes.concat(body, W.varint(ClprHieroStateProof.MP_NEXT_PATH_INDEX, uint64(type(uint32).max) + 1));
        }
    }

    // ── Reference: Solidity, bounded `ClprProtobufHelpers` readers ──────

    function ref(bytes memory wire)
        external
        pure
        returns (bytes memory sig, uint8[] memory kinds, bytes[] memory contents)
    {
        uint256 end = wire.length;
        kinds = new uint8[](end / 2);
        contents = new bytes[](end / 2);
        uint256 n;
        uint256 pos;
        while (pos < end) {
            uint64 field;
            uint8 wireType;
            (field, wireType, pos) = PB.decodeFieldKey(wire, pos, end);
            if (
                wireType != 2
                    || (field != ClprHieroStateProof.SP_PATHS && field != ClprHieroStateProof.SP_SIGNED_BLOCK_PROOF)
            ) {
                revert ClprHieroStateProof.StateProofUnknownField(field);
            }
            uint256 start;
            uint256 length;
            (start, length, pos) = PB.decodeLengthDelimitedSpan(wire, pos, end);
            if (field == ClprHieroStateProof.SP_PATHS) {
                (kinds[n], contents[n]) = _refPath(wire, start, start + length);
                n++;
            } else {
                sig = _refSignature(wire, start, start + length);
            }
        }
        assembly ("memory-safe") {
            mstore(kinds, n)
            mstore(contents, n)
        }
    }

    function _refSignature(bytes memory wire, uint256 pos, uint256 end) internal pure returns (bytes memory sig) {
        while (pos < end) {
            uint64 field;
            uint8 wireType;
            (field, wireType, pos) = PB.decodeFieldKey(wire, pos, end);
            if (wireType != 2 || field != ClprHieroStateProof.SBP_BLOCK_SIGNATURE) {
                revert ClprHieroStateProof.StateProofUnknownField(field);
            }
            uint256 start;
            uint256 length;
            (start, length, pos) = PB.decodeLengthDelimitedSpan(wire, pos, end);
            sig = PB.copyBytes(wire, start, length);
        }
    }

    /// @dev Siblings are skipped by length, as the index does; only the content fields and `next_path_index` matter.
    function _refPath(bytes memory wire, uint256 pos, uint256 end)
        internal
        pure
        returns (uint8 kind, bytes memory content)
    {
        bytes[4] memory last;
        while (pos < end) {
            uint64 field;
            uint8 wireType;
            (field, wireType, pos) = PB.decodeFieldKey(wire, pos, end);
            if (wireType == 0) {
                uint64 value;
                (value, pos) = PB.decodeVarint(wire, pos, end);
                if (field == ClprHieroStateProof.MP_NEXT_PATH_INDEX) SafeCast.toUint32(value);
            } else if (wireType == 2) {
                uint256 start;
                uint256 length;
                (start, length, pos) = PB.decodeLengthDelimitedSpan(wire, pos, end);
                if (field >= ClprHieroStateProof.MP_HASH && field <= ClprHieroStateProof.MP_TIMESTAMP_LEAF) {
                    last[field - ClprHieroStateProof.MP_HASH] = PB.copyBytes(wire, start, length);
                }
            } else {
                revert ClprHieroStateProof.StateProofUnsupportedWireType();
            }
        }
        uint256 populated;
        for (uint256 i = 0; i < 4; i++) {
            if (last[i].length != 0) {
                populated++;
                // casting to 'uint8' is safe because i < 4.
                // forge-lint: disable-next-line(unsafe-typecast)
                kind = uint8(ClprHieroStateProof.MP_HASH + i);
                content = last[i];
            }
        }
        if (populated > 1) revert ClprHieroStateProof.StateProofPathAmbiguousContent();
    }

    /// @dev Reference for `ClprHieroMerkleProof.computeChainedRoot`, in the same check order as the Yul `fold`. Framing
    ///      errors come from `this.ref`, which rethrows them verbatim.
    function refRoot(bytes memory wire, uint256 start) external view returns (bytes32 acc) {
        (, uint8[] memory kinds, bytes[] memory contents) = this.ref(wire);
        uint256[] memory spans = _refPathSpans(wire, kinds.length);
        uint256 count = kinds.length;
        if (start >= count) revert ClprHieroMerkleProof.MerkleProofStartIndexOutOfRange(start);

        if (kinds[start] == 0) revert ClprHieroMerkleProof.MerkleProofNoBaseHash();
        (bytes32[] memory sibs, uint8[] memory sibKinds, uint256 next) =
            _refSiblings(wire, spans[2 * start], spans[2 * start + 1]);
        if (kinds[start] == HASH) {
            if (contents[start].length != 32) {
                revert ClprHieroMerkleProof.MerkleProofBadHashLength(contents[start].length);
            }
            acc = bytes32(contents[start]);
        } else {
            acc = ClprHieroMerkleProof.hashLeaf(contents[start]);
        }
        acc = _refApply(acc, sibs, sibKinds);

        uint256 hops;
        while (next != W.TERMINATOR) {
            hops++;
            if (hops > count) revert ClprHieroMerkleProof.MerkleProofChainCycle();
            if (next >= count) revert ClprHieroMerkleProof.MerkleProofChainOutOfRange(next);
            if (kinds[next] != 0) revert ClprHieroMerkleProof.MerkleProofChainHasContent(next);
            uint256 i = next;
            (sibs, sibKinds, next) = _refSiblings(wire, spans[2 * i], spans[2 * i + 1]);
            acc = _refApply(acc, sibs, sibKinds);
        }
    }

    /// @dev `[start, end)` of each top-level path body; framing was already validated by `ref`.
    function _refPathSpans(bytes memory wire, uint256 count) internal pure returns (uint256[] memory spans) {
        spans = new uint256[](2 * count);
        uint256 n;
        uint256 pos;
        while (pos < wire.length) {
            uint64 field;
            uint8 wireType;
            (field, wireType, pos) = PB.decodeFieldKey(wire, pos, wire.length);
            if (wireType == 2) {
                uint256 start;
                uint256 length;
                (start, length, pos) = PB.decodeLengthDelimitedSpan(wire, pos, wire.length);
                if (field == ClprHieroStateProof.SP_PATHS) {
                    spans[2 * n] = start;
                    spans[2 * n + 1] = start + length;
                    n++;
                }
            } else {
                pos = PB.skipField(wire, pos, wireType, wire.length);
            }
        }
    }

    /// @dev Decodes a path's siblings in wire order. `sibKinds`: 0 unary, 1 sibling on the right, 2 on the left.
    ///      An omitted `next_path_index` reads as 0, the proto3 default.
    function _refSiblings(bytes memory wire, uint256 pos, uint256 end)
        internal
        pure
        returns (bytes32[] memory sibs, uint8[] memory sibKinds, uint256 next)
    {
        sibs = new bytes32[](end - pos);
        sibKinds = new uint8[](end - pos);
        uint256 n;
        while (pos < end) {
            uint64 field;
            uint8 wireType;
            (field, wireType, pos) = PB.decodeFieldKey(wire, pos, end);
            if (wireType == 0) {
                uint64 value;
                (value, pos) = PB.decodeVarint(wire, pos, end);
                if (field == ClprHieroStateProof.MP_NEXT_PATH_INDEX) next = value;
            } else {
                uint256 start;
                uint256 length;
                (start, length, pos) = PB.decodeLengthDelimitedSpan(wire, pos, end);
                if (field == ClprHieroStateProof.MP_SIBLINGS) {
                    (sibs[n], sibKinds[n]) = _refSibling(wire, start, start + length);
                    n++;
                }
            }
        }
        assembly ("memory-safe") {
            mstore(sibs, n)
            mstore(sibKinds, n)
        }
    }

    function _refSibling(bytes memory wire, uint256 pos, uint256 end)
        internal
        pure
        returns (bytes32 hash_, uint8 kind)
    {
        bool isLeft;
        uint256 hashLength;
        while (pos < end) {
            uint64 field;
            uint8 wireType;
            (field, wireType, pos) = PB.decodeFieldKey(wire, pos, end);
            if (wireType == 0) {
                uint64 value;
                (value, pos) = PB.decodeVarint(wire, pos, end);
                if (field == ClprHieroStateProof.SIB_IS_LEFT) isLeft = value != 0;
            } else if (wireType == 2) {
                uint256 start;
                uint256 length;
                (start, length, pos) = PB.decodeLengthDelimitedSpan(wire, pos, end);
                if (field == ClprHieroStateProof.SIB_HASH) {
                    hashLength = length;
                    hash_ = length == 0 ? bytes32(0) : bytes32(PB.copyBytes(wire, start, length));
                }
            } else {
                revert ClprHieroStateProof.StateProofUnsupportedWireType();
            }
        }
        if (hashLength != 0 && hashLength != 32) revert ClprHieroMerkleProof.MerkleProofBadHashLength(hashLength);
        if (hashLength != 0) kind = isLeft ? 2 : 1;
    }

    function _refApply(bytes32 acc, bytes32[] memory sibs, uint8[] memory sibKinds) internal pure returns (bytes32) {
        for (uint256 k = 0; k < sibs.length; k++) {
            if (sibKinds[k] == 0) acc = sha256(abi.encodePacked(bytes1(0x01), acc));
            else if (sibKinds[k] == 2) acc = ClprHieroMerkleProof.hashInternalNode(sibs[k], acc);
            else acc = ClprHieroMerkleProof.hashInternalNode(acc, sibs[k]);
        }
        return acc;
    }
}
