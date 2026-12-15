// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {Test} from "forge-std/Test.sol";
import {ClprHieroProofCodec} from "@hiero-ledger/clpr/libraries/proof/hiero/ClprHieroProofCodec.sol";

contract ClprHieroProofCodecTest is Test {
    // Envelope wire tags: field 1 varint (version), field 2 bytes (state proof),
    // field 3 bytes (provenance).
    bytes1 internal constant VERSION_TAG = 0x08;
    bytes1 internal constant STATE_PROOF_TAG = 0x12;
    bytes1 internal constant PROVENANCE_TAG = 0x1a;
    bytes1 internal constant WITNESS_TAG = 0x22;

    // ── decode: accepted envelopes ──────────────────────────────────────

    function test_decode_stateProof() public view {
        (bytes memory stateProof, bytes memory chain, bytes memory witness) = this.callDecode(hex"0801120101");
        assertEq(stateProof, hex"01");
        assertEq(chain.length, 0);
        assertEq(witness.length, 0);
    }

    function test_decode_stateProofWithChain() public view {
        (bytes memory stateProof, bytes memory chain, bytes memory witness) = this.callDecode(hex"08011201011a020203");
        assertEq(stateProof, hex"01");
        assertEq(chain, hex"0203");
        assertEq(witness.length, 0);
    }

    function test_decode_multiByteLength() public view {
        bytes memory value = new bytes(300);
        value[299] = 0xff;
        (bytes memory stateProof,,) = this.callDecode(_envelope(STATE_PROOF_TAG, value));
        assertEq(stateProof, value);
    }

    function testFuzz_decode_roundTrip(bytes calldata value, bytes calldata chainValue) public view {
        vm.assume(value.length > 0);
        bytes memory wire = _envelope(STATE_PROOF_TAG, value);
        if (chainValue.length > 0) wire = bytes.concat(wire, _field(PROVENANCE_TAG, chainValue));
        (bytes memory stateProof, bytes memory chain, bytes memory witness) = this.callDecode(wire);
        assertEq(stateProof, value);
        assertEq(chain, chainValue);
        assertEq(witness.length, 0);
    }

    // ── decode: rejected envelopes ──────────────────────────────────────

    function test_decode_revertsOnShortWire() public {
        vm.expectRevert(ClprHieroProofCodec.MalformedHieroProof.selector);
        this.callDecode(hex"080112");
    }

    function test_decode_revertsOnMissingVersion() public {
        vm.expectRevert(ClprHieroProofCodec.MalformedHieroProof.selector);
        this.callDecode(hex"12020101");
    }

    function test_decode_revertsOnUnsupportedVersion() public {
        bytes[3] memory wires = [bytes(hex"0800120101"), hex"0802120101", hex"08800112020101"];
        for (uint256 i; i < wires.length; ++i) {
            vm.expectRevert(ClprHieroProofCodec.UnsupportedHieroProofVersion.selector);
            this.callDecode(wires[i]);
        }
    }

    function test_decode_revertsOnNonMinimalVersion() public {
        vm.expectRevert(ClprHieroProofCodec.MalformedHieroProof.selector);
        this.callDecode(hex"088100120101");
    }

    function test_decode_revertsOnMissingPayload() public {
        vm.expectRevert(ClprHieroProofCodec.MalformedHieroProof.selector);
        this.callDecode(hex"08010000");
    }

    function test_decode_revertsOnUnknownPayloadField() public {
        vm.expectRevert(ClprHieroProofCodec.MalformedHieroProof.selector);
        this.callDecode(hex"0801220101");
    }

    function test_decode_revertsOnEmptyPayload() public {
        bytes[2] memory wires = [bytes(hex"08011200"), hex"08011201011a00"];
        for (uint256 i; i < wires.length; ++i) {
            vm.expectRevert(ClprHieroProofCodec.MalformedHieroProof.selector);
            this.callDecode(wires[i]);
        }
    }

    function test_decode_revertsOnLengthPastEnd() public {
        vm.expectRevert(ClprHieroProofCodec.MalformedHieroProof.selector);
        this.callDecode(hex"0801120201");
    }

    function test_decode_revertsOnTruncatedLength() public {
        vm.expectRevert(ClprHieroProofCodec.MalformedHieroProof.selector);
        this.callDecode(hex"08011280");
    }

    function test_decode_revertsOnNonMinimalLength() public {
        vm.expectRevert(ClprHieroProofCodec.MalformedHieroProof.selector);
        this.callDecode(hex"080112810001");
    }

    function test_decode_revertsOnOversizedLength() public {
        // Fifth varint byte above 0x0f overflows uint32.
        vm.expectRevert(ClprHieroProofCodec.MalformedHieroProof.selector);
        this.callDecode(hex"080112ffffffff10");
    }

    function test_decode_revertsOnSixByteLength() public {
        vm.expectRevert(ClprHieroProofCodec.MalformedHieroProof.selector);
        this.callDecode(hex"080112ffffffff8f01");
    }

    function test_decode_revertsOnDuplicatePayload() public {
        vm.expectRevert(ClprHieroProofCodec.MalformedHieroProof.selector);
        this.callDecode(hex"0801120101120101");
    }

    function test_decode_revertsOnChainOnly() public {
        vm.expectRevert(ClprHieroProofCodec.MalformedHieroProof.selector);
        this.callDecode(hex"08011a020203");
    }

    function test_decode_revertsOnChainBeforeStateProof() public {
        vm.expectRevert(ClprHieroProofCodec.MalformedHieroProof.selector);
        this.callDecode(hex"08011a0101120101");
    }

    function test_decode_revertsOnDuplicateChain() public {
        vm.expectRevert(ClprHieroProofCodec.MalformedHieroProof.selector);
        this.callDecode(hex"08011201011a01021a0103");
    }

    function test_decode_revertsOnBytesAfterChain() public {
        vm.expectRevert(ClprHieroProofCodec.MalformedHieroProof.selector);
        this.callDecode(hex"08011201011a010200");
    }

    function testFuzz_decode_revertsOnTrailingBytes(bytes calldata value, bytes calldata trailer) public {
        // A trailer opening with the chain tag can itself be a valid optional chain field.
        vm.assume(value.length > 0 && trailer.length > 0 && trailer[0] != PROVENANCE_TAG);
        vm.expectRevert(ClprHieroProofCodec.MalformedHieroProof.selector);
        this.callDecode(bytes.concat(_envelope(STATE_PROOF_TAG, value), trailer));
    }

    // ── decode: the witness form {1,3,4} ────────────────────────────────

    /// @dev `callDecode` through a low-level call: the witness form must decode to an empty state proof, the
    ///      chain and the witness.
    function _decodeWitnessForm(bytes memory wire)
        internal
        view
        returns (bytes memory stateProof, bytes memory chain, bytes memory witness)
    {
        (bool ok, bytes memory ret) = address(this).staticcall(abi.encodeCall(this.callDecode, (wire)));
        assertTrue(ok, "witness form rejected");
        return abi.decode(ret, (bytes, bytes, bytes));
    }

    function test_decode_witnessForm() public view {
        (bytes memory stateProof, bytes memory chain, bytes memory witness) =
            _decodeWitnessForm(hex"08011a02020322030a01aa");
        assertEq(stateProof.length, 0);
        assertEq(chain, hex"0203");
        assertEq(witness, hex"0a01aa");
    }

    function testFuzz_decode_witnessForm_roundTrip(bytes calldata chainValue, bytes calldata witnessValue) public view {
        vm.assume(chainValue.length > 0 && witnessValue.length > 0);
        bytes memory wire =
            bytes.concat(VERSION_TAG, hex"01", _field(PROVENANCE_TAG, chainValue), _field(WITNESS_TAG, witnessValue));
        (bytes memory stateProof, bytes memory chain, bytes memory witness) = _decodeWitnessForm(wire);
        assertEq(stateProof.length, 0);
        assertEq(chain, chainValue);
        assertEq(witness, witnessValue);
    }

    /// @dev Shapes outside `{1,2}`, `{1,2,3}`, `{1,3,4}`. The strict decoder already rejects all of these; the
    ///      cases pin that the witness form does not loosen it.
    function test_decode_revertsOnInvalidWitnessShapes() public {
        bytes[8] memory wires = [
            bytes(hex"08011201012203aaaaaa"), // {1,2,4}
            hex"08011201011a01022203aaaaaa", // {1,2,3,4}
            hex"080122030a01aa1a0102", // {1,4,3}
            hex"08011a010222030a01aa2203aaaaaa", // {1,3,4,4}
            hex"08011a010222030a01aa00", // {1,3,4} then a trailing byte
            hex"08011a01022200", // empty witness
            hex"08011a002203aaaaaa", // empty chain
            hex"08021a010222030a01aa" // version 2
        ];
        for (uint256 i; i < wires.length; ++i) {
            vm.expectRevert();
            this.callDecode(wires[i]);
        }
    }

    function test_decode_revertsOnWitnessWithoutChain() public {
        vm.expectRevert(ClprHieroProofCodec.MalformedHieroProof.selector);
        this.callDecode(hex"080122030a01aa");
    }

    // ── witnessFields ───────────────────────────────────────────────────

    function test_witnessFields_readsTimestampSiblingSignature() public view {
        bytes memory ts = hex"0880c3c6d5061001";
        bytes32 sib = keccak256("sibling");
        bytes memory sig = _filled(1248, 0xab);
        (bytes memory timestamp, bytes32 sibling, bytes memory signature) =
            this.callWitnessFields(_witness(ts, abi.encodePacked(sib), sig));
        assertEq(timestamp, ts);
        assertEq(sibling, sib);
        assertEq(signature, sig);
    }

    function test_witnessFields_timestampLengthBounds() public view {
        bytes memory sib = abi.encodePacked(keccak256("sibling"));
        bytes memory sig = _filled(1248, 0xab);
        (bytes memory one,,) = this.callWitnessFields(_witness(hex"08", sib, sig));
        assertEq(one.length, 1);
        (bytes memory sixteen,,) = this.callWitnessFields(_witness(_filled(16, 0x01), sib, sig));
        assertEq(sixteen.length, 16);
    }

    function test_witnessFields_revertsOnWrongLengths() public {
        bytes memory ts = hex"0880c3c6d5061001";
        bytes memory sib = abi.encodePacked(keccak256("sibling"));
        bytes memory sig = _filled(1248, 0xab);
        bytes[6] memory witnesses = [
            _witnessRaw(_field(0x0a, ""), sib, sig), // empty timestamp
            _witness(_filled(17, 0x01), sib, sig), // timestamp over 16 bytes
            _witness(ts, _filled(31, 0x01), sig), // sibling short
            _witness(ts, _filled(33, 0x01), sig), // sibling long
            _witness(ts, sib, _filled(1247, 0xab)), // signature short
            _witness(ts, sib, _filled(1249, 0xab)) // signature long
        ];
        for (uint256 i; i < witnesses.length; ++i) {
            vm.expectRevert(ClprHieroProofCodec.MalformedHieroProof.selector);
            this.callWitnessFields(witnesses[i]);
        }
    }

    function test_witnessFields_revertsOnBadStructure() public {
        bytes memory ts = _field(0x0a, hex"0880c3c6d5061001");
        bytes memory sib = _field(0x12, abi.encodePacked(keccak256("sibling")));
        bytes memory sig = _field(0x1a, _filled(1248, 0xab));
        bytes[9] memory witnesses = [
            bytes.concat(sib, sig), // timestamp missing
            bytes.concat(ts, sig), // sibling missing
            bytes.concat(ts, sib), // signature missing
            bytes.concat(sib, ts, sig), // out of order
            bytes.concat(ts, sig, sib), // out of order
            bytes.concat(ts, ts, sib, sig), // repeated field
            bytes.concat(ts, sib, sig, sig), // repeated field after the end
            bytes.concat(ts, sib, sig, hex"00"), // trailing byte
            bytes.concat(ts, sib, sig, hex"2201aa") // unknown field 4
        ];
        for (uint256 i; i < witnesses.length; ++i) {
            vm.expectRevert(ClprHieroProofCodec.MalformedHieroProof.selector);
            this.callWitnessFields(witnesses[i]);
        }
    }

    function test_witnessFields_revertsOnEmpty() public {
        vm.expectRevert(ClprHieroProofCodec.MalformedHieroProof.selector);
        this.callWitnessFields("");
    }

    // ── witnessTime ─────────────────────────────────────────────────────

    function test_witnessTime_ordersSecondsThenNanos() public view {
        assertEq(this.callWitnessTime(hex"0880f7c4d5061001"), (uint256(1_790_000_000) << 32) | 1);
        assertEq(this.callWitnessTime(hex"0880f7c4d506"), uint256(1_790_000_000) << 32, "nanos absent");
        assertEq(this.callWitnessTime(hex"1005"), 5, "seconds absent");
        assertEq(this.callWitnessTime(""), 0, "both absent");
        assertEq(this.callWitnessTime(hex"10ff93ebdc03"), 999_999_999, "largest nanos");
        assertEq(
            this.callWitnessTime(hex"08ffffffffffffffff7f"), uint256(type(uint64).max >> 1) << 32, "int64 max seconds"
        );
        assertLt(this.callWitnessTime(hex"0801"), this.callWitnessTime(hex"08021000"), "a later second wins");
    }

    function test_witnessTime_revertsOnNonCanonical() public {
        bytes[9] memory timestamps = [
            bytes(hex"10010801"), // nanos before seconds
            hex"0801" // repeated seconds
            hex"0802",
            hex"080110011001", // repeated nanos
            hex"08ffffffffffffffffff01", // negative seconds (ten-byte varint)
            hex"108094ebdc03", // nanos = 10^9
            hex"088000", // non-minimal varint
            hex"0880", // truncated varint
            hex"080100", // trailing byte
            hex"1801" // unknown field 3
        ];
        for (uint256 i; i < timestamps.length; ++i) {
            vm.expectRevert(ClprHieroProofCodec.MalformedHieroProof.selector);
            this.callWitnessTime(timestamps[i]);
        }
    }

    // ── field ───────────────────────────────────────────────────────────

    function test_field_readsValueAndEnd() public view {
        (bytes memory value, uint256 end) = this.callField(hex"ff0a02abcd0a00", 1, 0x0a);
        assertEq(value, hex"abcd");
        assertEq(end, 5);
    }

    function test_field_allowsEmptyValue() public view {
        (bytes memory value, uint256 end) = this.callField(hex"0a00", 0, 0x0a);
        assertEq(value.length, 0);
        assertEq(end, 2);
    }

    function test_field_revertsOnTagMismatch() public {
        vm.expectRevert(ClprHieroProofCodec.MalformedHieroProof.selector);
        this.callField(hex"1201ab", 0, 0x0a);
    }

    function test_field_revertsAtEndOfWire() public {
        vm.expectRevert(ClprHieroProofCodec.MalformedHieroProof.selector);
        this.callField(hex"0a01ab", 3, 0x0a);
    }

    // ── chainHead / chainLink ───────────────────────────────────────────

    function test_chainHead_readsKeyAndLinksStart() public view {
        (bytes memory head, uint256 linksStart) = this.callChainHead(hex"0a02aabb120400010101");
        assertEq(head, hex"aabb");
        assertEq(linksStart, 4);
    }

    function test_chainHead_revertsOnWrongTag() public {
        vm.expectRevert(ClprHieroProofCodec.MalformedHieroProof.selector);
        this.callChainHead(hex"1202aabb");
    }

    function test_chainLink_readsKeySigAndEnd() public view {
        (bytes memory next, bytes memory sig, uint256 end) = this.callChainLink(hex"0a01aa12060a01bb1201cc", 3);
        assertEq(next, hex"bb");
        assertEq(sig, hex"cc");
        assertEq(end, 11);
    }

    function test_chainLink_revertsOnBytesAfterSignature() public {
        vm.expectRevert(ClprHieroProofCodec.MalformedHieroProof.selector);
        this.callChainLink(hex"12070a01bb1201cc00", 0);
    }

    function test_chainLink_revertsOnMissingSignature() public {
        vm.expectRevert(ClprHieroProofCodec.MalformedHieroProof.selector);
        this.callChainLink(hex"12030a01bb", 0);
    }

    function test_chainLink_revertsOnSwappedFields() public {
        vm.expectRevert(ClprHieroProofCodec.MalformedHieroProof.selector);
        this.callChainLink(hex"12061201cc0a01bb", 0);
    }

    function test_chainLink_revertsOnWrongLinkTag() public {
        vm.expectRevert(ClprHieroProofCodec.MalformedHieroProof.selector);
        this.callChainLink(hex"0a060a01bb1201cc", 0);
    }

    // ── External wrappers so the library reads calldata ─────────────────

    function callDecode(bytes calldata wire)
        external
        pure
        returns (bytes memory stateProof, bytes memory chain, bytes memory witness)
    {
        return ClprHieroProofCodec.decode(wire);
    }

    function callWitnessFields(bytes calldata witness)
        external
        pure
        returns (bytes memory timestamp, bytes32 sibling, bytes memory signature)
    {
        return ClprHieroProofCodec.witnessFields(witness);
    }

    function callWitnessTime(bytes calldata timestamp) external pure returns (uint256) {
        return ClprHieroProofCodec.witnessTime(timestamp);
    }

    function callField(bytes calldata wire, uint256 pos, bytes1 tag)
        external
        pure
        returns (bytes memory value, uint256 end)
    {
        return ClprHieroProofCodec.field(wire, pos, tag);
    }

    function callChainHead(bytes calldata chain) external pure returns (bytes memory head, uint256 linksStart) {
        return ClprHieroProofCodec.chainHead(chain);
    }

    function callChainLink(bytes calldata chain, uint256 pos)
        external
        pure
        returns (bytes memory next, bytes memory sig, uint256 end)
    {
        return ClprHieroProofCodec.chainLink(chain, pos);
    }

    // ── Helpers ─────────────────────────────────────────────────────────

    function _witness(bytes memory ts, bytes memory sibling, bytes memory sig) internal pure returns (bytes memory) {
        return _witnessRaw(_field(0x0a, ts), sibling, sig);
    }

    function _witnessRaw(bytes memory tsField, bytes memory sibling, bytes memory sig)
        internal
        pure
        returns (bytes memory)
    {
        return bytes.concat(tsField, _field(0x12, sibling), _field(0x1a, sig));
    }

    function _filled(uint256 length, bytes1 b) internal pure returns (bytes memory out) {
        out = new bytes(length);
        for (uint256 i; i < length; ++i) {
            out[i] = b;
        }
    }

    function _envelope(bytes1 tag, bytes memory value) internal pure returns (bytes memory) {
        return bytes.concat(VERSION_TAG, hex"01", _field(tag, value));
    }

    function _field(bytes1 tag, bytes memory value) internal pure returns (bytes memory) {
        return bytes.concat(tag, _varint(value.length), value);
    }

    function _varint(uint256 v) internal pure returns (bytes memory out) {
        while (v >= 0x80) {
            // forge-lint: disable-next-line(unsafe-typecast)
            out = bytes.concat(out, bytes1(uint8(v & 0x7f) | 0x80));
            v >>= 7;
        }
        // forge-lint: disable-next-line(unsafe-typecast)
        out = bytes.concat(out, bytes1(uint8(v)));
    }
}
