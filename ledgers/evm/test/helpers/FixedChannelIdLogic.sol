// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {ChannelLogic} from "@hiero-ledger/clpr/service/logic/ChannelLogic.sol";

/// @dev ChannelLogic whose channel-id derivation always returns `FIXED_ID`.
///      For recorded fixtures whose proofs bind a channel id that no parameters available to a
///      Forge test derive (storage slots and connector ids on the recording chain are keyed by it).
///      Install it over a deployed service's ChannelLogic with `deployCodeTo`.
contract FixedChannelIdLogic is ChannelLogic {
    bytes32 private immutable FIXED_ID;

    constructor(bytes32 fixedId) {
        FIXED_ID = fixedId;
    }

    function _deriveChannelId(string memory, bytes memory, address, bytes memory, bytes32)
        internal
        view
        override
        returns (bytes32)
    {
        return FIXED_ID;
    }
}
