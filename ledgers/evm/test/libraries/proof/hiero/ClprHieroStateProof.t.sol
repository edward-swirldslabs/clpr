// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {Test} from "forge-std/Test.sol";
import {ClprProtobufHelpers as PB} from "@hiero-ledger/clpr/service/libraries/codec/ClprProtobufHelpers.sol";
import {ClprHieroStateProof} from "@hiero-ledger/clpr/verifiers/proof/hiero/ClprHieroStateProof.sol";

/// @dev The `StateItem` and `StateValue` unwrapping helpers the extractors use on a copied leaf. Path indexing and
///      folding are covered by `ClprHieroProofIndex.t.sol` and `ClprHieroMerkleProof.t.sol`; the extractors themselves
///      by the `HieroVerifier` bundle and config suites, which drive them with real and synthetic proofs.
contract ClprHieroStateProofTest is Test {
    function test_extractStateItemValue_returnsValue_whenPresent() public pure {
        bytes memory payload = hex"deadbeef";
        bytes memory data = PB.encodeBytesField(ClprHieroStateProof.STATE_ITEM_VALUE_FIELD, payload);
        assertEq(ClprHieroStateProof.extractStateItemValue(data), payload);
    }

    function test_extractStateItemValue_skipsVarintField_returnsEmpty() public pure {
        bytes memory varintField = abi.encodePacked(PB.encodeFieldKey(1, 0), PB.encodeVarint(42));
        assertEq(ClprHieroStateProof.extractStateItemValue(varintField).length, 0);
    }

    function test_extractStateItemValue_skipsMultipleVarints() public pure {
        bytes memory varint1 = abi.encodePacked(PB.encodeFieldKey(1, 0), PB.encodeVarint(10));
        bytes memory varint2 = abi.encodePacked(PB.encodeFieldKey(2, 0), PB.encodeVarint(20));
        bytes memory value = PB.encodeBytesField(ClprHieroStateProof.STATE_ITEM_VALUE_FIELD, hex"cafebabe");
        assertEq(ClprHieroStateProof.extractStateItemValue(abi.encodePacked(varint1, varint2, value)), hex"cafebabe");
    }

    function test_unwrapStateValueField_returnsFirstLenField() public pure {
        assertEq(ClprHieroStateProof.unwrapStateValueField(PB.encodeBytesField(2, hex"cafe")), hex"cafe");
    }

    function test_unwrapStateValueField_skipsVarintThenReturnsLen() public pure {
        bytes memory varintField = abi.encodePacked(PB.encodeFieldKey(1, 0), PB.encodeVarint(1));
        bytes memory data = abi.encodePacked(varintField, PB.encodeBytesField(2, hex"cafe"));
        assertEq(ClprHieroStateProof.unwrapStateValueField(data), hex"cafe");
    }

    function test_unwrapStateValueField_skipsMultipleVarintsBeforeLen() public pure {
        bytes memory varint1 = abi.encodePacked(PB.encodeFieldKey(1, 0), PB.encodeVarint(1));
        bytes memory varint2 = abi.encodePacked(PB.encodeFieldKey(1, 0), PB.encodeVarint(2));
        bytes memory data = abi.encodePacked(varint1, varint2, PB.encodeBytesField(2, hex"beefbeef"));
        assertEq(ClprHieroStateProof.unwrapStateValueField(data), hex"beefbeef");
    }

    function test_readFirstVarintTag_readsTheOneofTag() public pure {
        // StateValue field 60 (ClprChannel), length-delimited: tag 482.
        bytes memory stateValue = PB.encodeBytesField(60, hex"01");
        assertEq(ClprHieroStateProof.readFirstVarintTag(stateValue), ClprHieroStateProof.SV_CHANNEL_TAG);
    }
}
