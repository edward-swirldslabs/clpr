// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

/// @dev Builds and reads a `HieroVerifier` trust anchor: keccak256(hintsVk) ‖ meta word (cursor in the top byte,
///      witness checkpoint below) ‖ 1 to `MAX_CACHED` cached keccak256(aggPk ‖ aggWeight).
library HieroAnchor {
    uint256 internal constant HEADER_LEN = 64;
    uint256 internal constant MAX_CACHED = 10;
    uint256 internal constant CURSOR_SHIFT = 248;

    /// @dev Cached entry that matches no real signature, so the next bundle always takes the full hinTS check.
    bytes32 internal constant UNCACHED = keccak256("HieroAnchor.uncached");

    /// @dev An anchor for the key hashing to `keyHash` with no usable cached aggregate and a zero checkpoint.
    function uncached(bytes32 keyHash) internal pure returns (bytes memory) {
        return abi.encodePacked(keyHash, uint256(0), UNCACHED);
    }

    /// @dev Same, for a 32-byte key hash held as `bytes` (e.g. `fixtures/trustAnchor.bin`).
    function uncached(bytes memory keyHash) internal pure returns (bytes memory) {
        require(keyHash.length == 32, "HieroAnchor: key hash must be 32 bytes");
        return abi.encodePacked(keyHash, uint256(0), UNCACHED);
    }

    /// @dev An uncached anchor whose witness checkpoint is `checkpoint`.
    function withCheckpoint(bytes32 keyHash, uint256 checkpoint_) internal pure returns (bytes memory) {
        return abi.encodePacked(keyHash, checkpoint_, UNCACHED);
    }

    /// @dev The key hash, as 32 bytes. Reverts unless `anchor` has the anchor layout.
    function keyPart(bytes memory anchor) internal pure returns (bytes memory out) {
        _check(anchor);
        out = new bytes(32);
        assembly ("memory-safe") {
            mstore(add(out, 0x20), mload(add(anchor, 0x20)))
        }
    }

    /// @dev The witness checkpoint, (seconds << 32) | nanos of the last accepted witness.
    function checkpoint(bytes memory anchor) internal pure returns (uint256) {
        return _meta(anchor) & type(uint248).max;
    }

    /// @dev The cached entry the next miss overwrites once the cache is full.
    function cursor(bytes memory anchor) internal pure returns (uint256) {
        return _meta(anchor) >> CURSOR_SHIFT;
    }

    /// @dev The cached aggregate commitments, in anchor order.
    function cached(bytes memory anchor) internal pure returns (bytes32[] memory entries) {
        _check(anchor);
        entries = new bytes32[]((anchor.length - HEADER_LEN) / 32);
        for (uint256 i; i < entries.length; ++i) {
            bytes32 entry;
            assembly ("memory-safe") {
                entry := mload(add(add(anchor, 0x60), shl(5, i)))
            }
            entries[i] = entry;
        }
    }

    function _meta(bytes memory anchor) private pure returns (uint256 meta) {
        _check(anchor);
        assembly ("memory-safe") {
            meta := mload(add(anchor, 0x40))
        }
    }

    function _check(bytes memory anchor) private pure {
        require(
            anchor.length > HEADER_LEN && anchor.length <= HEADER_LEN + 32 * MAX_CACHED && anchor.length % 32 == 0,
            "HieroAnchor: not a HieroVerifier trust anchor"
        );
    }
}
