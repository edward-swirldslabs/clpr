// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {Vm} from "forge-std/Vm.sol";
import {IClprService} from "@hiero-ledger/clpr/service/interfaces/IClprService.sol";

/// @notice Test helper: creates a connector, signing the registration with a key derived from `seed`.
/// @dev connectorId = keccak256(pubKey || salt), independent of the channel.
library ConnectorRegistrar {
    Vm internal constant VM = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));

    /// @dev One createConnector call. Kept in memory so `forge coverage --ir-minimum` can compile `_create`.
    struct Registration {
        IClprService service;
        bytes32 channelId;
        bytes32 salt;
        address connectorContract;
        address admin;
        uint256 value;
        uint256 signedStake;
    }

    /// @notice Register with zero salt.
    function register(
        IClprService service,
        bytes32 channelId,
        bytes32 seed,
        address connectorContract,
        address admin,
        uint256 stake
    ) internal returns (bytes32 connectorId) {
        return registerWithSalt(service, channelId, seed, bytes32(0), connectorContract, admin, stake);
    }

    /// @notice Register with a specific salt; `stake` is sent as `msg.value`.
    function registerWithSalt(
        IClprService service,
        bytes32 channelId,
        bytes32 seed,
        bytes32 salt,
        address connectorContract,
        address admin,
        uint256 stake
    ) internal returns (bytes32 connectorId) {
        return _create(Registration(service, channelId, salt, connectorContract, admin, stake, stake), seed);
    }

    function _create(Registration memory r, bytes32 seed) private returns (bytes32 connectorId) {
        uint256 pk = signerKey(seed);
        bytes memory pubKey = publicKey(pk);
        connectorId = keccak256(abi.encodePacked(pubKey, r.salt));
        bytes memory sig = _sign(pk, r, connectorId);
        r.service.createConnector{value: r.value}(
            r.channelId, connectorId, pubKey, r.salt, sig, r.connectorContract, r.admin
        );
    }

    function _sign(uint256 pk, Registration memory r, bytes32 connectorId) private view returns (bytes memory) {
        return sign(pk, r.service, r.channelId, connectorId, r.connectorContract, r.admin, r.signedStake);
    }

    /// @notice The connector key `register` uses for `seed`.
    function signerKey(bytes32 seed) internal pure returns (uint256) {
        return uint256(keccak256(abi.encodePacked("clpr.test.connectorSigner", seed)));
    }

    /// @notice 64-byte X || Y public key of `pk`.
    function publicKey(uint256 pk) internal returns (bytes memory) {
        Vm.Wallet memory w = VM.createWallet(pk);
        return abi.encodePacked(w.publicKeyX, w.publicKeyY);
    }

    /// @notice `createConnector`'s signature by `pk`; `stake` is `msg.value`, or `minLockedStake` in token mode.
    function sign(
        uint256 pk,
        IClprService service,
        bytes32 channelId,
        bytes32 connectorId,
        address connectorContract,
        address admin,
        uint256 stake
    ) internal view returns (bytes memory) {
        bytes32 digest = keccak256(
            abi.encodePacked(block.chainid, address(service), channelId, connectorId, connectorContract, admin, stake)
        );
        (uint8 v, bytes32 r, bytes32 s) =
            VM.sign(pk, keccak256(abi.encodePacked("\x19Ethereum Signed Message:\n32", digest)));
        return abi.encodePacked(r, s, v);
    }

    /// @notice Register on a token-mode service: no `msg.value`; the service pulls `minLockedStake`
    ///         from the caller, which must have approved it.
    function registerTokenMode(
        IClprService service,
        bytes32 channelId,
        bytes32 seed,
        address connectorContract,
        address admin
    ) internal returns (bytes32 connectorId) {
        uint256 stake = service.getEconomicConfig().minLockedStake;
        return _create(Registration(service, channelId, bytes32(0), connectorContract, admin, 0, stake), seed);
    }
}
