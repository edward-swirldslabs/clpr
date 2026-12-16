// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {EthPayloadBuilder} from "@test/verifiers/evm/ethereum/EthPayloadBuilder.sol";
import {EvmMptBuilder} from "@test/helpers/EvmMptBuilder.sol";
import {EthMainnetCodec} from "@hiero-ledger/clpr/verifiers/evm/ethereum/EthMainnetCodec.sol";
import {ClprTypes} from "@hiero-ledger/clpr/service/libraries/ClprTypes.sol";
import {ClprProtobuf} from "@hiero-ledger/clpr/service/libraries/codec/ClprProtobuf.sol";
import {ClprProtobufHelpers as PB} from "@hiero-ledger/clpr/service/libraries/codec/ClprProtobufHelpers.sol";
import {RLP} from "@openzeppelin/contracts/utils/RLP.sol";

/// @title EthBundleProofFactory
/// @notice Builds **complete, self-consistent** `EthMainnetVerifier` bundle payloads — zero or more
///         committee rotations and a finalized delivery — with real EIP-2537 BLS aggregate signatures,
///         real SSZ Merkle folds, and real Merkle-Patricia account and storage proofs at a
///         caller-chosen trie depth.
///
/// @dev Committees are synthetic but realistic: member `i` of committee `sk` holds secret
///      `(sk - 1)·512 + i + 1` (see {EthCommitteeFixtures}), so all 512 keys differ, every non-signer
///      carries its own Merkle path, and the aggregate signature is the participants' secret sum
///      times `H(root)`.
///
///      Trie depth is explicit rather than incidental: {EvmMptBuilder} pads the trie so the account
///      and storage proofs cross a chosen number of branch nodes. A trie holding only the keys under
///      test would produce a 1-node proof and understate MPT gas several-fold.
abstract contract EthBundleProofFactory is EthPayloadBuilder {
    // ── Beacon / chain constants for the synthetic chain ─────────────────────
    // FORK_VERSION, GVR and SLOTS_PER_SYNC_COMMITTEE_PERIOD come from {EthCommitteeFixtures}.
    /// @dev The delivery's period. A bundle with K rotations is anchored at `ATTESTED_PERIOD - K`, so the
    ///      delivery is always signed by the window's `current` committee after the rotations.
    uint64 internal constant ATTESTED_PERIOD = 5;
    uint64 internal constant ATTESTED_SLOT = ATTESTED_PERIOD * SLOTS_PER_SYNC_COMMITTEE_PERIOD + 100;
    /// @dev The anchor's window is `[ANCHOR_SK, ANCHOR_SK + 1]`. Rotation `i`, attested in period
    ///      `anchorPeriod + 1 + i`, is signed by `ANCHOR_SK + 1 + i` and installs `ANCHOR_SK + 2 + i`, so
    ///      after K rotations the window is `[ANCHOR_SK + K, ANCHOR_SK + K + 1]`.
    uint256 internal constant ANCHOR_SK = 1;

    /// @dev CLPR service storage layout
    uint256 internal constant CHANNELS_BASE_SLOT = 11;
    uint256 internal constant MESSAGE_QUEUES_BASE_SLOT = 1;
    uint256 internal constant MANIFEST_COMMITMENT_SLOT = 14;

    /// @dev What the relay is asked to prove for one bundle.
    struct BundleSpec {
        uint256 messageCount; // N outbound DATA messages carried by the bundle
        uint256 signers; // sync-committee participation (342..512)
        uint256 accountDepth; // branch nodes crossed by the account proof before its leaf
        uint256 storageDepth; // branch nodes crossed by each storage-slot proof
        /// @dev Fill every branch node on the proven paths (16 children, ~529 bytes) instead of the
        ///      minimum 2 (~81 bytes). Mainnet's upper trie levels are dense, and the walker keccaks
        ///      and copies every node it visits, so this is the realistic setting.
        bool denseBranches;
        uint256 rotations; // K committee rotations before the delivery
        bool manifest; // carry an endpoint-manifest update
        /// @dev The peer's `receivedMessageId` — how far it has acked *our* outbound queue. Non-zero
        ///      makes the bundle carry an acknowledgement, which is what lets a zero-message
        ///      (ACK-only) bundle make protocol progress at all; `BundleLib` rejects a bundle that
        ///      neither delivers a new message nor advances the ack cursor.
        uint64 ackedByPeer;
        bytes32 channelId;
        address peerService;
        bytes32 codeHash;
        bytes32 connectorId;
        address targetApp;
    }

    /// @dev Everything the caller needs to submit and to cross-check the proof.
    struct BuiltBundle {
        bytes proof;
        bytes trustAnchor;
        bytes channelContext;
        bytes[] payloads;
        bytes32 sentRunningHash;
        uint64 nextMessageId;
        bytes32 beaconBlockRoot; // the delivery's attested header
        bytes32 signingRoot;
        uint256 accountProofDepth; // achieved, asserted by callers
        uint256 storageProofDepth; // achieved, for the present slot
    }

    // ─────────────────────────────────────────────────────────────────────────
    //   Top-level builder
    // ─────────────────────────────────────────────────────────────────────────

    function _buildBundle(BundleSpec memory s) internal returns (BuiltBundle memory b) {
        // 1 ── payloads and the running hash the peer's storage must commit to.
        b.payloads = _payloads(s);
        b.nextMessageId = uint64(s.messageCount + 1);
        b.sentRunningHash = _runningHash(b.payloads);

        // 2-3 ── storage and account tries → the execution state root.
        ExecutionSide memory ex = _buildExecutionSide(s, b.sentRunningHash, b.nextMessageId);
        b.storageProofDepth = s.storageDepth + 1;
        b.accountProofDepth = s.accountDepth + 1;

        // 4 ── finalized block over that execution state, and the attested header that names it.
        FinalizedBlock memory fin = _finalizedBlock(ATTESTED_SLOT - FINALITY_LAG, ex.executionStateRoot);
        SignedFinality memory signed =
            _signFinality(ATTESTED_SLOT, fin.beacon, keccak256("no-rotation"), ANCHOR_SK + s.rotations, s.signers);
        b.beaconBlockRoot = signed.attestedRoot;
        b.signingRoot = signed.signingRoot;

        // 5-6 ── rotations, anchor, channel context, payload.
        uint64 anchorPeriod = ATTESTED_PERIOD - uint64(s.rotations);
        b.trustAnchor = _anchor(anchorPeriod, ANCHOR_SK, ANCHOR_SK + 1, s.channelId, s.codeHash);
        b.channelContext = abi.encodePacked(s.channelId, abi.encodePacked(s.peerService));
        b.proof = _payloadRlp(
            _rotationRlps(s, anchorPeriod),
            _deliveryRlp(
                signed,
                _finalizedExecutionRlp(fin),
                ex.accountProofRlp,
                ex.storageProofRlp,
                _bundleContent(b.payloads),
                s.manifest ? ex.manifestProofRlp : bytes(""),
                s.manifest ? ex.manifestPreimage : bytes("")
            )
        );
    }

    /// @dev A catch-up bundle: `s.rotations` rotations and no delivery item (`[rotations]`).
    function _buildRotationOnlyBundle(BundleSpec memory s) internal view returns (BuiltBundle memory b) {
        uint64 anchorPeriod = ATTESTED_PERIOD - uint64(s.rotations);
        b.trustAnchor = _anchor(anchorPeriod, ANCHOR_SK, ANCHOR_SK + 1, s.channelId, s.codeHash);
        b.channelContext = abi.encodePacked(s.channelId, abi.encodePacked(s.peerService));
        bytes[] memory top = new bytes[](EthMainnetCodec.PAYLOAD_FIELDS_WITHOUT_DELIVERY);
        top[0] = RLP.encode(_rotationRlps(s, anchorPeriod));
        b.proof = RLP.encode(top);
    }

    /// @dev The execution-layer half of a bundle. Kept in its own frame so {_buildBundle} fits the
    ///      stack without the optimizer (`forge coverage --ir-minimum`).
    struct ExecutionSide {
        bytes32 executionStateRoot;
        bytes accountProofRlp;
        bytes storageProofRlp;
        bytes manifestProofRlp;
        bytes manifestPreimage;
    }

    function _buildExecutionSide(BundleSpec memory s, bytes32 sentRunningHash, uint64 nextMessageId)
        private
        returns (ExecutionSide memory ex)
    {
        bytes32 storageRoot;
        (storageRoot, ex.storageProofRlp, ex.manifestProofRlp, ex.manifestPreimage) =
            _buildStorageProof(s, sentRunningHash, nextMessageId);
        (ex.executionStateRoot, ex.accountProofRlp) = _buildAccountProof(s, storageRoot);
    }

    /// @dev Rotation `i` is attested in `anchorPeriod + 1 + i` and signed by the window's `next`.
    function _rotationRlps(BundleSpec memory s, uint64 anchorPeriod) private view returns (bytes[] memory rlps) {
        rlps = new bytes[](s.rotations);
        for (uint64 i = 0; i < s.rotations; i++) {
            rlps[i] = _rotationRlp(anchorPeriod + 1 + i, ANCHOR_SK + 1 + i, ANCHOR_SK + 2 + i, s.signers);
        }
    }

    // ─────────────────────────────────────────────────────────────────────────
    //   Storage proof
    // ─────────────────────────────────────────────────────────────────────────

    /// @dev Build one storage trie holding the peer channel's real state, then emit a per-slot proof
    ///      for each slot the verifier derives. `+1` (packing `nextMessageId`/status) is non-zero, and
    ///      so are `+4` and the last message's running-hash slot when the bundle carries messages
    ///      (both holding `sentRunningHash`); the rest are proven *absent*,
    ///      which the verifier reads as zero — the shape a freshly-acked channel genuinely has.
    function _buildStorageProof(BundleSpec memory s, bytes32 sentRunningHash, uint64 nextMessageId)
        private
        returns (
            bytes32 storageRoot,
            bytes memory storageProofRlp,
            bytes memory manifestProofRlp,
            bytes memory manifestPreimage
        )
    {
        bytes32 cBase = keccak256(abi.encode(s.channelId, CHANNELS_BASE_SLOT));

        // Slot numbers
        bytes32[] memory slots = new bytes32[](7);
        slots[0] = bytes32(uint256(cBase) + 1); // verifier|status|nextMessageId   (non-zero)
        slots[1] = bytes32(uint256(cBase) + 2); // acked|received|nextExpectedReply (zero)
        slots[2] = bytes32(uint256(cBase) + 4); // sentRunningHash                 (non-zero iff N>0)
        slots[3] = bytes32(uint256(cBase) + 5); // receivedRunningHash             (zero)
        slots[4] = bytes32(uint256(cBase) + 15); // endpointManifestVersion        (zero)
        slots[5] = _lastMessageRunningHashSlot(s.channelId, nextMessageId - 1); // last message's running hash
        slots[6] = bytes32(MANIFEST_COMMITMENT_SLOT); // manifest commitment       (non-zero iff manifest)

        manifestPreimage = _manifestPreimage(s);

        // slot+1 packs verifier(20) | status(1) | nextMessageId(8) from the LSB.
        uint256 slot1 = uint256(uint160(s.peerService)) | (uint256(uint8(ClprTypes.ChannelStatus.ACTIVE)) << 160)
            | (uint256(nextMessageId) << 168);

        // Present (non-zero) vs absent (zero) slots.
        bool[] memory present = new bool[](7);
        bytes[] memory values = new bytes[](7);
        present[0] = true;
        values[0] = RLP.encode(slot1);
        // slot+2 packs ackedMessageId(8) | receivedMessageId(8) | nextExpectedReplyId(8) from the
        // LSB, so the peer's receivedMessageId sits at bits [64, 128).
        present[1] = s.ackedByPeer > 0;
        values[1] = RLP.encode(uint256(s.ackedByPeer) << 64);
        present[2] = s.messageCount > 0;
        values[2] = RLP.encode(uint256(sentRunningHash));
        present[5] = s.messageCount > 0;
        values[5] = RLP.encode(uint256(sentRunningHash));
        present[6] = s.manifest;
        values[6] = RLP.encode(uint256(keccak256(manifestPreimage)));

        EvmMptBuilder t = new EvmMptBuilder();
        storageRoot = _buildPaddedTrie(t, slots, present, values, s.storageDepth, s.denseBranches);

        // The five Channel slots, plus the last-message slot only when the bundle carries messages
        // (the 6-entry shape the relay sends then).
        uint256 entryCount = s.messageCount > 0 ? 6 : 5;
        bytes[] memory entries = new bytes[](entryCount);
        for (uint256 i = 0; i < entryCount; i++) {
            uint256 si = i < 5 ? i : 5;
            bytes[] memory entry = new bytes[](2);
            entry[0] = RLP.encode(abi.encodePacked(slots[si]));
            entry[1] = t.proofRlp(keccak256(abi.encodePacked(slots[si])));
            entries[i] = RLP.encode(entry);
        }
        storageProofRlp = RLP.encode(entries);

        bytes[] memory mEntry = new bytes[](2);
        mEntry[0] = RLP.encode(abi.encodePacked(slots[6]));
        mEntry[1] = t.proofRlp(keccak256(abi.encodePacked(slots[6])));
        bytes[] memory mList = new bytes[](1);
        mList[0] = RLP.encode(mEntry);
        manifestProofRlp = RLP.encode(mList);
    }

    /// @dev Insert every `present` slot plus depth-padding siblings for *all* slots (present and
    ///      absent alike), so both inclusion and exclusion proofs cross `depth` branch nodes.
    function _buildPaddedTrie(
        EvmMptBuilder t,
        bytes32[] memory slots,
        bool[] memory present,
        bytes[] memory values,
        uint256 depth,
        bool dense
    ) private returns (bytes32) {
        bytes32[] memory keys = new bytes32[](slots.length * (depth * (dense ? 15 : 1) + 1));
        bytes[] memory vals = new bytes[](keys.length);
        uint256 n;

        for (uint256 i = 0; i < slots.length; i++) {
            bytes32 keyHash = keccak256(abi.encodePacked(slots[i]));
            bytes32[] memory pad = _pad(t, keyHash, depth, present[i], dense);
            if (present[i]) {
                keys[n] = keyHash;
                vals[n++] = values[i];
            }
            for (uint256 j = 0; j < pad.length; j++) {
                keys[n] = pad[j];
                vals[n++] = RLP.encode(uint256(0xF0 + j + 1)); // filler slot values
            }
        }

        bytes32[] memory k = new bytes32[](n);
        bytes[] memory v = new bytes[](n);
        for (uint256 i = 0; i < n; i++) {
            k[i] = keys[i];
            v[i] = vals[i];
        }
        return t.build(k, v);
    }

    /// @dev Depth-padding sibling keys for `keyHash`, in the requested inclusion/exclusion and
    ///      sparse/dense combination.
    function _pad(EvmMptBuilder t, bytes32 keyHash, uint256 depth, bool isPresent, bool dense)
        private
        pure
        returns (bytes32[] memory)
    {
        if (dense) {
            return isPresent ? t.padKeysDensePresent(keyHash, depth) : t.padKeysDenseAbsent(keyHash, depth);
        }
        return isPresent ? t.padKeysPresent(keyHash, depth) : t.padKeysAbsent(keyHash, depth);
    }

    // ─────────────────────────────────────────────────────────────────────────
    //   Account proof
    // ─────────────────────────────────────────────────────────────────────────

    function _buildAccountProof(BundleSpec memory s, bytes32 storageRoot)
        private
        returns (bytes32 stateRoot, bytes memory accountProofRlp)
    {
        bytes32 keyHash = keccak256(abi.encodePacked(s.peerService));

        EvmMptBuilder t = new EvmMptBuilder();
        bytes32[] memory pad = _pad(t, keyHash, s.accountDepth, true, s.denseBranches);

        bytes32[] memory keys = new bytes32[](pad.length + 1);
        bytes[] memory vals = new bytes[](keys.length);
        keys[0] = keyHash;
        vals[0] = _accountRlp(storageRoot, s.codeHash);
        for (uint256 i = 0; i < pad.length; i++) {
            keys[i + 1] = pad[i];
            // Other accounts in the trie: full 4-field leaves, so sibling nodes are realistically sized.
            vals[i + 1] = _accountRlp(keccak256(abi.encodePacked("other-storage", i)), keccak256("other-code"));
        }
        stateRoot = t.build(keys, vals);
        accountProofRlp = t.proofRlp(keyHash);
    }

    function _accountRlp(bytes32 storageRoot, bytes32 codeHash) internal pure returns (bytes memory) {
        bytes[] memory f = new bytes[](4);
        f[0] = RLP.encode(uint256(1)); // nonce
        f[1] = RLP.encode(uint256(0)); // balance
        f[2] = RLP.encode(storageRoot);
        f[3] = RLP.encode(codeHash);
        return RLP.encode(f);
    }

    function _lastMessageRunningHashSlot(bytes32 channelId, uint64 messageId) internal pure returns (bytes32) {
        bytes32 qBase = keccak256(abi.encode(channelId, MESSAGE_QUEUES_BASE_SLOT));
        return bytes32(uint256(keccak256(abi.encode(messageId, qBase))) + 1);
    }

    // ─────────────────────────────────────────────────────────────────────────
    //   Payload contents
    // ─────────────────────────────────────────────────────────────────────────

    /// @dev `ClprBundleContent`: field 2 (LEN, repeated) per message payload. Field 1 (queue
    ///      metadata) is deliberately omitted — the verifier ignores it and takes metadata from the
    ///      storage proof.
    function _bundleContent(bytes[] memory payloads) internal pure returns (bytes memory out) {
        for (uint256 i = 0; i < payloads.length; i++) {
            out = abi.encodePacked(out, PB.encodeBytesField(2, payloads[i]));
        }
    }

    // ─────────────────────────────────────────────────────────────────────────
    //   Small builders
    // ─────────────────────────────────────────────────────────────────────────

    function _payloads(BundleSpec memory s) internal pure returns (bytes[] memory out) {
        out = new bytes[](s.messageCount);
        for (uint256 i = 0; i < s.messageCount; i++) {
            out[i] = ClprProtobuf.encodeDataMessage(
                s.connectorId,
                abi.encodePacked(s.targetApp),
                hex"AA01BB02",
                // forge-lint: disable-next-line(unsafe-typecast)
                abi.encodePacked("HELLO", uint8(i))
            );
        }
    }

    /// @dev The sha256 running-hash chain `BundleLib` recomputes; a fresh channel starts from zero.
    function _runningHash(bytes[] memory payloads) internal pure returns (bytes32 h) {
        for (uint256 i = 0; i < payloads.length; i++) {
            h = sha256(abi.encodePacked(h, sha256(payloads[i])));
        }
    }

    /// @dev A minimal one-endpoint manifest, version 1, bound to the peer service address.
    function _manifestPreimage(BundleSpec memory s) internal pure returns (bytes memory) {
        ClprTypes.ClprEndpointManifest memory m;
        m.version = 1;
        m.serviceAddress = abi.encodePacked(s.peerService);
        m.endpoints = new ClprTypes.Endpoint[](1);
        m.endpoints[0] =
            ClprTypes.Endpoint({ipAddress: "127.0.0.1", port: 50211, tlsCertificate: hex"", accountId: hex"01"});
        return ClprProtobuf.encodeEndpointManifest(m);
    }

    /// @dev The `verifyConfig` payload that seeds the channel's anchor: the same committee and period
    ///      {_buildBundle} anchors a bundle with `s.rotations` rotations at, so a bundle accepted by
    ///      `verifyBundle` against that anchor is also accepted by `submitBundle`.
    function _configProof(BundleSpec memory s, string memory chainId) internal view returns (bytes memory) {
        ClprTypes.LedgerConfiguration memory lc;
        lc.protocolVersion = 1;
        lc.chainId = chainId;
        lc.serviceAddress = abi.encodePacked(s.peerService);
        lc.nanosSinceEpoch = 1000;
        lc.throttles = ClprTypes.Throttles({
            maxMessagesPerBundle: 100,
            maxMessagePayloadBytes: 1024,
            maxGasPerMessage: 1_000_000,
            maxQueueDepth: 1000,
            maxSyncBytes: 1_048_576,
            maxLocalEndpoints: 0,
            maxPeerEndpoints: 0
        });
        uint64 configSlot = _slotIn(ATTESTED_PERIOD - uint64(s.rotations));
        return _configRlp(configSlot, ANCHOR_SK, ANCHOR_SK + 1, ClprProtobuf.encodeControlMessage(lc), s.codeHash);
    }
}
