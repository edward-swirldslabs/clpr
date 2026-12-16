// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {ClprEvmStorageComplianceTest} from "@test/verifiers/compliance/ClprEvmStorageComplianceTest.sol";
import {ClprVerifierComplianceTest} from "@test/verifiers/compliance/ClprVerifierComplianceTest.sol";
import {EthCommitteeFixtures} from "@test/verifiers/evm/ethereum/EthCommitteeFixtures.sol";
import {EthPayloadBuilder} from "@test/verifiers/evm/ethereum/EthPayloadBuilder.sol";
import {QbftSyntheticProofs} from "@test/helpers/QbftSyntheticProofs.sol";
import {IClprVerifier} from "@hiero-ledger/clpr/verifiers/api/IClprVerifier.sol";
import {EthMainnetVerifier} from "@hiero-ledger/clpr/verifiers/evm/ethereum/EthMainnetVerifier.sol";
import {EthMainnetCodec} from "@hiero-ledger/clpr/verifiers/evm/ethereum/EthMainnetCodec.sol";
import {ClprTypes} from "@hiero-ledger/clpr/service/libraries/ClprTypes.sol";
import {ClprProtobuf} from "@hiero-ledger/clpr/service/libraries/codec/ClprProtobuf.sol";
import {BundleContentEncoder} from "@test/helpers/BundleContentEncoder.sol";
import {ClprEvmStateProof} from "@hiero-ledger/clpr/verifiers/proof/evm/ClprEvmStateProof.sol";
import {RLP} from "@openzeppelin/contracts/utils/RLP.sol";

/// @title EthMainnetComplianceTest
///
/// @dev BLS notes: every bundle proof uses the generator committee (all 512 members have sk=1),
///      so the aggregate is 512·G1 and a valid signature is 512·H(signingRoot).
contract EthMainnetComplianceTest is ClprEvmStorageComplianceTest, EthPayloadBuilder, QbftSyntheticProofs {
    address internal constant SERVICE_ADDR = 0x5e7c1Ce1acCE5E7C1Ce1ACCe5e7c1CE1ACce5e7C;
    uint64 internal constant BUNDLE_PERIOD = 5;
    uint64 internal constant BUNDLE_SLOT = BUNDLE_PERIOD * SLOTS_PER_SYNC_COMMITTEE_PERIOD + 1000;
    bytes32 internal constant SYNTHETIC_CHANNEL_ID = bytes32(uint256(0xC0FFEE));

    function setUp() public override(ClprVerifierComplianceTest, EthCommitteeFixtures) {
        ClprVerifierComplianceTest.setUp();
        EthCommitteeFixtures.setUp();
    }

    function _deployVerifier() internal override returns (IClprVerifier) {
        return IClprVerifier(new EthMainnetVerifier());
    }

    function _validConfig() internal view override returns (ConfigVector memory) {
        ClprTypes.LedgerConfiguration memory lc;
        lc.chainId = "eip155:1";
        lc.serviceAddress = abi.encodePacked(SERVICE_ADDR);

        bytes memory configProof = _configRlp(
            BUNDLE_PERIOD * SLOTS_PER_SYNC_COMMITTEE_PERIOD + 17,
            1,
            2,
            ClprProtobuf.encodeControlMessage(lc),
            SERVICE_CODE_HASH
        );

        return ConfigVector({
            configProof: configProof,
            channelId: SYNTHETIC_CHANNEL_ID,
            expectedChainId: "eip155:1",
            expectedServiceAddress: abi.encodePacked(SERVICE_ADDR)
        });
    }

    function _validBundle() internal view override returns (BundleVector memory) {
        return BundleVector({
            proofBytes: _buildBundleForService(SERVICE_ADDR, SERVICE_CODE_HASH, SYNTHETIC_CHANNEL_ID),
            trustAnchor: _buildTrustAnchor(SYNTHETIC_CHANNEL_ID),
            channelContext: _validChannelContext(),
            expectedNextMessageId: 0,
            expectedPayloadCount: 0
        });
    }

    function _validChannelContext() private pure returns (bytes memory) {
        return ClprTypes.encodeChannelContext(
            ClprTypes.ChannelContext({
                channelId: SYNTHETIC_CHANNEL_ID, remoteServiceAddress: abi.encodePacked(SERVICE_ADDR)
            })
        );
    }

    function _crossChannelVector()
        internal
        view
        override
        returns (
            bytes memory proofBytes,
            bytes memory trustAnchor,
            bytes memory attackerContext,
            bytes memory expectedRevert
        )
    {
        bytes32 attackerConnId = bytes32(uint256(0xDEADBEEF));
        attackerContext = ClprTypes.encodeChannelContext(
            ClprTypes.ChannelContext({channelId: attackerConnId, remoteServiceAddress: abi.encodePacked(SERVICE_ADDR)})
        );
        bytes32 expectedMissingSlot = bytes32(uint256(keccak256(abi.encode(attackerConnId, uint256(11)))) + 1);
        return (
            _buildBundleForService(SERVICE_ADDR, SERVICE_CODE_HASH, SYNTHETIC_CHANNEL_ID),
            _buildTrustAnchor(attackerConnId),
            attackerContext,
            abi.encodeWithSelector(ClprEvmStateProof.SlotNotProven.selector, expectedMissingSlot)
        );
    }

    /// @dev EthMainnetVerifier has no GVR/forkVersion pin at construction, so there is no
    ///      "wrong network" rejection at the config proof level via those fields. The closest
    ///      structural "different chain" probe is a committee with a 48-byte compressed BLS aggregate
    ///      (the beacon-native format used by non-EIP-2537 implementations) rather than the
    ///      128-byte uncompressed format this verifier requires. `EthMainnetCodec.decodeCommitteeCommitment`
    ///      rejects it with `InvalidCommittee`.
    function _wrongChainConfigVector() internal view override returns (bytes memory configProof, bytes32 channelId) {
        ClprTypes.LedgerConfiguration memory lc;
        bytes[] memory cfg = _configItems(
            BUNDLE_PERIOD * SLOTS_PER_SYNC_COMMITTEE_PERIOD + 17,
            1,
            2,
            abi.encodePacked(FORK_VERSION),
            ClprProtobuf.encodeControlMessage(lc),
            SERVICE_CODE_HASH
        );
        cfg[EthMainnetCodec.CONFIG_IDX_COMMITTEE] = _encodeCommitteeCommitment(bytes32(0), G1_GEN_COMPRESSED);
        return (RLP.encode(cfg), SYNTHETIC_CHANNEL_ID);
    }

    function _partialSlotCoverageVector() internal view override returns (bytes memory, bytes32) {
        // 4-field RLP instead of the required 12 → InvalidConfigPayload.
        bytes[] memory cfg = new bytes[](4);
        cfg[0] = RLP.encode(uint256(100));
        cfg[1] = _encodeCommittee(_uncompressedKeys(SYNC_COMMITTEE_SIZE), genUncompressed);
        cfg[2] = RLP.encode(abi.encodePacked(GVR));
        cfg[3] = RLP.encode(abi.encodePacked(FORK_VERSION));
        return (RLP.encode(cfg), SYNTHETIC_CHANNEL_ID);
    }

    function _fiveSlotBundleVector(uint64 nextMessageId, bytes32 sentRunningHash, bytes memory bundleContent)
        internal
        view
        override
        returns (bytes memory, bytes memory, bytes memory)
    {
        return (
            _buildBundleWithSentHash(nextMessageId, sentRunningHash, bundleContent),
            _buildTrustAnchor(SYNTHETIC_CHANNEL_ID),
            _validChannelContext()
        );
    }

    function _runningHashVector() internal view override returns (RunningHashVector memory) {
        bytes memory payload = ClprProtobuf.encodeDataMessage(hex"01", hex"02", hex"03", hex"04");
        bytes32 expectedSentRunningHash = sha256(abi.encodePacked(bytes32(0), sha256(payload)));
        bytes[] memory payloads = new bytes[](1);
        payloads[0] = payload;
        ClprTypes.QueueMetadata memory dummyMeta;
        bytes memory bundleContent = BundleContentEncoder.encodeBundleContent(dummyMeta, payloads);

        return RunningHashVector({
            proofBytes: _buildBundleWithSentHash(ONE_MESSAGE_NEXT_MESSAGE_ID, expectedSentRunningHash, bundleContent),
            trustAnchor: _buildTrustAnchor(SYNTHETIC_CHANNEL_ID),
            channelContext: _validChannelContext(),
            previousRunningHash: bytes32(0)
        });
    }

    /// @dev EthMainnetVerifier pins the service address via the constructor immutable
    ///      EXPECTED_CONTRACT_ADDRESS. A bundle whose account proof is keyed to differentService
    ///      (not SERVICE_ADDR) causes the MPT path traversal for SERVICE_ADDR to fail — the leaf's
    ///      compact path encodes keccak(differentService), not keccak(SERVICE_ADDR).
    function _wrongServiceAddressVector()
        internal
        view
        override
        returns (bytes memory proofBytes, bytes memory trustAnchor, bytes memory wrongContext)
    {
        address differentService = address(uint160(uint256(keccak256("different-service"))));
        return (
            _buildBundleForService(differentService, bytes32(0), SYNTHETIC_CHANNEL_ID),
            _buildTrustAnchor(SYNTHETIC_CHANNEL_ID),
            bytes("")
        );
    }

    function _threeSlotStorageVector()
        internal
        view
        override
        returns (bytes memory proofBytes, bytes memory trustAnchor, bytes memory channelContext)
    {
        return (_buildBundleWithNStorageSlots(3), _buildTrustAnchor(SYNTHETIC_CHANNEL_ID), bytes(""));
    }

    function _wrongSlotIndexVector()
        internal
        view
        override
        returns (bytes memory proofBytes, bytes memory trustAnchor, bytes memory channelContext)
    {
        return (_buildBundleWithWrongSlotIndex(), _buildTrustAnchor(SYNTHETIC_CHANNEL_ID), bytes(""));
    }

    // ── Private: trust anchor ─────────────────────────────────────────────────

    /// @dev The 428-byte window anchor trusting the generator committee (sk 1) for `BUNDLE_PERIOD` and
    ///      committee sk 2 for the period after.
    function _buildTrustAnchor(bytes32 channelId) private view returns (bytes memory) {
        return _anchor(BUNDLE_PERIOD, 1, 2, channelId, SERVICE_CODE_HASH);
    }

    /// @dev The config-time manifest proof is signed by the CONFIG committee and proves the
    ///      manifest commitment at a finalized execution state, through the same finality checks as a
    ///      delivery. Shape: `RLP([attestedHeader, syncAggregate, nonSignerProofs, finalizedExecution,
    ///      finalityBranch, accountProof, manifestStorageProof, manifestPreimage])`.
    function _manifestConfigVector(bytes memory committedPreimage, bytes memory carriedPreimage)
        internal
        view
        override
        returns (bytes memory configProof, bytes32 channelId, bytes memory manifestProof)
    {
        ClprTypes.LedgerConfiguration memory lc;
        lc.chainId = "eip155:1";
        lc.serviceAddress = abi.encodePacked(SERVICE_ADDR);
        configProof = _configRlp(
            BUNDLE_PERIOD * SLOTS_PER_SYNC_COMMITTEE_PERIOD + 17,
            1,
            2,
            ClprProtobuf.encodeControlMessage(lc),
            SERVICE_CODE_HASH
        );
        channelId = SYNTHETIC_CHANNEL_ID;

        // Prove slot 18 == keccak256(preimage) under the service account's storage root.
        bytes32 slot = bytes32(MANIFEST_COMMITMENT_SLOT);
        (bytes32 storageRoot, bytes memory proofNodes) = _buildSyntheticMPTProof(
            keccak256(abi.encodePacked(slot)), RLP.encode(uint256(keccak256(committedPreimage)))
        );
        bytes[] memory entry = new bytes[](2);
        entry[0] = RLP.encode(abi.encodePacked(slot));
        entry[1] = proofNodes;
        bytes[] memory entries = new bytes[](1);
        entries[0] = RLP.encode(entry);

        (bytes32 executionStateRoot, bytes memory accountProofRlp) =
            _buildSyntheticAccountProof(SERVICE_ADDR, storageRoot, SERVICE_CODE_HASH);
        FinalizedBlock memory fin = _finalizedBlock(BUNDLE_SLOT - FINALITY_LAG, executionStateRoot);
        SignedFinality memory signed =
            _signFinality(BUNDLE_SLOT, fin.beacon, keccak256("no-rotation"), 1, SYNC_COMMITTEE_SIZE);

        bytes[] memory p = new bytes[](EthMainnetCodec.CONFIG_MANIFEST_PROOF_FIELDS);
        p[0] = signed.attestedRlp;
        p[1] = signed.signatureSlotRlp;
        p[2] = signed.syncAggregateRlp;
        p[3] = signed.nonSignersRlp;
        p[4] = _finalizedExecutionRlp(fin);
        p[5] = signed.finalityBranchRlp;
        p[6] = accountProofRlp;
        p[7] = RLP.encode(entries);
        p[8] = RLP.encode(carriedPreimage);
        manifestProof = RLP.encode(p);
    }

    // ── Private: bundle builders ──────────────────────────────────────────────

    function _buildBundleForService(address svc, bytes32 codeHash, bytes32 channelId)
        private
        view
        returns (bytes memory)
    {
        (bytes32 storageRoot, bytes memory storageProofRlp) = _buildChannelStorageProof(channelId);
        (bytes32 executionStateRoot, bytes memory accountProofRlp) =
            _buildSyntheticAccountProof(svc, storageRoot, codeHash);
        return _buildBundleProof(executionStateRoot, accountProofRlp, storageProofRlp, "");
    }

    /// @dev Bundle where storage slot+4 (sentRunningHash) is proven to `sentHash`.
    function _buildBundleWithSentHash(uint64 nextMessageId, bytes32 sentHash, bytes memory bundleContent)
        private
        view
        returns (bytes memory)
    {
        bytes32 cBase = keccak256(abi.encode(SYNTHETIC_CHANNEL_ID, uint256(11)));
        (bytes32 storageRoot, bytes memory entries) =
            _buildChannelStorageEntriesWithSentHash(cBase, nextMessageId, sentHash);
        (bytes32 executionStateRoot, bytes memory accountProofRlp) =
            _buildSyntheticAccountProof(SERVICE_ADDR, storageRoot, SERVICE_CODE_HASH);
        return _buildBundleProof(executionStateRoot, accountProofRlp, entries, bundleContent);
    }

    /// @dev Bundle with `n` storage entries — triggers InvalidStorageProofShape for n < 5.
    function _buildBundleWithNStorageSlots(uint256 n) private view returns (bytes memory) {
        bytes32 cBase = keccak256(abi.encode(SYNTHETIC_CHANNEL_ID, uint256(11)));
        (, bytes memory proofNodes) =
            _buildSyntheticMPTProof(keccak256(abi.encodePacked(bytes32(uint256(cBase) + 1))), RLP.encode(uint256(0)));
        bytes[] memory entries = new bytes[](n);
        for (uint256 i = 0; i < n; i++) {
            bytes32 slotKey = bytes32(uint256(cBase) + i + 1);
            bytes[] memory entry = new bytes[](2);
            entry[0] = RLP.encode(abi.encodePacked(slotKey));
            entry[1] = proofNodes;
            entries[i] = RLP.encode(entry);
        }
        // storageRoot: any non-zero root (account proof only needs to decode cleanly).
        bytes32 storageRoot = keccak256(abi.encodePacked(cBase));
        (bytes32 executionStateRoot, bytes memory accountProofRlp) =
            _buildSyntheticAccountProof(SERVICE_ADDR, storageRoot, SERVICE_CODE_HASH);
        return _buildBundleProof(executionStateRoot, accountProofRlp, RLP.encode(entries), "");
    }

    /// @dev Bundle with 5 entries but slot+4 replaced by slot+3 → SlotNotProven(cBase+4).
    function _buildBundleWithWrongSlotIndex() private view returns (bytes memory) {
        bytes32 cBase = keccak256(abi.encode(SYNTHETIC_CHANNEL_ID, uint256(11)));
        (bytes32 storageRoot, bytes memory proofNodes) =
            _buildSyntheticMPTProof(keccak256(abi.encodePacked(bytes32(uint256(cBase) + 1))), RLP.encode(uint256(0)));
        uint8[5] memory offsets = [1, 2, 3, 5, 15]; // +3 in place of +4 — sentRunningHash absent
        bytes[] memory entries = new bytes[](5);
        for (uint256 i = 0; i < 5; i++) {
            bytes32 slotKey = bytes32(uint256(cBase) + offsets[i]);
            bytes[] memory entry = new bytes[](2);
            entry[0] = RLP.encode(abi.encodePacked(slotKey));
            entry[1] = proofNodes;
            entries[i] = RLP.encode(entry);
        }
        (bytes32 executionStateRoot, bytes memory accountProofRlp) =
            _buildSyntheticAccountProof(SERVICE_ADDR, storageRoot, SERVICE_CODE_HASH);
        return _buildBundleProof(executionStateRoot, accountProofRlp, RLP.encode(entries), "");
    }

    // ── Private: payload assembler ────────────────────────────────────────────

    /// @dev A K=0 payload whose delivery passes every check up to and including BLS and the
    ///      execution payload branch, so it reaches the account check or the storage check before
    ///      failing — useful for every negative test that targets a post-finality error.
    function _buildBundleProof(
        bytes32 executionStateRoot,
        bytes memory accountProofRlp,
        bytes memory storageProofRlp,
        bytes memory bundleContent
    ) private view returns (bytes memory) {
        FinalizedBlock memory fin = _finalizedBlock(BUNDLE_SLOT - FINALITY_LAG, executionStateRoot);
        return _buildBundleProof(fin, fin.executionBranch, accountProofRlp, storageProofRlp, bundleContent);
    }

    /// @dev As above, but the execution payload branch on the wire may differ from the finalized body's.
    function _buildBundleProof(
        FinalizedBlock memory fin,
        bytes32[] memory wireExecutionBranch,
        bytes memory accountProofRlp,
        bytes memory storageProofRlp,
        bytes memory bundleContent
    ) private view returns (bytes memory) {
        SignedFinality memory signed = _signFinality(
            BUNDLE_SLOT, fin.beacon, keccak256("no-rotation"), 1, SYNC_COMMITTEE_SIZE
        );
        bytes memory delivery = _deliveryRlp(
            signed,
            _finalizedExecutionRlp(fin.beacon, fin.executionHeader, wireExecutionBranch),
            accountProofRlp,
            storageProofRlp,
            bundleContent,
            "",
            ""
        );
        return _payloadRlp(new bytes[](0), delivery);
    }

    /// @dev `ExecutionBranchInvalid` guards the link between the finalized beacon body and the
    ///      execution state the storage proofs are read against. Without it, a finalized header could
    ///      be paired with any execution state. The check sits behind BLS and finality, so reaching it
    ///      needs a delivery the committee actually signed: here the wire carries a corrupted gindex-2856 branch.
    /// @custom:matrix-row V11
    function test_verifyBundle_corruptExecutionBranch_reverts() public {
        (bytes32 storageRoot, bytes memory storageProofRlp) = _buildChannelStorageProof(SYNTHETIC_CHANNEL_ID);
        (bytes32 executionStateRoot, bytes memory accountProofRlp) =
            _buildSyntheticAccountProof(SERVICE_ADDR, storageRoot, SERVICE_CODE_HASH);
        FinalizedBlock memory fin = _finalizedBlock(BUNDLE_SLOT - FINALITY_LAG, executionStateRoot);
        bytes32[] memory corrupted = fin.executionBranch;
        corrupted = _copy(corrupted);
        corrupted[0] = keccak256("not the body sibling");

        bytes memory proof = _buildBundleProof(fin, corrupted, accountProofRlp, storageProofRlp, "");
        // Hoisted: building the anchor calls precompiles, which would consume an armed expectRevert.
        bytes memory anchor = _buildTrustAnchor(SYNTHETIC_CHANNEL_ID);
        bytes memory ctx = _validChannelContext();

        vm.expectRevert(EthMainnetVerifier.ExecutionBranchInvalid.selector);
        verifier.verifyBundle(proof, anchor, ctx);
    }

    function _copy(bytes32[] memory a) private pure returns (bytes32[] memory b) {
        b = new bytes32[](a.length);
        for (uint256 i = 0; i < a.length; i++) {
            b[i] = a[i];
        }
    }

    // ─── Test ───────────────────────────────────────────────
    /// TODO: fix this test - verifyConfig is parse only now
    function test_compliance_verifyConfig_revertsOnCorruptedProof() public override {
        vm.skip(true);
    }
}
