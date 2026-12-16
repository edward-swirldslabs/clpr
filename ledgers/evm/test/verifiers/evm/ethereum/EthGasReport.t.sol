// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {console} from "forge-std/Test.sol";
import {EthBundleProofFactory} from "@test/verifiers/evm/ethereum/EthBundleProofFactory.sol";
import {ClprDeployHelper} from "@test/helpers/ClprDeployHelper.sol";
import {CalldataGas} from "@test/helpers/CalldataGas.sol";
import {ConnectorRegistrar} from "@test/helpers/ConnectorRegistrar.sol";
import {MinimalMockApplication} from "@test/mocks/MinimalMockApplication.sol";
import {MinimalMockConnector} from "@test/mocks/MinimalMockConnector.sol";
import {ClprService} from "@hiero-ledger/clpr/service/ClprService.sol";
import {IClprService} from "@hiero-ledger/clpr/service/interfaces/IClprService.sol";
import {ClprTypes} from "@hiero-ledger/clpr/service/libraries/ClprTypes.sol";
import {EthMainnetVerifier} from "@hiero-ledger/clpr/verifiers/evm/ethereum/EthMainnetVerifier.sol";
import {EthMainnetCodec} from "@hiero-ledger/clpr/verifiers/evm/ethereum/EthMainnetCodec.sol";
import {ClprBeaconSpec} from "@hiero-ledger/clpr/verifiers/proof/beacon/ClprBeaconSpec.sol";
import {ClprBeaconSsz} from "@hiero-ledger/clpr/verifiers/proof/beacon/ClprBeaconSsz.sol";
import {ClprBeaconBls} from "@hiero-ledger/clpr/verifiers/proof/beacon/ClprBeaconBls.sol";
import {ClprCommitteeMerkle} from "@hiero-ledger/clpr/verifiers/proof/beacon/ClprCommitteeMerkle.sol";
import {RLP} from "@openzeppelin/contracts/utils/RLP.sol";
import {Memory} from "@openzeppelin/contracts/utils/Memory.sol";

/// @notice `verifyBundle` re-run step by step with a gas reading after each step. The body mirrors
///         {EthMainnetVerifier.verifyBundle} and {EthMainnetCodec.decodeBundlePayload} in the same
///         order; `test_report_verifyBundleBreakdown` asserts the steps sum to the real call.
contract InstrumentedEthMainnetVerifier is EthMainnetVerifier {
    uint256 public constant STEP_COUNT = 18;

    uint256 internal constant S_ANCHOR = 0;
    uint256 internal constant S_PAYLOAD_RLP = 1;
    uint256 internal constant S_ROTATION_DECODE = 2;
    uint256 internal constant S_HEADER_DECODE = 3;
    uint256 internal constant S_SYNC_AGG_READ = 4;
    uint256 internal constant S_DELIVERY_TAIL_DECODE = 5;
    uint256 internal constant S_ROTATION_APPLY = 6;
    uint256 internal constant S_WINDOW_MEMBER = 7;
    uint256 internal constant S_FINALITY_BRANCH = 8;
    uint256 internal constant S_HEADER_ROOT = 9;
    uint256 internal constant S_BLS = 10;
    uint256 internal constant S_EXEC_BRANCH = 11;
    uint256 internal constant S_CHANNEL_CTX = 12;
    uint256 internal constant S_ACCOUNT_PROOF = 13;
    uint256 internal constant S_BUNDLE_CONTENT = 14;
    uint256 internal constant S_STORAGE_PROOF = 15;
    uint256 internal constant S_MANIFEST = 16;
    uint256 internal constant S_SUCCESSOR_ANCHOR = 17;

    function verifyBundleSteps(bytes calldata proofBytes, bytes calldata trustAnchor, bytes calldata channelContext)
        external
        view
        returns (uint256[] memory g, bytes memory newTrustAnchorId)
    {
        g = new uint256[](STEP_COUNT);
        uint256 t = gasleft();

        // ── 1: trust anchor ──────────────────────────────────────────────────
        EthMainnetCodec.TrustAnchor memory anchor = EthMainnetCodec.decodeTrustAnchor(trustAnchor);
        t = _mark(g, S_ANCHOR, t);

        // ── 2: payload decode (EthMainnetCodec.decodeBundlePayload, split per item) ──
        if (proofBytes.length == 0) revert EthMainnetCodec.InvalidBundlePayload();
        bytes memory proofMem = proofBytes;
        Memory.Slice[] memory top = RLP.decodeList(proofMem);
        if (top.length != EthMainnetCodec.PAYLOAD_FIELDS) revert EthMainnetCodec.InvalidBundlePayload();
        Memory.Slice[] memory rotationItems = RLP.readList(top[EthMainnetCodec.IDX_ROTATIONS]);
        if (rotationItems.length > MAX_ROTATIONS) {
            revert EthMainnetCodec.TooManyRotations(rotationItems.length, MAX_ROTATIONS);
        }
        Memory.Slice[] memory f = RLP.readList(top[EthMainnetCodec.IDX_DELIVERY]);
        if (f.length != EthMainnetCodec.DELIVERY_FIELDS) revert EthMainnetCodec.InvalidBundlePayload();
        t = _mark(g, S_PAYLOAD_RLP, t);

        EthMainnetCodec.MessageDelivery memory d;
        (d, t) = _decodeDeliverySteps(g, t, f);

        // ── 3: rotations, each decoded just before it is verified ────────────
        for (uint256 i = 0; i < rotationItems.length; i++) {
            EthMainnetCodec.CommitteeRotation memory rot = EthMainnetCodec.decodeRotation(rotationItems[i]);
            uint256 decoded = gasleft();
            g[S_ROTATION_DECODE] += t - decoded;
            _applyRotation(anchor, rot);
            t = gasleft();
            g[S_ROTATION_APPLY] += decoded - t;
        }

        bytes32 executionStateRoot;
        (executionStateRoot, t) = _verifyFinalizedExecutionSteps(g, t, anchor, d);
        newTrustAnchorId =
            _verifyChannelStateSteps(g, t, anchor, d, executionStateRoot, channelContext, rotationItems.length);
    }

    /// @dev `EthMainnetCodec._decodeDelivery`, with readings after the headers and branches, the
    ///      sync aggregate, and the remaining fields.
    function _decodeDeliverySteps(uint256[] memory g, uint256 t, Memory.Slice[] memory f)
        private
        view
        returns (EthMainnetCodec.MessageDelivery memory d, uint256)
    {
        ClprBeaconSpec.BeaconBlockHeader memory attested =
            EthMainnetCodec.decodeBeaconHeader(f[EthMainnetCodec.SF_IDX_ATTESTED_HEADER]);
        Memory.Slice[] memory fe = RLP.readList(f[EthMainnetCodec.SF_IDX_FINALIZED]);
        if (fe.length != EthMainnetCodec.FINALIZED_EXECUTION_FIELDS) revert EthMainnetCodec.InvalidBundlePayload();
        ClprBeaconSpec.BeaconBlockHeader memory finalized = EthMainnetCodec.decodeBeaconHeader(fe[0]);
        bytes memory executionHeader = RLP.readBytes(fe[2]);
        bytes32[] memory executionBlockHashBranch =
            EthMainnetCodec.decodeBranch(fe[1], ClprBeaconSpec.EXECUTION_BLOCK_HASH_DEPTH);
        bytes32[] memory finalityBranch = EthMainnetCodec.decodeBranch(
            f[EthMainnetCodec.SF_IDX_FINALITY_BRANCH], ClprBeaconSpec.FINALIZED_ROOT_DEPTH
        );
        t = _mark(g, S_HEADER_DECODE, t);

        ClprBeaconSpec.SyncAggregate memory agg =
            EthMainnetCodec.decodeSyncAggregate(f[EthMainnetCodec.SF_IDX_SYNC_AGGREGATE]);
        t = _mark(g, S_SYNC_AGG_READ, t);

        d = EthMainnetCodec.MessageDelivery({
            signedFinality: EthMainnetCodec.SignedFinality({
                attestedHeader: attested,
                syncAggregate: agg,
                nonSignerProofs: f[EthMainnetCodec.SF_IDX_NON_SIGNER_PROOFS],
                finalizedHeader: finalized,
                finalityBranch: finalityBranch
            }),
            signatureSlot: uint64(RLP.readUint256(f[EthMainnetCodec.SF_IDX_SIGNATURE_SLOT])),
            executionHeader: executionHeader,
            executionBlockHashBranch: executionBlockHashBranch,
            accountProof: f[EthMainnetCodec.DEL_IDX_ACCOUNT_PROOF],
            storageProofs: f[EthMainnetCodec.DEL_IDX_STORAGE_PROOFS],
            bundleContent: RLP.readBytes(f[EthMainnetCodec.DEL_IDX_BUNDLE_CONTENT]),
            manifestStorageProof: f[EthMainnetCodec.DEL_IDX_MANIFEST_STORAGE_PROOF],
            manifestPreimage: RLP.readBytes(f[EthMainnetCodec.DEL_IDX_MANIFEST_PREIMAGE])
        });
        bool proofAbsent = uint8(bytes1(Memory.load(d.manifestStorageProof, 0))) == EthMainnetCodec.RLP_EMPTY_LIST;
        if (proofAbsent != (d.manifestPreimage.length == 0)) revert EthMainnetCodec.ManifestPairMismatch();
        return (d, _mark(g, S_DELIVERY_TAIL_DECODE, t));
    }

    /// @dev `_verifyFinalizedExecution` with `_verifySignedFinality` inlined.
    function _verifyFinalizedExecutionSteps(
        uint256[] memory g,
        uint256 t,
        EthMainnetCodec.TrustAnchor memory anchor,
        EthMainnetCodec.MessageDelivery memory d
    ) private view returns (bytes32 executionStateRoot, uint256) {
        EthMainnetCodec.SignedFinality memory signed = d.signedFinality;
        ClprBeaconSpec.BeaconBlockHeader memory attested = signed.attestedHeader;
        ClprBeaconSpec.BeaconBlockHeader memory finalized = signed.finalizedHeader;
        uint64 signaturePeriod = _signaturePeriod(d.signatureSlot, attested.slot);
        EthMainnetCodec.Committee memory signer;
        if (signaturePeriod == anchor.period) {
            signer = anchor.current;
        } else if (signaturePeriod == anchor.period + 1) {
            signer = anchor.next;
        } else {
            revert SignaturePeriodOutOfWindow(signaturePeriod, anchor.period);
        }
        if (finalized.slot > attested.slot) revert FinalizedSlotAfterAttested(finalized.slot, attested.slot);
        t = _mark(g, S_WINDOW_MEMBER, t);

        if (!ClprBeaconSsz.verifyProof(
                ClprBeaconSsz.beaconBlockHeaderRoot(finalized),
                signed.finalityBranch,
                attested.stateRoot,
                ClprBeaconSpec.FINALIZED_ROOT_GINDEX
            )) {
            revert FinalityBranchInvalid();
        }
        t = _mark(g, S_FINALITY_BRANCH, t);

        bytes32 attestedRoot = ClprBeaconSsz.beaconBlockHeaderRoot(attested);
        t = _mark(g, S_HEADER_ROOT, t);

        _verifyBls(
            signer.root,
            signer.aggregatePubkey,
            signed.nonSignerProofs,
            signed.syncAggregate.signature,
            signed.syncAggregate.bits,
            attestedRoot,
            anchor.forkVersion,
            anchor.gvr
        );
        t = _mark(g, S_BLS, t);

        if (!ClprBeaconSsz.verifyProof(
                keccak256(d.executionHeader),
                d.executionBlockHashBranch,
                finalized.bodyRoot,
                ClprBeaconSpec.EXECUTION_BLOCK_HASH_GINDEX
            )) {
            revert ExecutionBranchInvalid();
        }
        executionStateRoot = EthMainnetCodec.executionHeaderStateRoot(d.executionHeader);
        return (executionStateRoot, _mark(g, S_EXEC_BRANCH, t));
    }

    /// @dev `_verifyChannelState`, then the successor anchor `verifyBundle` returns after rotations.
    function _verifyChannelStateSteps(
        uint256[] memory g,
        uint256 t,
        EthMainnetCodec.TrustAnchor memory anchor,
        EthMainnetCodec.MessageDelivery memory d,
        bytes32 executionStateRoot,
        bytes calldata channelContext,
        uint256 rotationCount
    ) private view returns (bytes memory newTrustAnchorId) {
        ClprTypes.ChannelContext memory ctx = ClprTypes.decodeChannelContext(channelContext);
        t = _mark(g, S_CHANNEL_CTX, t);

        bytes32 storageRoot = _verifyServiceStorageRoot(
            d.accountProof, executionStateRoot, _toAddress(ctx.remoteServiceAddress), anchor.codeHash
        );
        t = _mark(g, S_ACCOUNT_PROOF, t);

        bytes[] memory messagePayloads = _decodeBundleContent(d.bundleContent);
        t = _mark(g, S_BUNDLE_CONTENT, t);

        ClprTypes.QueueMetadata memory metadata =
            _verifyChannelStorage(d.storageProofs, storageRoot, anchor.channelId, messagePayloads.length);
        t = _mark(g, S_STORAGE_PROOF, t);

        ClprTypes.ClprEndpointManifest memory manifest = d.manifestPreimage.length == 0
            ? _absentEndpointManifest()
            : _verifyEndpointManifest(d.manifestStorageProof, storageRoot, d.manifestPreimage, ctx.remoteServiceAddress);
        t = _mark(g, S_MANIFEST, t);

        bytes memory newTrustAnchor;
        if (rotationCount > 0) {
            newTrustAnchor = EthMainnetCodec.encodeTrustAnchor(anchor);
            newTrustAnchorId = EthMainnetCodec.periodId(anchor.period);
        }
        _mark(g, S_SUCCESSOR_ANCHOR, t);

        // Keep the decoded results live so the optimiser cannot elide the work being measured.
        require(metadata.nextMessageId != type(uint64).max, "sentinel");
        require(messagePayloads.length < type(uint16).max, "sentinel");
        require(manifest.endpoints.length < type(uint16).max, "sentinel");
        require(newTrustAnchor.length < type(uint16).max, "sentinel");
    }

    /// @dev Record `prev - gasleft()` into `g[i]` and return the new watermark. Its own cost lands in
    ///      the *following* bucket, uniformly, and is bounded by the total-vs-sum assertion.
    function _mark(uint256[] memory g, uint256 i, uint256 prev) private view returns (uint256 now_) {
        now_ = gasleft();
        g[i] = prev - now_;
    }

    // ── Sub-step probes (production primitives, isolated) ───────────────────

    /// @dev The pairing half of `_verifyBls`: EIP-2537 G1MSM complement aggregation +
    ///      RFC-9380 hash-to-G2 + pairing. Excludes popcount and non-signer Merkle work.
    function pairingGas(
        bytes memory aggregatePubkey,
        bytes[] memory nonParticipants,
        bytes memory signature,
        bytes32 signingRoot
    ) external view returns (uint256 gasUsed) {
        uint256 g0 = gasleft();
        ClprBeaconBls.aggregateVerifyComplement(aggregatePubkey, nonParticipants, signature, signingRoot);
        gasUsed = g0 - gasleft();
    }

    /// @dev Signing-domain derivation: `computeSyncCommitteeDomain` + `computeSigningRoot`.
    function domainGas(bytes4 forkVersion, bytes32 gvr, bytes32 beaconBlockRoot)
        external
        view
        returns (uint256 gasUsed)
    {
        uint256 g0 = gasleft();
        bytes32 domain = ClprBeaconSsz.computeSyncCommitteeDomain(forkVersion, gvr);
        bytes32 signingRoot = ClprBeaconSsz.computeSigningRoot(beaconBlockRoot, domain);
        gasUsed = g0 - gasleft();
        require(signingRoot != bytes32(0), "sentinel");
    }

    /// @dev Per-non-signer Merkle authentication against the window member's committee root — the
    ///      load-bearing check inside `_collectNonSigners` (a key compression, 10 sha256s and one
    ///      128-byte copy each).
    /// @param firstIndex Committee index of the first non-signer, so the folds run at real indices.
    function nonSignerAuthGas(bytes memory entriesRlp, uint256 count, uint256 firstIndex, bytes32 committeeRoot)
        external
        view
        returns (uint256 gasUsed)
    {
        Memory.Slice[] memory entries = RLP.decodeList(entriesRlp);
        uint256 g0 = gasleft();
        for (uint256 i = 0; i < count; i++) {
            // Mainnet entries are 416-byte RLP strings: a 3-byte `0xb901a0` prefix, then key ‖ siblings.
            (bool ok,) = ClprCommitteeMerkle.verifyAndExtractKey(
                Memory.slice(entries[i], 3), firstIndex + i, committeeRoot, ClprCommitteeMerkle.DEPTH
            );
            if (!ok) revert NonSignerProofInvalid(firstIndex + i);
        }
        gasUsed = g0 - gasleft();
    }
}

/// @title EthGasReport
/// @notice The measurement suite behind `verifiers/evm/GAS_REPORT.md`.
///
/// A real {ClprService} owns a channel whose verifier is a real {EthMainnetVerifier}, seeded through that verifier's own `verifyConfig`.
/// Bundles are complete proofs from {EthBundleProofFactory}: real EIP-2537 BLS, real SSZ folds, real
/// Merkle-Patricia proofs at mainnet-shaped trie depth.
///
/// @dev Each N is measured in its **own test function**. Each test runs against cold storage so warming it up would
///      shave ~2.5k gas off whichever ran second.
///
///      {EthGasReportBase} holds the service, channel and spec plumbing; {EthGasReportTest} the
///      measurements against a channel anchored at the delivery's period; {EthGasReportRotationTest} the
///      measurements that need the channel anchored one period behind, so the bundle carries a rotation.
abstract contract EthGasReportBase is EthBundleProofFactory {
    uint256 internal constant ACCOUNT_DEPTH = 7; // 7 branches + leaf = 8 nodes
    uint256 internal constant STORAGE_DEPTH = 3; // 3 branches + leaf = 4 nodes

    bytes32 internal constant PEER_CODE_HASH = bytes32(uint256(0xC0DE));
    address internal constant PEER_SERVICE = address(0x5e7c1Ce1acCE5E7C1Ce1ACCe5e7c1CE1ACce5e7C);
    /// @dev The peer chain's verifier for this chain; only hashed into the channel id.
    address internal constant PEER_VERIFIER = address(0xFEE01);
    string internal constant LOCAL_CHAIN = "eip155:1337";
    string internal constant PEER_CHAIN = "eip155:1";

    ClprService internal service;
    EthMainnetVerifier internal ethVerifier;
    InstrumentedEthMainnetVerifier internal probe; // breakdown only, never wired
    MinimalMockApplication internal app;
    MinimalMockConnector internal connector;

    bytes32 internal channelId;
    bytes32 internal connectorId;
    address internal owner = address(this);

    receive() external payable {}

    function setUp() public virtual override {
        super.setUp(); // EthCommitteeFixtures: genUncompressed

        service = _deployService();
        ethVerifier = EthMainnetVerifier(deployCode("EthMainnetVerifier.sol:EthMainnetVerifier"));
        probe = new InstrumentedEthMainnetVerifier();
        app = new MinimalMockApplication();
        app.setResponse(hex"504F4E47"); // "PONG"
        connector = new MinimalMockConnector();

        service.initialize(hex"1234", _localThrottles(), "", "", _econ());
        service.setClprEnabled(true);

        _createChannel();
        _registerConnector();
    }

    // ═════════════════════════════════════════════════════════════════════════
    //   Setup
    // ═════════════════════════════════════════════════════════════════════════

    function _deployService() private returns (ClprService) {
        ClprDeployHelper.Modules memory m = ClprDeployHelper.deployModules();
        bytes memory args = abi.encode(
            owner,
            uint32(1),
            LOCAL_CHAIN,
            m.channelLogic,
            m.messagingLogic,
            m.bundleLogic,
            m.connectorLogic,
            m.adminLogic,
            m.bundleDecodeHelper,
            address(0) // feeToken: native value
        );
        return ClprService(payable(deployCode("ClprService.sol:ClprService", args)));
    }

    function _localThrottles() private pure returns (ClprTypes.Throttles memory) {
        return ClprTypes.Throttles({
            maxMessagesPerBundle: 100,
            maxMessagePayloadBytes: 1024,
            maxGasPerMessage: 1_000_000,
            maxQueueDepth: 1000,
            maxSyncBytes: 1_048_576,
            maxLocalEndpoints: 0,
            maxPeerEndpoints: 0
        });
    }

    function _econ() private pure returns (ClprTypes.EconomicConfig memory) {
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

    /// @dev Open the channel through the verifier's own `verifyConfig`, so the stored trust anchor is
    ///      the one production code derives rather than a value the test injected.
    function _createChannel() private {
        bytes memory configProof = _configProof(_configSpec(), PEER_CHAIN);
        bytes memory peerVerifier = abi.encodePacked(PEER_VERIFIER);
        channelId = service.deriveChannelId(
            PEER_CHAIN, abi.encodePacked(PEER_SERVICE), address(ethVerifier), peerVerifier, bytes32(0)
        );
        service.createChannel(channelId, bytes32(0), address(ethVerifier), peerVerifier, configProof, "");
    }

    function _registerConnector() private {
        connectorId = ConnectorRegistrar.register(
            IClprService(address(service)),
            channelId,
            keccak256(abi.encodePacked("eth-gas-report-connector")),
            address(connector),
            owner,
            1 ether
        );
        (bool ok,) = address(connector).call{value: 9 ether}("");
        require(ok, "fund connector");
        (ok,) = address(service).call{value: 10 ether}("");
        require(ok, "fund service");
    }

    /// @dev The window the channel is opened with.
    function _configSpec() internal view virtual returns (BundleSpec memory) {
        return _spec(0);
    }

    function _spec(uint256 n) internal view returns (BundleSpec memory) {
        return BundleSpec({
            messageCount: n,
            signers: ClprBeaconSpec.SYNC_COMMITTEE_SIZE,
            accountDepth: ACCOUNT_DEPTH,
            storageDepth: STORAGE_DEPTH,
            denseBranches: true,
            rotations: 0,
            manifest: false,
            ackedByPeer: 0,
            channelId: channelId,
            peerService: PEER_SERVICE,
            codeHash: PEER_CODE_HASH,
            connectorId: connectorId,
            targetApp: address(app)
        });
    }

    /// @dev {_buildBundle} in its own call frame. The test frame keeps only the returned bundle, not the
    ///      committees built on the way, so readings taken in the test frame are not inflated by memory
    ///      expansion over that garbage.
    function buildBundle(BundleSpec memory s) external returns (BuiltBundle memory) {
        return _buildBundle(s);
    }

    function _calldataGas(bytes memory data) internal pure returns (uint256) {
        return CalldataGas.eip2028(data);
    }

    /// @dev Print one optional-item measurement next to the probe's own reading of the item's steps.
    function _reportOptional(string memory label, BuiltBundle memory bundle, uint256 verifyGas) internal view {
        (uint256[] memory steps,) = probe.verifyBundleSteps(bundle.proof, bundle.trustAnchor, bundle.channelContext);
        console.log("=== optional payload item (N=1, 512/512):", label, "===");
        console.log("verifyBundle total             :", verifyGas);
        console.log("  rotation decode (probe)      :", steps[2]);
        console.log("  rotation verify (probe)      :", steps[6]);
        console.log("  successor anchor (probe)     :", steps[17]);
        console.log("  endpoint manifest (probe)    :", steps[16]);
        console.log("  proof calldata bytes         :", bundle.proof.length);
        console.log("  proof calldata gas           :", _calldataGas(bundle.proof));
    }
}

/// @title EthGasReportTest
/// @notice The headline and breakdown measurements, against a channel whose stored window is
///         `{ signer, peer }` at the attested period.
contract EthGasReportTest is EthGasReportBase {
    // ═════════════════════════════════════════════════════════════════════════
    //   Smoke: the proof is genuinely accepted end to end
    // ═════════════════════════════════════════════════════════════════════════

    /// @dev Underwrites every number in the report
    function test_syntheticBundle_isAcceptedEndToEnd() public {
        BuiltBundle memory bundle = this.buildBundle(_spec(1));

        assertEq(bundle.accountProofDepth, ACCOUNT_DEPTH + 1, "account proof depth");
        assertEq(bundle.storageProofDepth, STORAGE_DEPTH + 1, "storage proof depth");

        (ClprTypes.QueueMetadata memory md, bytes[] memory payloads,,,) =
            ethVerifier.verifyBundle(bundle.proof, bundle.trustAnchor, bundle.channelContext);

        assertEq(payloads.length, 1, "one message decoded");
        assertEq(md.nextMessageId, 2, "proven nextMessageId");
        assertEq(md.sentRunningHash, bundle.sentRunningHash, "proven running hash");
        assertEq(uint8(md.state), uint8(ClprTypes.ChannelStatus.ACTIVE), "proven channel state");

        service.submitBundle(channelId, bundle.proof);
        assertEq(service.getChannel(channelId).receivedMessageId, 1, "service advanced the receive cursor");
    }

    // ═════════════════════════════════════════════════════════════════════════
    //   Headline: submitBundle TOTAL by N (one pristine channel each)
    // ═════════════════════════════════════════════════════════════════════════

    function test_gas_submitBundle_ackOnly() public {
        // Give the peer something to ack: one outbound message, so channel.nextMessageId becomes 2
        // and an acked cursor of 1 is valid.
        service.sendMessage(channelId, connectorId, abi.encodePacked(address(app)), hex"48454C4C4F");

        BundleSpec memory spec = _spec(0);
        spec.ackedByPeer = 1;
        BuiltBundle memory bundle = this.buildBundle(spec);

        uint256 g0 = gasleft();
        service.submitBundle(channelId, bundle.proof);
        uint256 total = g0 - gasleft();

        console.log("submitBundle TOTAL, ACK-only (N=0) :", total);
        console.log("  proof calldata bytes         :", bundle.proof.length);
        console.log("  proof calldata intrinsic gas :", _calldataGas(bundle.proof));
    }

    function test_gas_verifyBundle_ackOnly() public {
        BundleSpec memory spec = _spec(0);
        spec.ackedByPeer = 1;
        BuiltBundle memory bundle = this.buildBundle(spec);

        uint256 g0 = gasleft();
        ethVerifier.verifyBundle(bundle.proof, bundle.trustAnchor, bundle.channelContext);
        uint256 used = g0 - gasleft();

        console.log("verifyBundle, ACK-only (N=0) :", used);
    }

    function test_gas_submitBundle_n1() public {
        _reportSubmit(1);
    }

    function test_gas_submitBundle_n2() public {
        _reportSubmit(2);
    }

    function test_gas_submitBundle_n5() public {
        _reportSubmit(5);
    }

    function test_gas_submitBundle_n10() public {
        _reportSubmit(10);
    }

    function _reportSubmit(uint256 n) internal {
        BuiltBundle memory bundle = this.buildBundle(_spec(n));
        uint256 g0 = gasleft();
        service.submitBundle(channelId, bundle.proof);
        uint256 total = g0 - gasleft();

        console.log("submitBundle TOTAL, N =", n, ":", total);
        console.log("  proof calldata bytes         :", bundle.proof.length);
        console.log("  proof calldata intrinsic gas :", _calldataGas(bundle.proof));
    }

    // ═════════════════════════════════════════════════════════════════════════
    //   Headline: verifyBundle in isolation by N (same bundles, cold)
    // ═════════════════════════════════════════════════════════════════════════

    function test_gas_verifyBundle_n1() public {
        _reportVerify(1);
    }

    function test_gas_verifyBundle_n2() public {
        _reportVerify(2);
    }

    function test_gas_verifyBundle_n5() public {
        _reportVerify(5);
    }

    function test_gas_verifyBundle_n10() public {
        _reportVerify(10);
    }

    function _reportVerify(uint256 n) internal {
        BuiltBundle memory bundle = this.buildBundle(_spec(n));
        uint256 g0 = gasleft();
        ethVerifier.verifyBundle(bundle.proof, bundle.trustAnchor, bundle.channelContext);
        uint256 used = g0 - gasleft();

        console.log("verifyBundle, N =", n, ":", used);
    }

    // ═════════════════════════════════════════════════════════════════════════
    //   Inside verifyBundle
    // ═════════════════════════════════════════════════════════════════════════

    function test_report_verifyBundleBreakdown() public {
        BuiltBundle memory bundle = this.buildBundle(_spec(1));

        (uint256[] memory g,) = probe.verifyBundleSteps(bundle.proof, bundle.trustAnchor, bundle.channelContext);

        uint256 g0 = gasleft();
        ethVerifier.verifyBundle(bundle.proof, bundle.trustAnchor, bundle.channelContext);
        uint256 real = g0 - gasleft();

        string[18] memory labels = [
            "1  trust-anchor decode        ",
            "2  top-level RLP decode       ",
            "   rotation decode (absent)   ",
            "   headers + branches decode  ",
            "   sync-aggregate decode      ",
            "   delivery tail decode       ",
            "3  rotation verify (absent)   ",
            "4  window member + slot order ",
            "   finality branch (735)      ",
            "   attested header SSZ root   ",
            "   BLS verify (total)         ",
            "   exec header + branch (2856)",
            "5  channel context decode     ",
            "   MPT account proof          ",
            "   bundle content protobuf    ",
            "6  MPT storage proof          ",
            "   endpoint manifest (absent) ",
            "7  successor anchor (absent)  "
        ];

        uint256 sum;
        console.log("=== inside verifyBundle (N=1, 512/512 participation) ===");
        for (uint256 i = 0; i < g.length; i++) {
            console.log(labels[i], g[i]);
            sum += g[i];
        }
        console.log("----------------------------------------");
        console.log("sum of steps           :", sum);
        console.log("real verifyBundle call :", real);

        assertApproxEqAbs(sum, real, real / 20 + 5000, "instrumented body drifted from production verifyBundle");
    }

    /// @dev Split the BLS step into the production primitives, across participation levels.
    function test_report_blsBreakdown() public {
        uint256[6] memory signerCounts = [uint256(512), 507, 502, 497, 492, 342];
        // No rotations: the delivery is signed by the anchor's `current` committee.
        bytes memory aggregate = _committeeAggregate(ANCHOR_SK);
        bytes32 committeeRoot = _committeeMerkleRoot(_uncompressedKeys(SYNC_COMMITTEE_SIZE, ANCHOR_SK));

        console.log("=== inside the BLS step, by participation ===");
        // One external call per row: each starts with fresh memory, so six 512-key bundle builds do
        // not accumulate in one frame.
        for (uint256 i = 0; i < signerCounts.length; i++) {
            this.reportBlsRow(signerCounts[i], aggregate, committeeRoot);
        }
    }

    /// @dev One `test_report_blsBreakdown` row.
    function reportBlsRow(uint256 signers, bytes calldata aggregate, bytes32 committeeRoot) external {
        BundleSpec memory spec = _spec(1);
        spec.signers = signers;
        BuiltBundle memory bundle = this.buildBundle(spec);

        uint256 nonSigners = SYNC_COMMITTEE_SIZE - signers;
        uint256 pairing = probe.pairingGas(
            aggregate,
            _nonSignerKeys(nonSigners, ANCHOR_SK),
            _aggSig(bundle.signingRoot, signers, ANCHOR_SK),
            bundle.signingRoot
        );
        uint256 domain = probe.domainGas(FORK_VERSION, GVR, bundle.beaconBlockRoot);
        uint256 auth = nonSigners == 0
            ? 0
            : probe.nonSignerAuthGas(_nonSignerListRlp(nonSigners, ANCHOR_SK), nonSigners, signers, committeeRoot);

        (uint256[] memory steps,) = probe.verifyBundleSteps(bundle.proof, bundle.trustAnchor, bundle.channelContext);
        uint256 blsTotal = steps[10];

        console.log("signers / non-signers  :", signers, nonSigners);
        console.log("  BLS step total               :", blsTotal);
        console.log("  - aggregateVerifyComplement  :", pairing);
        console.log("  - non-signer Merkle auth     :", auth);
        console.log("  - signing domain + root      :", domain);
        console.log("  - residual (popcount/RLP/mem):", blsTotal - pairing - auth - domain);
        console.log("  proof calldata bytes         :", bundle.proof.length);
        console.log("  proof calldata gas           :", _calldataGas(bundle.proof));
        console.log("");
    }

    /// @dev MPT walk gas is proportional to proof depth, so report the sensitivity.
    function test_report_mptDepthSensitivity() public {
        uint256[4] memory depths = [uint256(1), 3, 5, 7];

        console.log("=== verifyBundle vs MPT trie depth (N=1, 512/512) ===");
        for (uint256 i = 0; i < depths.length; i++) {
            BundleSpec memory spec = _spec(1);
            spec.accountDepth = depths[i];
            spec.storageDepth = depths[i];
            BuiltBundle memory bundle = this.buildBundle(spec);

            (uint256[] memory steps,) = probe.verifyBundleSteps(bundle.proof, bundle.trustAnchor, bundle.channelContext);

            uint256 g0 = gasleft();
            ethVerifier.verifyBundle(bundle.proof, bundle.trustAnchor, bundle.channelContext);
            uint256 total = g0 - gasleft();

            console.log("proof nodes per trie   :", depths[i] + 1);
            console.log("  MPT account proof    :", steps[13]);
            console.log("  MPT storage proof    :", steps[15]);
            console.log("  verifyBundle total   :", total);
            console.log("");
        }
    }

    /// @dev Branch-node width, held at the headline depths. A 2-child branch encodes to ~81 bytes and
    ///      a full one to ~529, and the walker keccaks and copies every node it visits.
    function test_report_branchDensity() public {
        console.log("=== verifyBundle vs branch-node width (N=1, 512/512, headline depths) ===");
        for (uint256 i = 0; i < 2; i++) {
            bool dense = i == 1;
            BundleSpec memory spec = _spec(1);
            spec.denseBranches = dense;
            BuiltBundle memory bundle = this.buildBundle(spec);

            (uint256[] memory steps,) = probe.verifyBundleSteps(bundle.proof, bundle.trustAnchor, bundle.channelContext);

            uint256 g0 = gasleft();
            ethVerifier.verifyBundle(bundle.proof, bundle.trustAnchor, bundle.channelContext);
            uint256 total = g0 - gasleft();

            console.log(dense ? "16 children per branch (dense)" : "2 children per branch (sparse)");
            console.log("  MPT account proof    :", steps[13]);
            console.log("  MPT storage proof    :", steps[15]);
            console.log("  verifyBundle total   :", total);
            console.log("  proof calldata bytes :", bundle.proof.length);
            console.log("");
        }
    }

    // ═════════════════════════════════════════════════════════════════════════
    //   Optional payload items — one test each, so no measurement inherits the caller-side memory
    //   expansion of an earlier bundle build in the same frame
    // ═════════════════════════════════════════════════════════════════════════

    function test_report_endpointManifest() public {
        BundleSpec memory spec = _spec(1);
        spec.manifest = true;
        BuiltBundle memory bundle = this.buildBundle(spec);

        uint256 g0 = gasleft();
        ethVerifier.verifyBundle(bundle.proof, bundle.trustAnchor, bundle.channelContext);
        uint256 used = g0 - gasleft();

        console.log("verifyBundle, N = 1, endpoint manifest :", used);
        _reportOptional("endpoint manifest", bundle, used);
    }

    /// @dev Two rotations verified in isolation: the anchor is two periods behind the delivery.
    function test_report_verifyBundle_twoRotations() public {
        BundleSpec memory spec = _spec(1);
        spec.rotations = 2;
        BuiltBundle memory bundle = this.buildBundle(spec);

        uint256 g0 = gasleft();
        (,, bytes memory newAnchor,,) =
            ethVerifier.verifyBundle(bundle.proof, bundle.trustAnchor, bundle.channelContext);
        uint256 used = g0 - gasleft();
        assertEq(newAnchor.length, bundle.trustAnchor.length, "rotations return the successor anchor");

        console.log("verifyBundle, N = 1, 2 rotations :", used);
        _reportOptional("2 rotations", bundle, used);
    }
}

/// @title EthGasReportRotationTest
/// @notice The same service and channel, anchored one period behind the delivery, so a bundle carries
///         one rotation through `submitBundle` and the cost of storing the successor anchor is
///         measured alongside the verification.
contract EthGasReportRotationTest is EthGasReportBase {
    function _configSpec() internal view override returns (BundleSpec memory spec) {
        spec = _spec(0);
        spec.rotations = 1;
    }

    function test_gas_submitBundle_oneRotation() public {
        BundleSpec memory spec = _spec(1);
        spec.rotations = 1;
        BuiltBundle memory bundle = this.buildBundle(spec);
        assertEq(service.getChannel(channelId).trustAnchor, bundle.trustAnchor, "channel anchored one period behind");

        uint256 g0 = gasleft();
        service.submitBundle(channelId, bundle.proof);
        uint256 total = g0 - gasleft();

        ClprTypes.Channel memory updated = service.getChannel(channelId);
        assertEq(updated.trustAnchorId, abi.encodePacked(ATTESTED_PERIOD), "anchor moved to the delivery's period");
        assertEq(updated.receivedMessageId, 1, "message delivered in the same bundle");

        console.log("submitBundle TOTAL, N = 1, 1 rotation :", total);
        console.log("  proof calldata bytes         :", bundle.proof.length);
        console.log("  proof calldata intrinsic gas :", _calldataGas(bundle.proof));
    }

    function test_report_verifyBundle_oneRotation() public {
        BundleSpec memory spec = _spec(1);
        spec.rotations = 1;
        BuiltBundle memory bundle = this.buildBundle(spec);

        uint256 g0 = gasleft();
        ethVerifier.verifyBundle(bundle.proof, bundle.trustAnchor, bundle.channelContext);
        uint256 used = g0 - gasleft();

        console.log("verifyBundle, N = 1, 1 rotation :", used);
        _reportOptional("1 rotation", bundle, used);
    }
}

/// @title EthGasReportTwoRotationsTest
/// @notice The same service and channel, anchored two periods behind the delivery, so a bundle carries
///         two rotations through `submitBundle`.
contract EthGasReportTwoRotationsTest is EthGasReportBase {
    function _configSpec() internal view override returns (BundleSpec memory spec) {
        spec = _spec(0);
        spec.rotations = 2;
    }

    function test_gas_submitBundle_twoRotations() public {
        BundleSpec memory spec = _spec(1);
        spec.rotations = 2;
        BuiltBundle memory bundle = this.buildBundle(spec);
        assertEq(service.getChannel(channelId).trustAnchor, bundle.trustAnchor, "channel anchored two periods behind");

        uint256 g0 = gasleft();
        service.submitBundle(channelId, bundle.proof);
        uint256 total = g0 - gasleft();

        ClprTypes.Channel memory updated = service.getChannel(channelId);
        assertEq(updated.trustAnchorId, abi.encodePacked(ATTESTED_PERIOD), "anchor moved to the delivery's period");
        assertEq(updated.receivedMessageId, 1, "message delivered in the same bundle");

        console.log("submitBundle TOTAL, N = 1, 2 rotations :", total);
        console.log("  proof calldata bytes         :", bundle.proof.length);
        console.log("  proof calldata intrinsic gas :", _calldataGas(bundle.proof));
    }
}
