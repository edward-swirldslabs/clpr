// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {Test} from "forge-std/Test.sol";
import {ClprHieroMerkleProof} from "@hiero-ledger/clpr/verifiers/proof/hiero/ClprHieroMerkleProof.sol";
import {ClprHieroStateProof} from "@hiero-ledger/clpr/verifiers/proof/hiero/ClprHieroStateProof.sol";
import {HieroProofHarness} from "@test/helpers/HieroProofHarness.sol";
import {HieroProofWire as W} from "@test/helpers/HieroProofWire.sol";

/// @notice `ClprHieroMerkleProof.computeChainedRoot` folds paths straight from calldata. Revert paths are Yul with
///         hand-typed selectors, so each one is pinned here; fold values are checked against a Solidity reference
///         built from the public hash helpers.
contract ClprHieroMerkleProofTest is Test {
    HieroProofHarness internal h;

    uint64 internal constant HASH = ClprHieroStateProof.MP_HASH;
    uint64 internal constant STATE_ITEM = ClprHieroStateProof.MP_STATE_ITEM_LEAF;
    uint64 internal constant BLOCK_ITEM = ClprHieroStateProof.MP_BLOCK_ITEM_LEAF;
    uint64 internal constant TIMESTAMP = ClprHieroStateProof.MP_TIMESTAMP_LEAF;
    uint64 internal constant END = W.TERMINATOR;

    bytes32 internal constant H1 = keccak256("sibling-1");
    bytes32 internal constant H2 = keccak256("sibling-2");
    bytes32 internal constant H3 = keccak256("sibling-3");

    function setUp() public {
        h = new HieroProofHarness();
    }

    // ── Wire helpers ────────────────────────────────────────────────────

    function _proof(bytes memory paths) internal pure returns (bytes memory) {
        return W.stateProof(paths, hex"aa");
    }

    function _leafPath(bytes memory siblings, uint64 next, uint64 field, bytes memory content)
        internal
        pure
        returns (bytes memory)
    {
        return W.path(W.pathBody(siblings, next, field, content));
    }

    function _one(uint64 field, bytes memory content) internal pure returns (bytes memory) {
        return _proof(_leafPath("", END, field, content));
    }

    // ── Reverts ─────────────────────────────────────────────────────────

    function test_chainedRoot_revertsOnStartIndexOutOfRange() public {
        vm.expectRevert(
            abi.encodeWithSelector(ClprHieroMerkleProof.MerkleProofStartIndexOutOfRange.selector, uint256(5))
        );
        h.root(_one(HASH, abi.encodePacked(H1)), 5);
    }

    function test_chainedRoot_revertsOnNextPathOutOfRange() public {
        bytes memory wire = _proof(_leafPath("", 99, HASH, abi.encodePacked(H1)));
        vm.expectRevert(abi.encodeWithSelector(ClprHieroMerkleProof.MerkleProofChainOutOfRange.selector, uint256(99)));
        h.root(wire, 0);
    }

    /// @dev p1 and p2 point at each other and carry no content, so only the hop guard stops the walk.
    function test_chainedRoot_revertsOnCycle() public {
        bytes memory wire = _proof(
            abi.encodePacked(
                _leafPath("", 1, HASH, abi.encodePacked(H1)), _leafPath("", 2, HASH, ""), _leafPath("", 1, HASH, "")
            )
        );
        vm.expectRevert(ClprHieroMerkleProof.MerkleProofChainCycle.selector);
        h.root(wire, 0);
    }

    function test_chainedRoot_revertsOnIntermediateContent() public {
        bytes memory wire = _proof(
            abi.encodePacked(
                _leafPath("", 1, HASH, abi.encodePacked(H1)), _leafPath("", END, HASH, abi.encodePacked(H2))
            )
        );
        vm.expectRevert(abi.encodeWithSelector(ClprHieroMerkleProof.MerkleProofChainHasContent.selector, uint256(1)));
        h.root(wire, 0);
    }

    function test_chainedRoot_reverts_emptyPathContent() public {
        vm.expectRevert(ClprHieroMerkleProof.MerkleProofNoBaseHash.selector);
        h.root(_proof(_leafPath("", END, HASH, "")), 0);
    }

    function test_chainedRoot_revertsOnShortExplicitHash() public {
        vm.expectRevert(abi.encodeWithSelector(ClprHieroMerkleProof.MerkleProofBadHashLength.selector, uint256(1)));
        h.root(_one(HASH, hex"00"), 0);
    }

    function test_chainedRoot_revertsOnOddSiblingLength() public {
        bytes memory wire = _proof(_leafPath(W.sibling(false, hex"010203"), END, HASH, abi.encodePacked(H1)));
        vm.expectRevert(abi.encodeWithSelector(ClprHieroMerkleProof.MerkleProofBadHashLength.selector, uint256(3)));
        h.root(wire, 0);
    }

    // ── Fold values ─────────────────────────────────────────────────────

    function test_chainedRoot_explicitHash_isReturnedAsIs() public view {
        assertEq(h.root(_one(HASH, abi.encodePacked(H1)), 0), H1);
    }

    function test_chainedRoot_leafKinds_areLeafHashed() public view {
        bytes memory leaf = hex"cafe01";
        bytes32 want = ClprHieroMerkleProof.hashLeaf(leaf);
        assertEq(h.root(_one(STATE_ITEM, leaf), 0), want, "state item leaf");
        assertEq(h.root(_one(BLOCK_ITEM, leaf), 0), want, "block item leaf");
        assertEq(h.root(_one(TIMESTAMP, leaf), 0), want, "timestamp leaf");
    }

    function test_chainedRoot_siblingOrder_followsIsLeft() public view {
        bytes memory leaf = hex"cafe01";
        bytes32 base = ClprHieroMerkleProof.hashLeaf(leaf);

        bytes memory right = _proof(_leafPath(W.sibling(false, abi.encodePacked(H1)), END, STATE_ITEM, leaf));
        assertEq(h.root(right, 0), ClprHieroMerkleProof.hashInternalNode(base, H1), "sibling on the right");

        bytes memory left = _proof(_leafPath(W.sibling(true, abi.encodePacked(H1)), END, STATE_ITEM, leaf));
        assertEq(h.root(left, 0), ClprHieroMerkleProof.hashInternalNode(H1, base), "sibling on the left");
    }

    function test_chainedRoot_emptySibling_isUnaryClimb() public view {
        bytes memory leaf = hex"cafe01";
        bytes memory wire = _proof(_leafPath(W.sibling(false, ""), END, STATE_ITEM, leaf));
        assertEq(h.root(wire, 0), sha256(abi.encodePacked(hex"01", ClprHieroMerkleProof.hashLeaf(leaf))));
    }

    /// @dev Siblings fold bottom to top, then the chain continues through a content-free path.
    function test_chainedRoot_followsNextPathIndex() public view {
        bytes memory leaf = hex"cafe01";
        bytes memory siblings0 = abi.encodePacked(W.sibling(false, abi.encodePacked(H1)), W.sibling(true, ""));
        bytes memory siblings1 = abi.encodePacked(W.sibling(true, abi.encodePacked(H2)));
        bytes memory wire =
            _proof(abi.encodePacked(_leafPath(siblings0, 1, STATE_ITEM, leaf), _leafPath(siblings1, END, HASH, "")));

        bytes32 acc = ClprHieroMerkleProof.hashLeaf(leaf);
        acc = ClprHieroMerkleProof.hashInternalNode(acc, H1);
        acc = sha256(abi.encodePacked(hex"01", acc));
        acc = ClprHieroMerkleProof.hashInternalNode(H2, acc);
        assertEq(h.root(wire, 0), acc);
    }

    /// @dev A path with the same leaf and siblings gives the same root from any index, and a path that is
    ///      only an intermediate hop is never a valid start.
    function test_chainedRoot_startsAtAnyContentPath() public view {
        bytes memory wire = _proof(
            abi.encodePacked(
                _leafPath("", END, HASH, abi.encodePacked(H1)),
                _leafPath(W.sibling(false, abi.encodePacked(H2)), END, STATE_ITEM, hex"cafe01")
            )
        );
        assertEq(h.root(wire, 0), H1);
        assertEq(h.root(wire, 1), ClprHieroMerkleProof.hashInternalNode(ClprHieroMerkleProof.hashLeaf(hex"cafe01"), H2));
    }

    /// @dev Differential: random leaf, siblings (including unary) and orientations against the reference fold.
    function testFuzz_chainedRoot_matchesReference(bytes memory leaf, uint256 seed, uint8 count) public view {
        vm.assume(leaf.length > 0);
        uint256 n = count % 20;
        bytes memory siblings;
        bytes32 acc = ClprHieroMerkleProof.hashLeaf(leaf);
        for (uint256 i = 0; i < n; i++) {
            uint256 r = uint256(keccak256(abi.encode(seed, i)));
            bool isLeft = r & 1 == 1;
            if (r & 6 == 0) {
                siblings = bytes.concat(siblings, W.sibling(isLeft, ""));
                acc = sha256(abi.encodePacked(hex"01", acc));
            } else {
                bytes32 sib = bytes32(r >> 8);
                siblings = bytes.concat(siblings, W.sibling(isLeft, abi.encodePacked(sib)));
                acc = isLeft
                    ? ClprHieroMerkleProof.hashInternalNode(sib, acc)
                    : ClprHieroMerkleProof.hashInternalNode(acc, sib);
            }
        }
        assertEq(h.root(_proof(_leafPath(siblings, END, STATE_ITEM, leaf)), 0), acc);
    }

    // ── HashPrefix and the hash helpers ─────────────────────────────────

    /// @dev Each member's value is the prefix byte Hiero hashes with; a reorder would change every root.
    function test_hashPrefix_wireBytes() public pure {
        assertEq(uint8(ClprHieroMerkleProof.HashPrefix.Leaf), 0x00);
        assertEq(uint8(ClprHieroMerkleProof.HashPrefix.SingleChild), 0x01);
        assertEq(uint8(ClprHieroMerkleProof.HashPrefix.InternalNode), 0x02);
    }

    function testFuzz_hashLeaf(bytes memory leaf) public pure {
        assertEq(ClprHieroMerkleProof.hashLeaf(leaf), sha256(abi.encodePacked(hex"00", leaf)));
    }

    function testFuzz_hashInternalNode(bytes32 left, bytes32 right) public pure {
        assertEq(ClprHieroMerkleProof.hashInternalNode(left, right), sha256(abi.encodePacked(hex"02", left, right)));
    }
}
