// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {Vm} from "forge-std/Vm.sol";
import {ClprService} from "@hiero-ledger/clpr/service/ClprService.sol";
import {ClprTypes} from "@hiero-ledger/clpr/service/libraries/ClprTypes.sol";
import {IClprService} from "@hiero-ledger/clpr/service/interfaces/IClprService.sol";
import {ConnectorRegistrar} from "@test/helpers/ConnectorRegistrar.sol";
import {ClprTestBase} from "@test/helpers/ClprTestBase.sol";

/// @dev A contract that always reverts on ETH receive — used to exercise ClprTransferFailed.
contract RejectingReceiver {
    receive() external payable {
        revert();
    }
}

contract ConnectorLogicTest is ClprTestBase {
    function test_createConnector_revert_clprDisabled() public {
        service.setClprEnabled(false);

        vm.expectRevert(ClprTypes.ClprDisabled.selector);
        service.createConnector(channelId, bytes32(0), hex"", bytes32(0), hex"", address(connector), owner);
    }

    function test_createConnector_revert_channelNotFound() public {
        bytes32 unknownChannel = keccak256("unknown-channel");
        vm.expectRevert(ClprTypes.ClprChannelNotFound.selector);
        service.createConnector(unknownChannel, bytes32(0), hex"", bytes32(0), hex"", address(connector), owner);
    }

    function test_createConnector_revert_tooManyConnectors_limitOne() public {
        ClprTypes.EconomicConfig memory econ = _defaultEconomicConfig();
        econ.maxConnectors = 1;
        service.updateEconomicConfiguration(econ);

        ConnectorRegistrar.register(service, channelId, "svc-conn-1", address(connector), owner, 0.5 ether);

        vm.expectRevert(ClprTypes.ClprTooManyConnectors.selector);
        this.registerExternally("svc-conn-2", 0.5 ether);
    }

    /// @dev External wrapper so `vm.expectRevert` binds to createConnector, not the helper's cheatcodes.
    function registerExternally(bytes32 seed, uint256 stake) external returns (bytes32) {
        return ConnectorRegistrar.register(service, channelId, seed, address(connector), owner, stake);
    }

    function test_topUpConnectorStake_revert_zeroAmount() public {
        _registerTestConnector();

        vm.expectRevert(ClprTypes.ClprInsufficientStake.selector);
        service.topUpConnectorStake(channelId, connectorId, 0);
    }

    function test_topUpConnectorStake_revert_connectorNotFound() public {
        bytes32 unknownConnector = keccak256("unknown-connector");
        vm.expectRevert(ClprTypes.ClprConnectorNotFound.selector);
        service.topUpConnectorStake{value: 0.1 ether}(channelId, unknownConnector, 0.1 ether);
    }

    function test_topUpConnectorStake_success_increasesStake() public {
        _registerTestConnector();

        ClprTypes.Connector memory before = service.getConnector(channelId, connectorId);
        uint256 topUp = 0.2 ether;

        service.topUpConnectorStake{value: topUp}(channelId, connectorId, topUp);

        ClprTypes.Connector memory after_ = service.getConnector(channelId, connectorId);
        assertEq(after_.lockedStake, before.lockedStake + topUp);
    }

    receive() external payable {}
}

contract ConnectorManagerTest is ClprTestBase {
    address public admin = address(0x1000);

    bytes32 internal cid; // populated by _register

    function _register(uint256 stake) internal {
        cid = _registerConnectorWithStake(keccak256(abi.encodePacked("cm-test")), admin, stake);
    }

    // ── Single-call registration ───────────────────────────────────────

    uint256 internal constant KEY = uint256(keccak256("connector-key"));

    struct Registration {
        bytes32 channelId;
        bytes32 connectorId;
        bytes pubKey;
        bytes32 salt;
        bytes sig;
        address connectorContract;
        address admin;
        uint256 stake;
    }

    /// @dev A registration on `channelId` signed by KEY for exactly what it creates.
    function _registration(bytes32 salt) internal returns (Registration memory r) {
        r.channelId = channelId;
        r.pubKey = ConnectorRegistrar.publicKey(KEY);
        r.salt = salt;
        r.connectorId = keccak256(abi.encodePacked(r.pubKey, salt));
        r.connectorContract = address(connector);
        r.admin = admin;
        r.stake = 1 ether;
        r.sig = _sign(KEY, r);
    }

    function _sign(uint256 pk, Registration memory r) internal view returns (bytes memory) {
        return ConnectorRegistrar.sign(pk, service, r.channelId, r.connectorId, r.connectorContract, r.admin, r.stake);
    }

    function _create(Registration memory r, uint256 value) internal {
        service.createConnector{value: value}(
            r.channelId, r.connectorId, r.pubKey, r.salt, r.sig, r.connectorContract, r.admin
        );
    }

    function test_createConnector_happyPath() public {
        Registration memory r = _registration(bytes32(uint256(7)));
        _create(r, r.stake);

        ClprTypes.Connector memory stored = service.getConnector(channelId, r.connectorId);
        assertEq(stored.connectorId, keccak256(abi.encodePacked(r.pubKey, r.salt)));
        assertEq(stored.connectorContract, address(connector));
        assertEq(stored.admin, admin);
        assertEq(stored.lockedStake, 1 ether);
    }

    function test_deriveConnectorId_isKeccakOfKeyAndSalt() public view {
        bytes memory pubKey = new bytes(64);
        pubKey[0] = 0x11;
        bytes32 salt = bytes32(uint256(3));
        assertEq(service.deriveConnectorId(pubKey, salt), keccak256(abi.encodePacked(pubKey, salt)));
    }

    function test_createConnector_sameIdOnAnotherChannel() public {
        Registration memory r = _registration(bytes32(0));
        _create(r, r.stake);

        r.channelId = _openExtraChannel(bytes32(uint256(99)));
        r.sig = _sign(KEY, r);
        _create(r, r.stake);

        assertEq(service.getConnector(r.channelId, r.connectorId).connectorId, r.connectorId);
        assertEq(service.getConnector(channelId, r.connectorId).connectorId, r.connectorId);
    }

    function test_createConnector_revert_badSignature() public {
        Registration memory r = _registration(bytes32(0));
        r.sig = _sign(uint256(keccak256("another-key")), r);

        vm.expectRevert(ClprTypes.ClprInvalidSignature.selector);
        _create(r, r.stake);
    }

    function test_createConnector_revert_signatureForAnotherService() public {
        Registration memory r = _registration(bytes32(0));
        bytes32 digest = keccak256(
            abi.encodePacked(
                block.chainid, address(0xDEAD), r.channelId, r.connectorId, r.connectorContract, r.admin, r.stake
            )
        );
        (uint8 v, bytes32 rr, bytes32 ss) = vm.sign(KEY, _ethSignedHash(digest));
        r.sig = abi.encodePacked(rr, ss, v);

        vm.expectRevert(ClprTypes.ClprInvalidSignature.selector);
        _create(r, r.stake);
    }

    function test_createConnector_revert_signatureForAnotherChain() public {
        Registration memory r = _registration(bytes32(0));
        vm.chainId(block.chainid + 1);

        vm.expectRevert(ClprTypes.ClprInvalidSignature.selector);
        _create(r, r.stake);
    }

    function test_createConnector_revert_signatureForAnotherAdmin() public {
        Registration memory r = _registration(bytes32(0));
        r.admin = address(0xBAD);

        vm.expectRevert(ClprTypes.ClprInvalidSignature.selector);
        _create(r, r.stake);
    }

    function test_createConnector_revert_signatureForAnotherContract() public {
        Registration memory r = _registration(bytes32(0));
        r.connectorContract = address(new RejectingReceiver());

        vm.expectRevert(ClprTypes.ClprInvalidSignature.selector);
        _create(r, r.stake);
    }

    function test_createConnector_revert_signatureForAnotherStake() public {
        Registration memory r = _registration(bytes32(0));

        vm.expectRevert(ClprTypes.ClprInvalidSignature.selector);
        _create(r, 2 ether);
    }

    function test_createConnector_revert_invalidPubKeyLength() public {
        Registration memory r = _registration(bytes32(0));
        r.pubKey = abi.encodePacked(bytes1(0x04), r.pubKey);
        r.connectorId = keccak256(abi.encodePacked(r.pubKey, r.salt));

        vm.expectRevert(ClprTypes.ClprInvalidSignature.selector);
        _create(r, r.stake);
    }

    function test_createConnector_revert_idNotDerivedFromKeyAndSalt() public {
        Registration memory r = _registration(bytes32(0));
        r.salt = bytes32(uint256(1));

        vm.expectRevert(ClprTypes.ClprInvalidConnectorId.selector);
        _create(r, r.stake);
    }

    function test_createConnector_revert_alreadyExists() public {
        Registration memory r = _registration(bytes32(0));
        _create(r, r.stake);

        vm.expectRevert(ClprTypes.ClprConnectorAlreadyExists.selector);
        _create(r, r.stake);
    }

    function test_createConnector_revert_afterDelete() public {
        Registration memory r = _registration(bytes32(0));
        _create(r, r.stake);
        vm.prank(admin);
        service.deleteConnector(channelId, r.connectorId, admin);
        assertFalse(service.hasConnector(channelId, r.connectorId));

        vm.expectRevert(ClprTypes.ClprConnectorAlreadyExists.selector);
        _create(r, r.stake);
    }

    function test_createConnector_revert_invalidContract() public {
        Registration memory r = _registration(bytes32(0));
        r.connectorContract = address(0x999);
        r.sig = _sign(KEY, r);

        vm.expectRevert(ClprTypes.ClprInvalidConnectorContract.selector);
        _create(r, r.stake);
    }

    function test_createConnector_revert_insufficientStake() public {
        Registration memory r = _registration(bytes32(0));
        r.stake = 0.05 ether;
        r.sig = _sign(KEY, r);

        vm.expectRevert(ClprTypes.ClprInsufficientStake.selector);
        _create(r, r.stake);
    }

    // ── Deregistration ─────────────────────────────────────────────────

    function test_deleteConnector_returnsStake() public {
        _register(1 ether);
        address recipient = address(0x20);

        vm.prank(admin);
        service.deleteConnector(channelId, cid, recipient);

        assertEq(recipient.balance, 1 ether);
        assertFalse(service.hasConnector(channelId, cid));
    }

    /// @dev deleteConnector sends the connector's locked stake to `recipient`.
    ///      If `recipient` is a contract that reverts on receive, the call returns
    ///      ok=false and ConnectorLogic reverts with ClprTransferFailed.
    ///      The tx revert means the connector record is still intact, so the admin
    ///      can retry with a different recipient address.
    function test_deleteConnector_transferFails_reverts() public {
        _register(1 ether);
        address rejecter = address(new RejectingReceiver());

        vm.prank(admin);
        vm.expectRevert(ClprTypes.ClprTransferFailed.selector);
        service.deleteConnector(channelId, cid, rejecter);

        // Connector still exists — admin can retry with a valid recipient.
        assertTrue(service.hasConnector(channelId, cid));
    }

    function test_deleteConnector_revert_unauthorized() public {
        _register(1 ether);
        vm.prank(address(0x99));
        vm.expectRevert(ClprTypes.ClprConnectorUnauthorized.selector);
        service.deleteConnector(channelId, cid, address(0x99));
    }

    function test_deleteConnector_revert_notFound() public {
        vm.prank(admin);
        vm.expectRevert(ClprTypes.ClprConnectorNotFound.selector);
        service.deleteConnector(channelId, hex"DEAD", admin);
    }

    // ── TopUp Stake ────────────────────────────────────────────────────

    function test_topUpStake() public {
        _register(1 ether);
        service.topUpConnectorStake{value: 0.5 ether}(channelId, cid, 0.5 ether);
        assertEq(service.getConnector(channelId, cid).lockedStake, 1.5 ether);
    }

    // charge and slash are internal — tested via submitBundle in BundleProcessor tests

    // ── In-flight deregistration guard ──────────────────

    function test_deleteConnector_revert_hasInflightMessages() public {
        _register(1 ether);
        _setupChannelForInflightTest();

        service.sendMessage(channelId, cid, abi.encodePacked(address(0xDEAD)), hex"01");

        vm.prank(admin);
        vm.expectRevert(ClprTypes.ClprConnectorHasInflightMessages.selector);
        service.deleteConnector(channelId, cid, address(0x20));
    }

    function test_deleteConnector_succeeds_afterInflightReplyProcessed() public {
        _register(1 ether);
        _setupChannelForInflightTest();

        service.sendMessage(channelId, cid, abi.encodePacked(address(0xDEAD)), hex"01");

        _submitFailureReplyBundle(1, ClprTypes.ReplyStatus.SUCCESS);

        address recipient = address(0x30);
        vm.prank(admin);
        service.deleteConnector(channelId, cid, recipient);

        assertFalse(service.hasConnector(channelId, cid));
        assertEq(recipient.balance, 1 ether);
    }

    /// @dev Bug-report scenario: a failure reply (CONNECTOR_UNDERFUNDED / CONNECTOR_NOT_FOUND)
    ///      drives BOTH the in-flight decrement AND source-side slashing on the SAME connector.
    ///      Asserts the slash does not revert the in-flight decrement, so a partially-slashed
    ///      connector can still be deregistered and its remaining stake is not stuck on-ledger.
    function test_deleteConnector_succeeds_afterSlashingReplyProcessed() public {
        _register(1 ether);
        _setupChannelForInflightTest();

        service.sendMessage(channelId, cid, abi.encodePacked(address(0xDEAD)), hex"01");

        // CONNECTOR_UNDERFUNDED reply: decrements inflight (1 -> 0) AND slashes the connector.
        _submitFailureReplyBundle(1, ClprTypes.ReplyStatus.CONNECTOR_UNDERFUNDED);

        // Slash must have fired but only partially (basePenalty 0.01 < 1 ether, threshold 5).
        ClprTypes.Connector memory c = service.getConnector(channelId, cid);
        assertEq(c.lockedStake, 1 ether - 0.01 ether, "stake reduced by basePenalty");

        // The slash must NOT have reverted the inflight decrement: deregister must succeed
        // and return the remaining stake (not leave it stuck on-ledger).
        address recipient = address(0x31);
        vm.prank(admin);
        service.deleteConnector(channelId, cid, recipient);

        assertFalse(service.hasConnector(channelId, cid));
        assertEq(recipient.balance, 1 ether - 0.01 ether, "remaining stake returned, not stuck");
    }

    function _setupChannelForInflightTest() internal {
        // The channel is already set up in setUp(). Just add the ledger config and endpoint.
        service.updateLedgerConfiguration(hex"1234", defaultThrottles, "", "");

        bytes memory epKey = new bytes(64);
        epKey[0] = 0x02;
    }
}
