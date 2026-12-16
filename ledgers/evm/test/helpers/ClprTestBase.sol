// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {Test} from "forge-std/Test.sol";
import {Vm} from "forge-std/Vm.sol";
import {ClprTypes} from "@hiero-ledger/clpr/service/libraries/ClprTypes.sol";
import {IClprService} from "@hiero-ledger/clpr/service/interfaces/IClprService.sol";
import {ClprService} from "@hiero-ledger/clpr/service/ClprService.sol";
import {ClprProtobuf} from "@hiero-ledger/clpr/service/libraries/codec/ClprProtobuf.sol";
import {ClprDeployHelper} from "@test/helpers/ClprDeployHelper.sol";
import {ConnectorRegistrar} from "@test/helpers/ConnectorRegistrar.sol";
import {MockClprVerifier} from "@test/mocks/MockClprVerifier.sol";
import {MockClprConnector} from "@test/mocks/MockClprConnector.sol";

/// @notice Shared test base providing the channel-opening helpers and
///         peer-endpoint signature utilities.
/// @dev Local chain is "eip155:1337" (set in ClprService constructor in tests).
///      Peer chain is "eip155:1" (returned by MockClprVerifier.verifyConfig).
abstract contract ClprTestBase is Test {
    /// @dev Peer chain id and service address MockClprVerifier.verifyConfig returns (see `_setUp`).
    string internal constant MOCK_PEER_CHAIN_ID = "eip155:1";
    bytes internal constant MOCK_PEER_SERVICE_ADDRESS = hex"AABB";
    /// @dev The peer ledger's verifier for this ledger; every test channel id commits to it.
    bytes internal constant TEST_PEER_VERIFIER = hex"00000000000000000000000000000000000fee01";

    ClprService public service;
    /// @dev Logic modules behind `service`, as last deployed by `_deployClprService`.
    ClprDeployHelper.Modules internal deployedModules;
    MockClprVerifier public verifier;
    MockClprConnector public connector;

    address public owner = address(this);

    // Test keypair for ECDSA (use vm.sign for deterministic keys)
    uint256 internal signerPk = 0xBEEF;
    address internal signer;

    // populated by _registerTestConnector (= keccak256(pubKey))
    bytes32 internal connectorId;
    bytes32 public channelId;

    bytes32 internal testingSalt = bytes32(keccak256("salt"));

    ClprTypes.Throttles internal defaultThrottles = ClprTypes.Throttles({
        maxMessagesPerBundle: 100,
        maxMessagePayloadBytes: 1024,
        maxGasPerMessage: 1_000_000,
        maxQueueDepth: 1000,
        maxSyncBytes: 1_048_576,
        maxLocalEndpoints: 0,
        maxPeerEndpoints: 0
    });

    ClprTypes.EconomicConfig internal defaultEcon = ClprTypes.EconomicConfig({
        messageExecutionCost: 0.001 ether,
        endpointMarginPercent: 10,
        minLockedStake: 0.1 ether,
        minEndpointBond: 0,
        basePenalty: 0.01 ether,
        penaltyMultiplier: 2,
        slashBanThreshold: 5,
        connectorQueueQuotaPct: 50,
        connectorInboundGasStipend: 500_000,
        maxChannels: 0,
        maxConnectors: 0,
        connectorPaymentGasLimit: 200_000
    });

    function setUp() public virtual {
        _setUp();
        _createActiveChannel();
    }

    function _setUp() internal {
        signer = vm.addr(signerPk);

        service = _deployClprService(1, "eip155:1337");

        verifier = MockClprVerifier(deployCode("MockClprVerifier.sol:MockClprVerifier"));
        verifier.setVerifyConfigResult(MOCK_PEER_CHAIN_ID, MOCK_PEER_SERVICE_ADDRESS, 1000);
        verifier.setPeerThrottles(defaultThrottles);
        channelId = _deriveTestChannelId(testingSalt);

        connector = MockClprConnector(payable(deployCode("MockClprConnector.sol:MockClprConnector")));

        _beforeInitialize();

        // clprEnabled defaults to false; initialize() applies the first
        // config while still disabled, then setClprEnabled(true) is required to
        // reach an enabled state at all (see AdminLogic.setClprEnabled).
        _initializeAndEnable();

        // Register the test peer endpoint so submitBundle passes the roster check.
        ClprTypes.Endpoint[] memory seeds = new ClprTypes.Endpoint[](1);
        seeds[0] = _peerEndpointSeedEntry();
        verifier.setSeedEndpoints(seeds);
    }

    /// @dev Deploys a ClprService using standard test parameters.
    ///      This abstracts the delegated sub-contract deployment logic so test
    ///      files do not need to handle the complex initialization ceremony.
    ///      All tests should use this helper instead of `new ClprService(...)`.
    function _deployClprService(uint32 protocolVersion, string memory chainId) internal returns (ClprService) {
        ClprDeployHelper.Modules memory m = ClprDeployHelper.deployModules();
        deployedModules = m;
        bytes memory args = abi.encode(
            owner,
            protocolVersion,
            chainId,
            m.channelLogic,
            m.messagingLogic,
            m.bundleLogic,
            m.connectorLogic,
            m.adminLogic,
            m.bundleDecodeHelper,
            _feeTokenForDeploy()
        );
        return ClprService(payable(deployCode("ClprService.sol:ClprService", args)));
    }

    /// @dev Fixed private key for the test peer endpoint that signs bundles.
    uint256 internal constant PEER_EP_PK = uint256(keccak256("clpr.test.peerEndpoint"));

    /// @dev Channel id on `service` for a channel to the mock peer through `verifier_`.
    function _deriveTestChannelId(address verifier_, bytes32 salt) internal returns (bytes32) {
        return
            service.deriveChannelId(MOCK_PEER_CHAIN_ID, MOCK_PEER_SERVICE_ADDRESS, verifier_, TEST_PEER_VERIFIER, salt);
    }

    function _deriveTestChannelId(bytes32 salt) internal returns (bytes32) {
        return _deriveTestChannelId(address(verifier), salt);
    }

    /// @dev Opens a channel to the mock peer on `service`. `verifier_` must return the mock peer's
    ///      chain id and service address from `verifyConfig`.
    function _openTestChannel(address verifier_, bytes32 salt, bytes memory configProof) internal returns (bytes32 id) {
        id = _deriveTestChannelId(verifier_, salt);
        service.createChannel(id, salt, verifier_, TEST_PEER_VERIFIER, configProof, "");
    }

    /// @dev Return the 64-byte uncompressed public key for PEER_EP_PK.
    function _peerEndpointPubKey() internal returns (bytes memory) {
        Vm.Wallet memory w = vm.createWallet(PEER_EP_PK);
        return abi.encodePacked(w.publicKeyX, w.publicKeyY);
    }

    /// @dev Build the ClprTypes.Endpoint seed entry for the test peer endpoint.
    ///      The roster is keyed by accountId, so the seed carries a non-empty account id.
    function _peerEndpointSeedEntry() internal pure returns (ClprTypes.Endpoint memory) {
        return ClprTypes.Endpoint({ipAddress: "127.0.0.1", port: 50211, tlsCertificate: hex"", accountId: hex"01"});
    }

    function _setupDefaultConfig() internal {
        ClprTypes.Throttles memory throttles = defaultThrottles;
        service.updateLedgerConfiguration(hex"1234", throttles, "", "");

        ClprTypes.EconomicConfig memory econ = defaultEcon;
        service.updateEconomicConfiguration(econ);
    }

    /// @dev Hook for pre-initialize() setup on the freshly-deployed `service`.
    function _beforeInitialize() internal virtual {}

    /// @dev Fee token passed to the ClprService constructor; `address(0)` (the default) is native value.
    function _feeTokenForDeploy() internal virtual returns (address) {
        return address(0);
    }

    /// @dev Bootstraps a freshly-deployed `service`: applies the default ledger +
    ///      economic config via initialize() (while still disabled), then enables it.
    function _initializeAndEnable() internal {
        service.initialize(hex"1234", defaultThrottles, "", "", defaultEcon);
        service.setClprEnabled(true);
    }

    // ── Helpers ─────────────────────────────────────────────────────────

    function _createActiveChannel() internal {
        channelId = _openTestChannel(address(verifier), testingSalt, hex"0001");
    }

    function _openExtraChannel(bytes32 salt) internal returns (bytes32) {
        return _openTestChannel(address(verifier), salt, hex"0001");
    }

    function _signerPubKey() internal returns (bytes memory) {
        Vm.Wallet memory w = vm.createWallet(signerPk);
        return abi.encodePacked(w.publicKeyX, w.publicKeyY);
    }

    function _dummyEndpointKey() internal pure virtual returns (bytes memory) {
        bytes memory k = new bytes(64);
        k[0] = 0x04;
        return k;
    }

    function _key(uint8 marker) internal pure returns (bytes memory) {
        bytes memory k = new bytes(64);
        k[0] = bytes1(marker);
        return k;
    }

    function _ethSignedHash(bytes32 hash) internal pure returns (bytes32) {
        return keccak256(abi.encodePacked("\x19Ethereum Signed Message:\n32", hash));
    }

    function _defaultThrottles() internal view returns (ClprTypes.Throttles memory) {
        return defaultThrottles;
    }

    function _defaultEconomicConfig() internal pure returns (ClprTypes.EconomicConfig memory) {
        return ClprTypes.EconomicConfig({
            messageExecutionCost: 0.001 ether,
            endpointMarginPercent: 10,
            minLockedStake: 0.1 ether,
            minEndpointBond: 0,
            basePenalty: 0.01 ether,
            penaltyMultiplier: 2,
            slashBanThreshold: 5,
            connectorQueueQuotaPct: 50,
            connectorInboundGasStipend: 500_000,
            maxChannels: 0,
            maxConnectors: 0,
            connectorPaymentGasLimit: 200_000
        });
    }

    function _setupDefaultEconomicConfig() internal {
        service.updateEconomicConfiguration(_defaultEconomicConfig());
    }

    function _registerTestConnector() internal virtual {
        connectorId = ConnectorRegistrar.register(
            IClprService(address(service)),
            channelId,
            keccak256(abi.encodePacked("svc-test-connector")),
            address(connector),
            owner,
            0.5 ether
        );
        // Fund the connector contract for any inbound message charging.
        (bool ok,) = address(connector).call{value: 0.5 ether}("");
        require(ok, "fund connector failed");
    }

    /// @dev Registers a connector on `channelId` with a caller-chosen stake and admin,
    ///      for tests that need a stake amount other than _registerTestConnector()'s fixed
    ///      0.5 ether (e.g. exact-penalty-math assertions).
    function _registerConnectorWithStake(bytes32 salt, address admin, uint256 stake) internal returns (bytes32) {
        return
            ConnectorRegistrar.register(
                IClprService(address(service)), channelId, salt, address(connector), admin, stake
            );
    }

    /// @dev Submit a single inbound bundle carrying one REPLY message for `outboundMsgId` with
    ///      the given `status`, acking that message. Shared by connector-removal and
    ///      source-slash tests that drive submitBundle's reply-processing path directly.
    function _submitFailureReplyBundle(uint64 outboundMsgId, ClprTypes.ReplyStatus status) internal {
        bytes memory replyPayload = ClprProtobuf.encodeReplyMessage(outboundMsgId, status, hex"");
        bytes32 runningHash = sha256(abi.encodePacked(bytes32(0), sha256(replyPayload)));

        bytes[] memory msgs = new bytes[](1);
        msgs[0] = replyPayload;

        ClprTypes.QueueMetadata memory meta = ClprTypes.QueueMetadata({
            nextMessageId: 2,
            sentRunningHash: runningHash,
            receivedMessageId: outboundMsgId,
            receivedRunningHash: bytes32(0),
            state: ClprTypes.ChannelStatus.ACTIVE,
            endpointManifestVersion: 0,
            lastMessageId: 1,
            lastMessageRunningHash: runningHash
        });
        verifier.setVerifyBundleResult(meta, msgs);
        service.submitBundle(channelId, hex"00");
    }
}
