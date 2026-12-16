// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {ClprTypes} from "@hiero-ledger/clpr/service/libraries/ClprTypes.sol";
import {ClprProtobuf} from "@hiero-ledger/clpr/service/libraries/codec/ClprProtobuf.sol";

/// @notice Drop-in replacement for BundleDecodeHelper that lets individual payloads
///         be marked as failing decode. Used to exercise the §4.2 Step 6 "continue
///         on per-message failure" paths in _dispatchMessages without requiring
///         hand-crafted malformed protobuf for every message type.
contract MockBundleDecodeHelper {
    mapping(bytes32 => bool) private _failData;
    mapping(bytes32 => bool) private _failReply;
    mapping(bytes32 => bool) private _failControl;
    mapping(bytes32 => uint256) private _decodeGas;

    /// @dev Decoding `payload` (DATA or CONTROL) first burns `gasAmount`, so a call forwarded less runs out of
    ///      gas, as an expensive decode of a large payload does.
    function setDecodeGas(bytes calldata payload, uint256 gasAmount) external {
        _decodeGas[keccak256(payload)] = gasAmount;
    }

    function setDataDecodeFails(bytes calldata payload) external {
        _failData[keccak256(payload)] = true;
    }

    function setReplyDecodeFails(bytes calldata payload) external {
        _failReply[keccak256(payload)] = true;
    }

    function setControlDecodeFails(bytes calldata payload) external {
        _failControl[keccak256(payload)] = true;
    }

    function decodeData(bytes calldata payload) external view returns (ClprTypes.DecodedDataMessage memory) {
        _burnGas(_decodeGas[keccak256(payload)]);
        if (_failData[keccak256(payload)]) revert("mock: DATA decode failed");
        return ClprProtobuf.decodeDataMessage(payload);
    }

    function decodeReply(bytes calldata payload) external view returns (ClprTypes.DecodedReply memory) {
        if (_failReply[keccak256(payload)]) revert("mock: REPLY decode failed");
        return ClprProtobuf.decodeReplyMessage(payload);
    }

    function decodeControl(bytes calldata payload) external view returns (ClprTypes.DecodedControl memory) {
        _burnGas(_decodeGas[keccak256(payload)]);
        if (_failControl[keccak256(payload)]) revert("mock: CONTROL decode failed");
        return ClprProtobuf.decodeControlMessage(payload);
    }

    function _burnGas(uint256 gasAmount) private view {
        uint256 start = gasleft();
        while (start - gasleft() < gasAmount) {}
    }
}
