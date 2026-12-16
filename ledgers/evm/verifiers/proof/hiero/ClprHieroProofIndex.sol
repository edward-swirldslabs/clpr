// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

/// @title ClprHieroProofIndex
/// @notice Yul scanner behind `ClprHieroStateProof.index`: records where each `MerklePath` of a `StateProof` sits in
///         calldata, folds a path to its Merkle root straight from calldata, and copies a leaf or the block
///         signature out on demand.
/// @dev Memory layout of `StateProofIndex`: `sigStart`, `sigLength`, then a `uint256[]` with two
///      words per path. Word 0 is `kind << 248 | start << 128 | end`, the path's span as absolute calldata
///      offsets, where `kind` is the number of the populated content field (3 hash, 4 state item, 5 block item,
///      6 timestamp) or 0. `start` is read back with a 64-bit mask, which calldata offsets always fit, because
///      `kind` sits above it after the shift. Word 1 is `contentStart << 128 | contentLength`. Offsets are
///      absolute calldata positions, so an index is only valid inside the call frame that built it.
library ClprHieroProofIndex {
    // Selectors of the errors the Yul below raises.
    uint32 internal constant TRUNCATED_INPUT = 0xb5177299; // ClprProtobufHelpers.TruncatedInput()
    uint32 internal constant VARINT_OVERFLOW = 0x7f7ea7be; // ClprProtobufHelpers.VarintOverflow()
    uint32 internal constant PATH_AMBIGUOUS_CONTENT = 0xe57744b8; // ClprHieroStateProof.StateProofPathAmbiguousContent()
    uint32 internal constant UINT_DOWNCAST_OVERFLOW = 0x6dfcc650; // SafeCast.SafeCastOverflowedUintDowncast(uint8,uint256)
    uint32 internal constant NO_BASE_HASH = 0x15a8239e; // ClprHieroMerkleProof.MerkleProofNoBaseHash()
    uint32 internal constant CHAIN_CYCLE = 0xa4e48c3a; // ClprHieroMerkleProof.MerkleProofChainCycle()
    uint32 internal constant CHAIN_OUT_OF_RANGE = 0x768d7529; // ClprHieroMerkleProof.MerkleProofChainOutOfRange(uint256)
    uint32 internal constant CHAIN_HAS_CONTENT = 0x4e605b0b; // ClprHieroMerkleProof.MerkleProofChainHasContent(uint256)
    uint32 internal constant BAD_HASH_LENGTH = 0x98f6c14d; // ClprHieroMerkleProof.MerkleProofBadHashLength(uint256)
    uint32 internal constant UNKNOWN_FIELD = 0x6379c87a; // ClprHieroStateProof.StateProofUnknownField(uint64)
    uint32 internal constant UNSUPPORTED_WIRE_TYPE = 0xbe84aaf0; // ClprHieroStateProof.StateProofUnsupportedWireType()

    /// @notice Where the paths and the block signature of a `StateProof` sit in calldata.
    /// @dev Built by `build`; only valid inside the call frame that built it. `paths` holds two words per path,
    ///      laid out as described on this library. `foldedStart` and `foldedRoot` record the first path `fold`
    ///      walks on this index and its root (zero until then), so folding that path again costs no walk: the
    ///      verifier folds its base path once to derive the signed root and again when it consumes that leaf.
    struct StateProofIndex {
        uint256 sigStart;
        uint256 sigLength;
        uint256[] paths;
        uint256 foldedStart;
        bytes32 foldedRoot;
    }

    /// @notice Number of `MerklePath`s indexed.
    function pathCount(StateProofIndex memory proof) internal pure returns (uint256) {
        return proof.paths.length / 2;
    }

    /// @notice Index the paths and the block signature of a `StateProof` wire message.
    /// @dev Validates the framing of the top level and of each path (varints, lengths, wire types), that
    ///      `next_path_index` fits `uint32`, and that a path populates at most one content field. Reverts
    ///      `StateProofUnknownField` for any `StateProof` or `TssSignedBlockProof` field other than the known
    ///      length-delimited ones. A path's siblings are not read here, so a malformed sibling surfaces only when
    ///      its path is folded. Memory grows with the path count, which is bounded by `wire.length`.
    /// @param wire Raw protobuf bytes of a `StateProof` message, in calldata.
    /// @return proof The index, with `sigLength == 0` when no signature field carries bytes.
    function build(bytes calldata wire) internal pure returns (StateProofIndex memory proof) {
        assembly ("memory-safe") {
            function revertSelector(sel) {
                mstore(0, shl(224, sel))
                revert(0, 4)
            }

            function readVarint(pos, end) -> v, p {
                let shift := 0
                for {} 1 {} {
                    if iszero(lt(pos, end)) { revertSelector(TRUNCATED_INPUT) }
                    let b := byte(0, calldataload(pos))
                    if and(eq(shift, 63), gt(b, 1)) { revertSelector(VARINT_OVERFLOW) }
                    v := or(v, shl(shift, and(b, 0x7f)))
                    pos := add(pos, 1)
                    if lt(b, 0x80) { break }
                    shift := add(shift, 7)
                }
                p := pos
            }

            function readSpan(pos, end) -> start, len, p {
                len, start := readVarint(pos, end)
                if gt(len, sub(end, start)) { revertSelector(TRUNCATED_INPUT) }
                p := add(start, len)
            }

            function revertUnknownField(f) {
                mstore(0, shl(224, UNKNOWN_FIELD))
                mstore(4, f)
                revert(0, 0x24)
            }

            // MerklePath { SiblingNode[] siblings = 1; uint32 next_path_index = 2;
            //              oneof content { bytes hash = 3; bytes state_item_leaf = 4;
            //                              bytes block_item_leaf = 5; bytes timestamp_leaf = 6; } }
            // The last occurrence of each content field wins and an empty one counts as absent. `tbl` is eight
            // words of scratch: start and length for each of fields 3 to 6.
            function scanPath(ps, pe, tbl) -> kind, cs, cl {
                for { let k := 0 } lt(k, 8) { k := add(k, 1) } { mstore(add(tbl, shl(5, k)), 0) }
                for { let pos := ps } lt(pos, pe) {} {
                    let key
                    key, pos := readVarint(pos, pe)
                    let f := shr(3, key)
                    switch and(key, 7)
                    case 0 {
                        let v
                        v, pos := readVarint(pos, pe)
                        if and(eq(f, 2), gt(v, 0xffffffff)) {
                            let m := mload(0x40)
                            mstore(m, shl(224, UINT_DOWNCAST_OVERFLOW))
                            mstore(add(m, 0x04), 32)
                            mstore(add(m, 0x24), v)
                            revert(m, 0x44)
                        }
                    }
                    case 2 {
                        let s, l
                        s, l, pos := readSpan(pos, pe)
                        if and(gt(f, 2), lt(f, 7)) {
                            let slot := add(tbl, shl(6, sub(f, 3)))
                            mstore(slot, s)
                            mstore(add(slot, 0x20), l)
                        }
                    }
                    default { revertSelector(UNSUPPORTED_WIRE_TYPE) }
                }
                let populated := 0
                for { let f := 3 } lt(f, 7) { f := add(f, 1) } {
                    let slot := add(tbl, shl(6, sub(f, 3)))
                    if mload(add(slot, 0x20)) {
                        populated := add(populated, 1)
                        kind := f
                        cs := mload(slot)
                        cl := mload(add(slot, 0x20))
                    }
                }
                if gt(populated, 1) { revertSelector(PATH_AMBIGUOUS_CONTENT) }
            }

            let base := wire.offset
            let end := add(base, wire.length)
            let arr := mload(0x40)
            let n := 0
            let sigStart := 0
            let sigLen := 0
            for { let pos := base } lt(pos, end) {} {
                let key
                key, pos := readVarint(pos, end)
                // StateProof { MerklePath paths = 1; TssSignedBlockProof signed_block_proof = 2; }
                if iszero(and(eq(and(key, 7), 2), lt(sub(shr(3, key), 1), 2))) {
                    revertUnknownField(shr(3, key))
                }
                {
                    let s, l
                    s, l, pos := readSpan(pos, end)
                    switch shr(3, key)
                    case 1 {
                        let slot := add(arr, add(0x20, shl(6, n)))
                        let kind, cs, cl := scanPath(s, pos, add(slot, 0x40))
                        mstore(slot, or(or(shl(248, kind), shl(128, s)), pos))
                        mstore(add(slot, 0x20), or(shl(128, cs), cl))
                        n := add(n, 1)
                    }
                    case 2 {
                        // TssSignedBlockProof { bytes block_signature = 1; }
                        sigStart := 0
                        sigLen := 0
                        for { let ip := s } lt(ip, pos) {} {
                            let k
                            k, ip := readVarint(ip, pos)
                            if iszero(and(eq(and(k, 7), 2), eq(shr(3, k), 1))) {
                                revertUnknownField(shr(3, k))
                            }
                            let s2, l2
                            s2, l2, ip := readSpan(ip, pos)
                            sigStart := s2
                            sigLen := l2
                        }
                    }
                }
            }

            mstore(arr, shl(1, n))
            mstore(0x40, add(arr, add(0x20, shl(6, n))))
            proof := mload(0x40)
            mstore(0x40, add(proof, 0xa0))
            mstore(proof, sigStart)
            mstore(add(proof, 0x20), sigLen)
            mstore(add(proof, 0x40), arr)
            // Memory past the paths array held `scanPath` scratch, so the memo is cleared explicitly.
            mstore(add(proof, 0x60), 0)
            mstore(add(proof, 0x80), 0)
        }
    }

    /// @notice Fold path `start` and the paths it chains to through `next_path_index` into a Merkle root, reading
    ///         siblings and the leaf straight from calldata.
    /// @dev The start path supplies the base hash: its `hash` as is, or `sha256(0x00 || leaf)` of its leaf. Each
    ///      hop target must carry no content. A sibling is either empty (unary climb) or 32 bytes.
    ///      `start` is not range-checked; `ClprHieroMerkleProof.computeChainedRoot` checks it.
    ///      Records the first path folded on `proof`, and returns its recorded root when asked for it again.
    ///      Reverts `MerkleProofNoBaseHash`, `MerkleProofBadHashLength`,
    ///      `MerkleProofChainCycle`, `MerkleProofChainOutOfRange`, `MerkleProofChainHasContent`, and the protobuf
    ///      truncation, varint and wire-type errors for a malformed sibling.
    function fold(StateProofIndex memory proof, uint256 start) internal view returns (bytes32 root) {
        if (start == proof.foldedStart && proof.foldedRoot != 0) return proof.foldedRoot;
        root = _walk(proof.paths, start);
        if (proof.foldedRoot == 0) {
            proof.foldedStart = start;
            proof.foldedRoot = root;
        }
    }

    function _walk(uint256[] memory paths, uint256 start) private view returns (bytes32 root) {
        assembly ("memory-safe") {
            function revertSelector(sel) {
                mstore(0, shl(224, sel))
                revert(0, 4)
            }

            function revertSelectorWord(sel, v) {
                mstore(0, shl(224, sel))
                mstore(4, v)
                revert(0, 0x24)
            }

            function readVarint(pos, end) -> v, p {
                let shift := 0
                for {} 1 {} {
                    if iszero(lt(pos, end)) { revertSelector(TRUNCATED_INPUT) }
                    let b := byte(0, calldataload(pos))
                    if and(eq(shift, 63), gt(b, 1)) { revertSelector(VARINT_OVERFLOW) }
                    v := or(v, shl(shift, and(b, 0x7f)))
                    pos := add(pos, 1)
                    if lt(b, 0x80) { break }
                    shift := add(shift, 7)
                }
                p := pos
            }

            function readSpan(pos, end) -> s, len, p {
                len, s := readVarint(pos, end)
                if gt(len, sub(end, s)) { revertSelector(TRUNCATED_INPUT) }
                p := add(s, len)
            }

            function sha(ptr, len) -> h {
                if iszero(staticcall(gas(), 2, ptr, len, 0, 0x20)) { revert(0, 0) }
                h := mload(0)
            }

            // SiblingNode { bool is_left = 1; bytes hash = 2; }
            function readSibling(s, l) -> isl, hs, hl {
                let ip := s
                let ie := add(s, l)
                for {} lt(ip, ie) {} {
                    let k
                    k, ip := readVarint(ip, ie)
                    switch and(k, 7)
                    case 0 {
                        let v
                        v, ip := readVarint(ip, ie)
                        if eq(shr(3, k), 1) { isl := iszero(iszero(v)) }
                    }
                    case 2 {
                        let s2, l2
                        s2, l2, ip := readSpan(ip, ie)
                        if eq(shr(3, k), 2) {
                            hs := s2
                            hl := l2
                        }
                    }
                    default { revertSelector(UNSUPPORTED_WIRE_TYPE) }
                }
                if and(gt(hl, 0), iszero(eq(hl, 32))) { revertSelectorWord(BAD_HASH_LENGTH, hl) }
            }

            // Reads a path's siblings into the table at `buf` (one word each: hash offset | hash length << 64 |
            // is_left << 128) and returns their count and the path's `next_path_index`.
            function scanSiblings(pos, pe, buf) -> nsib, next {
                for {} lt(pos, pe) {} {
                    let key
                    key, pos := readVarint(pos, pe)
                    let f := shr(3, key)
                    switch and(key, 7)
                    case 0 {
                        let v
                        v, pos := readVarint(pos, pe)
                        if eq(f, 2) { next := v }
                    }
                    case 2 {
                        let s, l
                        s, l, pos := readSpan(pos, pe)
                        if eq(f, 1) {
                            let isl, hs, hl := readSibling(s, l)
                            mstore(add(buf, shl(5, nsib)), or(or(hs, shl(64, hl)), shl(128, isl)))
                            nsib := add(nsib, 1)
                        }
                    }
                    default { revertSelector(UNSUPPORTED_WIRE_TYPE) }
                }
            }

            // Combines `acc` with the `nsib` siblings in the table at `buf`, bottom to top.
            function applySiblings(buf, nsib, acc) -> out {
                out := acc
                let hb := add(buf, shl(5, nsib))
                for { let k := 0 } lt(k, nsib) { k := add(k, 1) } {
                    let e := mload(add(buf, shl(5, k)))
                    switch and(shr(64, e), 0xffffffffffffffff)
                    case 0 {
                        mstore8(hb, 1)
                        mstore(add(hb, 1), out)
                        out := sha(hb, 33)
                    }
                    default {
                        mstore8(hb, 2)
                        let sib := calldataload(and(e, 0xffffffffffffffff))
                        switch shr(128, e)
                        case 1 {
                            mstore(add(hb, 1), sib)
                            mstore(add(hb, 33), out)
                        }
                        default {
                            mstore(add(hb, 1), out)
                            mstore(add(hb, 33), sib)
                        }
                        out := sha(hb, 65)
                    }
                }
            }

            // Folds path `i` into `acc`; the start path supplies its own base hash instead.
            function foldOne(paths_, i, buf, acc, isStart) -> out, next {
                let ent := add(paths_, add(0x20, shl(6, i)))
                let span := mload(ent)
                let kind := shr(248, span)
                switch isStart
                case 1 { if iszero(kind) { revertSelector(NO_BASE_HASH) } }
                default { if kind { revertSelectorWord(CHAIN_HAS_CONTENT, i) } }

                let nsib
                nsib, next :=
                    scanSiblings(
                    and(shr(128, span), 0xffffffffffffffff),
                    and(span, 0xffffffffffffffffffffffffffffffff),
                    buf
                )
                out := acc
                if isStart {
                    let content := mload(add(ent, 0x20))
                    let cs := shr(128, content)
                    let cl := and(content, 0xffffffffffffffffffffffffffffffff)
                    switch kind
                    case 3 {
                        if iszero(eq(cl, 32)) { revertSelectorWord(BAD_HASH_LENGTH, cl) }
                        out := calldataload(cs)
                    }
                    default {
                        let hb := add(buf, shl(5, nsib))
                        mstore8(hb, 0)
                        calldatacopy(add(hb, 1), cs, cl)
                        out := sha(hb, add(cl, 1))
                    }
                }
                out := applySiblings(buf, nsib, out)
            }

            let count := shr(1, mload(paths))
            let buf := mload(0x40)
            let acc, next := foldOne(paths, start, buf, 0, 1)
            let hops := 0
            for {} iszero(eq(next, 0xffffffff)) {} {
                hops := add(hops, 1)
                if gt(hops, count) { revertSelector(CHAIN_CYCLE) }
                if iszero(lt(next, count)) { revertSelectorWord(CHAIN_OUT_OF_RANGE, next) }
                acc, next := foldOne(paths, next, buf, acc, 0)
            }
            root := acc
        }
    }

    /// @notice Copy path `i`'s content bytes (its leaf, or its `hash`) out of calldata.
    /// @dev Empty when the path populates no content field.
    function copyContent(StateProofIndex memory proof, uint256 i) internal pure returns (bytes memory out) {
        uint256[] memory paths = proof.paths;
        assembly ("memory-safe") {
            let content := mload(add(paths, add(0x40, shl(6, i))))
            let cs := shr(128, content)
            let cl := and(content, 0xffffffffffffffffffffffffffffffff)
            switch cl
            case 0 { out := 0x60 }
            default {
                out := mload(0x40)
                let rounded := and(add(cl, 31), not(31))
                mstore(add(add(out, 0x20), sub(rounded, 0x20)), 0)
                mstore(out, cl)
                calldatacopy(add(out, 0x20), cs, cl)
                mstore(0x40, add(add(out, 0x20), rounded))
            }
        }
    }

    /// @notice Copy the block signature out of calldata.
    function copySignature(StateProofIndex memory proof) internal pure returns (bytes memory out) {
        uint256 sigStart = proof.sigStart;
        uint256 sigLength = proof.sigLength;
        assembly ("memory-safe") {
            switch sigLength
            case 0 { out := 0x60 }
            default {
                out := mload(0x40)
                let rounded := and(add(sigLength, 31), not(31))
                mstore(add(add(out, 0x20), sub(rounded, 0x20)), 0)
                mstore(out, sigLength)
                calldatacopy(add(out, 0x20), sigStart, sigLength)
                mstore(0x40, add(add(out, 0x20), rounded))
            }
        }
    }
}
