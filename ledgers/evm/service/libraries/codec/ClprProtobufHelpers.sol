// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

/// @title ClprProtobufHelpers
/// @notice Low-level protobuf wire format primitives for encoding/decoding.
/// @dev Handles varint, field keys, and length-delimited fields per the protobuf3 spec.
///
///      Every read helper fails **closed**: input that runs off the end of the buffer, or
///      that encodes a varint too wide for `uint64`, reverts instead of yielding a
///      zero-padded value and an offset past the end. This matters because callers drive
///      `while (pos < data.length)` loops — a helper that returns a past-the-end offset
///      terminates such a loop as though the message had been fully consumed, so truncated
///      or malformed peer input would otherwise decode "successfully" into partial or
///      attacker-influenced data.
library ClprProtobufHelpers {
    /// @notice Protobuf wire type of a varint-encoded value (integers, bools, enums).
    uint8 internal constant WIRE_TYPE_VARINT = 0;

    /// @notice Protobuf wire type of a length-prefixed value (bytes, strings, embedded messages).
    uint8 internal constant WIRE_TYPE_LEN = 2;

    /// @notice A read ran past the end of the buffer: a length prefix or varint extends
    ///         beyond `data`.
    error TruncatedInput();

    /// @notice A varint carries more than 64 bits of value, so decoding it would silently
    ///         discard the high bits.
    error VarintOverflow();

    error UnsupportedWireType(uint8 wireType);

    /// @notice Encode a uint64 as a protobuf varint.
    function encodeVarint(uint64 value) internal pure returns (bytes memory) {
        if (value == 0) return hex"00";

        // Compute byte count with a single pass so we allocate exactly once.
        uint256 len = 0;
        uint64 tmp = value;
        while (tmp > 0) {
            tmp >>= 7;
            len++;
        }

        bytes memory result = new bytes(len);
        uint64 v = value;
        for (uint256 i = 0; i < len; i++) {
            // casting to 'uint8' is safe because `v & 0x7F` is in [0, 127].
            // forge-lint: disable-next-line(unsafe-typecast)
            uint8 b = uint8(v & 0x7F);
            v >>= 7;
            if (v > 0) b |= 0x80;
            result[i] = bytes1(b);
        }
        return result;
    }

    /// @notice Decode a protobuf varint from bytes at the given offset.
    /// @dev Reverts `TruncatedInput` if the varint runs off the end of `data` (including an
    ///      `offset` at or past the end), and `VarintOverflow` if it does not fit in a
    ///      `uint64`. Non-minimal encodings are accepted, matching the reference protobuf
    ///      implementations. On return `newOffset <= data.length` (`<= end` for the bounded
    ///      overload) always holds, which is what lets the callers below bound-check with an
    ///      underflow-free subtraction.
    function decodeVarint(bytes memory data, uint256 offset) internal pure returns (uint64 value, uint256 newOffset) {
        return decodeVarint(data, offset, data.length);
    }

    /// @notice {decodeVarint} bounded by `end` instead of `data.length`, for reading a
    ///         sub-message in place. Reverts `TruncatedInput` if `end` exceeds `data.length`.
    function decodeVarint(bytes memory data, uint256 offset, uint256 end)
        internal
        pure
        returns (uint64 value, uint256 newOffset)
    {
        if (end > data.length) revert TruncatedInput();
        bytes4 truncated = TruncatedInput.selector;
        bytes4 overflow = VarintOverflow.selector;
        assembly ("memory-safe") {
            let base := add(data, 32)
            let v := 0
            let shift := 0
            for { let pos := offset } 1 {} {
                if iszero(lt(pos, end)) {
                    mstore(0, truncated)
                    revert(0, 4)
                }
                let b := byte(0, mload(add(base, pos)))
                // A 64-bit varint is at most 10 bytes (9 * 7 + 1 bits). On the tenth byte only
                // bit 63 is left, so anything above 0x01 — including the continuation bit,
                // which would imply an eleventh byte — cannot be represented. This also keeps
                // `v` within 64 bits.
                if and(eq(shift, 63), gt(b, 1)) {
                    mstore(0, overflow)
                    revert(0, 4)
                }
                v := or(v, shl(shift, and(b, 0x7f)))
                pos := add(pos, 1)
                if lt(b, 0x80) {
                    newOffset := pos
                    break
                }
                shift := add(shift, 7)
            }
            value := v
        }
    }

    /// @notice Encode a protobuf field key (field_number << 3 | wire_type).
    function encodeFieldKey(uint64 fieldNumber, uint8 wireType) internal pure returns (bytes memory) {
        return encodeVarint((fieldNumber << 3) | uint64(wireType));
    }

    /// @notice Decode a protobuf field key.
    /// @dev Inherits the bounds and overflow checks of {decodeVarint}: a key that runs off
    ///      the end of `data` reverts rather than reporting field 0 / wire type 0.
    function decodeFieldKey(bytes memory data, uint256 offset)
        internal
        pure
        returns (uint64 fieldNumber, uint8 wireType, uint256 newOffset)
    {
        return decodeFieldKey(data, offset, data.length);
    }

    /// @notice {decodeFieldKey} bounded by `end` instead of `data.length`. Reverts
    ///         `TruncatedInput` if `end` exceeds `data.length`.
    function decodeFieldKey(bytes memory data, uint256 offset, uint256 end)
        internal
        pure
        returns (uint64 fieldNumber, uint8 wireType, uint256 newOffset)
    {
        uint64 key;
        (key, newOffset) = decodeVarint(data, offset, end);
        // casting to 'uint8' is safe because `key & 0x07` is in [0, 7].
        // forge-lint: disable-next-line(unsafe-typecast)
        wireType = uint8(key & 0x07);
        fieldNumber = key >> 3;
    }

    /// @notice Encode bytes as a length-delimited protobuf field (length varint + raw bytes).
    function encodeLengthDelimited(bytes memory payload) internal pure returns (bytes memory) {
        bytes memory lengthBytes = encodeVarint(uint64(payload.length));
        return abi.encodePacked(lengthBytes, payload);
    }

    /// @notice Decode a length-delimited protobuf field at the given offset.
    /// @dev Reverts `TruncatedInput` when the declared length runs past the end of `data`.
    ///      Without the check {copyBytes} would splice adjacent memory into the
    ///      returned payload (zero-padded, so it looks like a well-formed short field), and
    ///      `newOffset` would jump past the end of the buffer, silently ending the caller's
    ///      decode loop with the remaining fields dropped.
    function decodeLengthDelimited(bytes memory data, uint256 offset)
        internal
        pure
        returns (bytes memory payload, uint256 newOffset)
    {
        return decodeLengthDelimited(data, offset, data.length);
    }

    /// @notice {decodeLengthDelimited} bounded by `end` instead of `data.length`, for reading a
    ///         sub-message in place. Reverts `TruncatedInput` if `end` exceeds `data.length` or the
    ///         declared length runs past `end`.
    function decodeLengthDelimited(bytes memory data, uint256 offset, uint256 end)
        internal
        pure
        returns (bytes memory payload, uint256 newOffset)
    {
        uint256 start;
        uint256 length;
        (start, length, newOffset) = decodeLengthDelimitedSpan(data, offset, end);
        payload = copyBytes(data, start, length);
    }

    /// @notice Locate a length-delimited field without copying it: the payload is
    ///         `data[start : start + length]`, and the next field starts at `newOffset`.
    /// @dev Bounded by `end`; reverts `TruncatedInput` if `end` exceeds `data.length` or the
    ///      declared length runs past `end`, for the reason given on {decodeLengthDelimited}.
    function decodeLengthDelimitedSpan(bytes memory data, uint256 offset, uint256 end)
        internal
        pure
        returns (uint256 start, uint256 length, uint256 newOffset)
    {
        uint64 len;
        (len, start) = decodeVarint(data, offset, end);
        // `decodeVarint` bounds `start` by `end`, so this subtraction cannot underflow;
        // the guard then bounds `len` by the bytes remaining, so the addition cannot
        // overflow either.
        unchecked {
            if (len > end - start) revert TruncatedInput();
            length = len;
            newOffset = start + length;
        }
    }

    /// @notice Copy `data[start : start + length]` into a new `bytes`. The caller guarantees
    ///         the range lies within `data`, as {decodeLengthDelimitedSpan} does.
    function copyBytes(bytes memory data, uint256 start, uint256 length) internal pure returns (bytes memory out) {
        out = new bytes(length);
        assembly ("memory-safe") {
            let dst := add(out, 32)
            let srcPtr := add(add(data, 32), start)
            let limit := add(dst, length)
            for {} lt(dst, limit) {
                dst := add(dst, 32)
                srcPtr := add(srcPtr, 32)
            } { mstore(dst, mload(srcPtr)) }
        }
    }

    /// @notice Encode a complete protobuf field: key + varint value.
    function encodeVarintField(uint64 fieldNumber, uint64 value) internal pure returns (bytes memory) {
        if (value == 0) return ""; // protobuf3 default, omit
        return abi.encodePacked(encodeFieldKey(fieldNumber, 0), encodeVarint(value));
    }

    /// @notice Encode a complete protobuf field: key + length-delimited value.
    function encodeBytesField(uint64 fieldNumber, bytes memory value) internal pure returns (bytes memory) {
        if (value.length == 0) return ""; // protobuf3 default, omit
        return abi.encodePacked(encodeFieldKey(fieldNumber, 2), encodeLengthDelimited(value));
    }

    /// @notice Skip a field value based on wire type. Returns the new offset.
    /// @dev Bounds-checked like the decoders: a truncated varint or a length prefix past the
    ///      end of `data` reverts rather than returning an offset beyond the buffer, which
    ///      the caller's `while (pos < data.length)` loop would read as a clean end of input.
    function skipField(bytes memory data, uint256 offset, uint8 wireType) internal pure returns (uint256) {
        return skipField(data, offset, wireType, data.length);
    }

    /// @notice {skipField} bounded by `end` instead of `data.length`. Reverts
    ///         `TruncatedInput` if `end` exceeds `data.length`.
    function skipField(bytes memory data, uint256 offset, uint8 wireType, uint256 end)
        internal
        pure
        returns (uint256 newOffset)
    {
        if (wireType == WIRE_TYPE_VARINT) {
            (, newOffset) = decodeVarint(data, offset, end);
        } else if (wireType == WIRE_TYPE_LEN) {
            (,, newOffset) = decodeLengthDelimitedSpan(data, offset, end);
        } else {
            revert UnsupportedWireType(wireType);
        }
    }
}
