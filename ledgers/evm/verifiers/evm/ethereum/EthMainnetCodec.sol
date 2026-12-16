// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {ClprBeaconSpec} from "@hiero-ledger/clpr/verifiers/proof/beacon/ClprBeaconSpec.sol";
import {ClprBls12381} from "@hiero-ledger/clpr/verifiers/proof/beacon/ClprBls12381.sol";
import {ClprCommitteeMerkle} from "@hiero-ledger/clpr/verifiers/proof/beacon/ClprCommitteeMerkle.sol";
import {RlpCursor} from "@hiero-ledger/clpr/verifiers/proof/evm/RlpCursor.sol";
import {RLP} from "@openzeppelin/contracts/utils/RLP.sol";
import {Memory} from "@openzeppelin/contracts/utils/Memory.sol";

/// @title EthMainnetCodec
/// @notice The CLPR wire format of {EthMainnetVerifier}.
library EthMainnetCodec {
    // ── Bundle payload RLP layout ────────────────────────────────────────────
    uint256 internal constant PAYLOAD_FIELDS = 2;
    /// @dev A rotation-only payload has no delivery item: `[rotations]`.
    uint256 internal constant PAYLOAD_FIELDS_WITHOUT_DELIVERY = 1;
    uint256 internal constant IDX_ROTATIONS = 0;
    uint256 internal constant IDX_DELIVERY = 1;

    // `SF_`: the `SignedFinality` fields, plus `signatureSlot`, leading a delivery and a config manifest
    // proof. The finalized item is `[header, executionBlockHashBranch, executionHeader]`, where
    // `executionHeader` is the RLP execution block header.
    uint256 internal constant SF_IDX_ATTESTED_HEADER = 0;
    uint256 internal constant SF_IDX_SIGNATURE_SLOT = 1;
    uint256 internal constant SF_IDX_SYNC_AGGREGATE = 2;
    uint256 internal constant SF_IDX_NON_SIGNER_PROOFS = 3;
    uint256 internal constant SF_IDX_FINALIZED = 4;
    uint256 internal constant SF_IDX_FINALITY_BRANCH = 5;

    // A rotation carries no `signatureSlot`: it is always signed in its attested period. Its finalized
    // item is a bare beacon header.
    uint256 internal constant ROTATION_FIELDS = 7;
    uint256 internal constant ROT_IDX_ATTESTED_HEADER = 0;
    uint256 internal constant ROT_IDX_SYNC_AGGREGATE = 1;
    uint256 internal constant ROT_IDX_NON_SIGNER_PROOFS = 2;
    uint256 internal constant ROT_IDX_FINALIZED = 3;
    uint256 internal constant ROT_IDX_FINALITY_BRANCH = 4;
    uint256 internal constant ROT_IDX_NEXT_COMMITTEE = 5;
    uint256 internal constant ROT_IDX_NEXT_COMMITTEE_BRANCH = 6;

    uint256 internal constant DELIVERY_FIELDS = 11;
    uint256 internal constant DEL_IDX_ACCOUNT_PROOF = 6;
    uint256 internal constant DEL_IDX_STORAGE_PROOFS = 7;
    uint256 internal constant DEL_IDX_BUNDLE_CONTENT = 8;
    uint256 internal constant DEL_IDX_MANIFEST_STORAGE_PROOF = 9;
    uint256 internal constant DEL_IDX_MANIFEST_PREIMAGE = 10;

    uint256 internal constant FINALIZED_EXECUTION_FIELDS = 3;
    uint256 internal constant EXECUTION_HEADER_IDX_STATE_ROOT = 3;

    // ── Sub-field shapes / sizes ─────────────────────────────────────────────
    uint256 internal constant HEADER_FIELDS = 5;
    uint256 internal constant SYNC_AGGREGATE_FIELDS = 2;
    uint256 internal constant COMMITTEE_FIELDS = 2;
    uint256 internal constant BLS_PUBKEY_LENGTH = ClprBls12381.G1_POINT_LENGTH;
    uint256 internal constant BLS_SIGNATURE_LENGTH = ClprBls12381.G2_POINT_LENGTH;

    // ── Trust anchor (flat packed, fixed offsets, no RLP) ────────────────────
    //   [0..32)     gvr (genesis validators root)
    //   [32..36)    forkVersion (4 bytes)
    //   [36..68)    channelId
    //   [68..100)   expected CLPR service code hash
    //   [100..108)  period — sync-committee period of the CURRENT committee (big-endian uint64)
    //   [108..268)  committee 0 = CURRENT, trusted for `period`     ┐ aggregate pubkey (128-byte
    //   [268..428)  committee 1 = NEXT, trusted for `period + 1`    ┘ uncompressed EIP-2537 G1),
    //                                                                 then SSZ `pubkeys` root (32)
    uint256 internal constant ANCHOR_OFFSET_GVR = 0;
    uint256 internal constant ANCHOR_OFFSET_FORK_VERSION = 32;
    uint256 internal constant ANCHOR_OFFSET_CHANNEL_ID = 36;
    uint256 internal constant ANCHOR_OFFSET_CODE_HASH = 68;
    uint256 internal constant ANCHOR_OFFSET_PERIOD = 100;
    uint256 internal constant ANCHOR_OFFSET_COMMITTEES = 108;
    uint256 internal constant COMMITTEE_STRIDE = BLS_PUBKEY_LENGTH + 32; // 160
    uint256 internal constant PERIOD_BYTE_LENGTH = 8;
    uint256 internal constant FORK_VERSION_LENGTH = 4;
    uint256 internal constant TRUST_ANCHOR_LENGTH = ANCHOR_OFFSET_COMMITTEES + 2 * COMMITTEE_STRIDE; // 428

    // ── Config payload RLP ───────────────────────────────────────────────────
    //   [anchorHeader, currentCommittee, currentCommitteeBranch, updateHeader, syncAggregate,
    //    nonSignerProofs, nextCommittee, nextCommitteeBranch, gvr, forkVersion, ledgerConfiguration, codeHash]
    uint256 internal constant CONFIG_FIELDS = 12;
    uint256 internal constant CONFIG_IDX_ANCHOR_HEADER = 0;
    uint256 internal constant CONFIG_IDX_COMMITTEE = 1;
    uint256 internal constant CONFIG_IDX_COMMITTEE_BRANCH = 2;
    uint256 internal constant CONFIG_IDX_UPDATE_HEADER = 3;
    uint256 internal constant CONFIG_IDX_SYNC_AGGREGATE = 4;
    uint256 internal constant CONFIG_IDX_NON_SIGNER_PROOFS = 5;
    uint256 internal constant CONFIG_IDX_NEXT_COMMITTEE = 6;
    uint256 internal constant CONFIG_IDX_NEXT_COMMITTEE_BRANCH = 7;
    uint256 internal constant CONFIG_IDX_GVR = 8;
    uint256 internal constant CONFIG_IDX_FORK_VERSION = 9;
    uint256 internal constant CONFIG_IDX_LEDGER = 10;
    uint256 internal constant CONFIG_IDX_CODE_HASH = 11;

    // ── Config-time endpoint-manifest proof RLP ──────────────────────────────
    uint256 internal constant CONFIG_MANIFEST_PROOF_FIELDS = 9;
    uint256 internal constant CM_IDX_ACCOUNT_PROOF = 6;
    uint256 internal constant CM_IDX_MANIFEST_STORAGE_PROOF = 7;
    uint256 internal constant CM_IDX_MANIFEST_PREIMAGE = 8;

    uint8 internal constant RLP_EMPTY_LIST = 0xc0;

    // ── Errors ───────────────────────────────────────────────────────────────
    /// @dev The trust anchor is not exactly {TRUST_ANCHOR_LENGTH} bytes.
    error InvalidTrustAnchor();
    /// @dev The bundle payload is empty, or it, a rotation, a delivery, a config manifest proof or a
    ///      finalized execution item has the wrong field count, or it carries neither a rotation nor a
    ///      delivery.
    error InvalidBundlePayload();
    /// @dev A beacon header item is not a 5-field RLP list.
    error InvalidBeaconHeader();
    /// @dev A sync aggregate is not `[bits, 256-byte signature]`, or (raised by the verifier) its
    ///      bits are not one per member of the preset's committee: 64 bytes on mainnet.
    error InvalidSyncAggregate();
    /// @dev A config or rotation committee is not `[32-byte pubkeys root, 128-byte aggregate]`.
    error InvalidCommittee();
    /// @dev An SSZ branch item does not hold exactly the expected number of 32-byte siblings.
    error InvalidBranch();
    /// @dev A slot or proposer index does not fit a `uint64`.
    error Uint64Overflow();
    /// @dev The payload carries more rotations than the verifier accepts in one bundle.
    error TooManyRotations(uint256 count, uint256 max);
    /// @dev Exactly one of `manifestStorageProof` and `manifestPreimage` is present.
    error ManifestPairMismatch();
    /// @dev The config payload list does not have 9 fields, or its fork version is not 4 bytes.
    error InvalidConfigPayload();
    /// @dev An execution header is not a single RLP list whose item 3 (`stateRoot`) is a 32-byte string.
    error InvalidExecutionHeader();

    // ── Types ────────────────────────────────────────────────────────────────
    /// @dev A sync committee as the anchor stores it.
    struct Committee {
        bytes aggregatePubkey;
        bytes32 root;
    }

    /// @dev `current` is trusted for `period`, `next` for `period + 1`.
    struct TrustAnchor {
        bytes32 gvr;
        bytes4 forkVersion;
        bytes32 channelId;
        bytes32 codeHash;
        uint64 period;
        Committee current;
        Committee next;
    }

    /// @dev A sync aggregate over `attestedHeader`, whose state names `finalizedHeader` through
    ///      `finalityBranch`.
    struct SignedFinality {
        ClprBeaconSpec.BeaconBlockHeader attestedHeader;
        ClprBeaconSpec.SyncAggregate syncAggregate;
        Memory.Slice nonSignerProofs;
        ClprBeaconSpec.BeaconBlockHeader finalizedHeader;
        bytes32[] finalityBranch;
    }

    struct CommitteeRotation {
        SignedFinality signedFinality;
        bytes32 nextCommitteePubkeysRoot;
        bytes nextCommitteeAggregate;
        bytes32[] nextCommitteeBranch;
    }

    struct MessageDelivery {
        SignedFinality signedFinality;
        uint64 signatureSlot;
        /// @dev RLP execution block header; its keccak256 is proven against
        ///      `signedFinality.finalizedHeader.bodyRoot` by `executionBlockHashBranch`.
        bytes executionHeader;
        bytes32[] executionBlockHashBranch;
        Memory.Slice accountProof;
        Memory.Slice storageProofs;
        bytes bundleContent;
        Memory.Slice manifestStorageProof;
        /// @dev Empty when the delivery carries no endpoint-manifest update.
        bytes manifestPreimage;
    }

    /// @dev A `verifyConfig` payload with every shape checked. The aggregates are not curve-checked,
    ///      the branches are not folded and the sync aggregate is not verified here.
    ///      `current` is opened under `anchorHeader`; `next` under `updateHeader`, which `current` signs.
    struct ConfigPayload {
        ClprBeaconSpec.BeaconBlockHeader anchorHeader;
        Committee current;
        bytes32[] currentBranch;
        ClprBeaconSpec.BeaconBlockHeader updateHeader;
        ClprBeaconSpec.SyncAggregate syncAggregate;
        Memory.Slice nonSignerProofs;
        Committee next;
        bytes32[] nextBranch;
        bytes32 gvr;
        bytes4 forkVersion;
        bytes ledgerConfiguration;
        bytes32 codeHash;
    }

    struct ConfigManifestProof {
        SignedFinality signedFinality;
        uint64 signatureSlot;
        bytes executionHeader;
        bytes32[] executionBlockHashBranch;
        Memory.Slice accountProof;
        Memory.Slice manifestStorageProof;
        bytes manifestPreimage;
    }

    // ─────────────────────────────────────────────────────────────────────────
    //   Config payload
    // ─────────────────────────────────────────────────────────────────────────

    /// @notice Decode a `verifyConfig` payload.
    function decodeConfig(bytes calldata config) internal pure returns (ConfigPayload memory c) {
        bytes memory configMem = config;
        Memory.Slice[] memory f = RLP.decodeList(configMem);
        if (f.length != CONFIG_FIELDS) revert InvalidConfigPayload();
        bytes memory forkVersion = RLP.readBytes(f[CONFIG_IDX_FORK_VERSION]);
        if (forkVersion.length != FORK_VERSION_LENGTH) revert InvalidConfigPayload();

        c.anchorHeader = decodeBeaconHeader(f[CONFIG_IDX_ANCHOR_HEADER]);
        (c.current.root, c.current.aggregatePubkey) = decodeCommitteeCommitment(f[CONFIG_IDX_COMMITTEE]);
        c.currentBranch = decodeBranch(f[CONFIG_IDX_COMMITTEE_BRANCH], ClprBeaconSpec.CURRENT_SYNC_COMMITTEE_DEPTH);
        c.updateHeader = decodeBeaconHeader(f[CONFIG_IDX_UPDATE_HEADER]);
        c.syncAggregate = decodeSyncAggregate(f[CONFIG_IDX_SYNC_AGGREGATE]);
        c.nonSignerProofs = f[CONFIG_IDX_NON_SIGNER_PROOFS];
        (c.next.root, c.next.aggregatePubkey) = decodeCommitteeCommitment(f[CONFIG_IDX_NEXT_COMMITTEE]);
        c.nextBranch = decodeBranch(f[CONFIG_IDX_NEXT_COMMITTEE_BRANCH], ClprBeaconSpec.NEXT_SYNC_COMMITTEE_DEPTH);
        c.gvr = RLP.readBytes32(f[CONFIG_IDX_GVR]);
        // forge-lint: disable-next-line(unsafe-typecast)
        c.forkVersion = bytes4(forkVersion);
        c.ledgerConfiguration = RLP.readBytes(f[CONFIG_IDX_LEDGER]);
        c.codeHash = RLP.readBytes32(f[CONFIG_IDX_CODE_HASH]);
    }

    // ─────────────────────────────────────────────────────────────────────────
    //   Bundle payload
    // ─────────────────────────────────────────────────────────────────────────

    /// @notice Decode an `EthBundlePayload`: the delivery in full, the rotations as raw items for
    ///         {decodeRotation}.
    /// @dev The delivery item may be absent when at least one rotation is present: a verifier that is many periods behind catches up on rotations
    ///      alone.
    function decodeBundlePayload(bytes calldata payload, uint256 maxRotations)
        internal
        pure
        returns (Memory.Slice[] memory rotationItems, MessageDelivery memory delivery, bool hasDelivery)
    {
        if (payload.length == 0) revert InvalidBundlePayload();
        bytes memory payloadMem = payload;
        Memory.Slice[] memory top = RLP.decodeList(payloadMem);
        hasDelivery = top.length == PAYLOAD_FIELDS;
        if (!hasDelivery && top.length != PAYLOAD_FIELDS_WITHOUT_DELIVERY) revert InvalidBundlePayload();

        rotationItems = RLP.readList(top[IDX_ROTATIONS]);
        if (rotationItems.length > maxRotations) revert TooManyRotations(rotationItems.length, maxRotations);
        if (hasDelivery) delivery = _decodeDelivery(top[IDX_DELIVERY]);
        else if (rotationItems.length == 0) revert InvalidBundlePayload();
    }

    /// @notice Decode a config-time endpoint-manifest proof.
    function decodeConfigManifestProof(bytes calldata proof) internal pure returns (ConfigManifestProof memory) {
        bytes memory proofMem = proof;
        Memory.Slice[] memory f = RLP.decodeList(proofMem);
        if (f.length != CONFIG_MANIFEST_PROOF_FIELDS) revert InvalidBundlePayload();
        (
            ClprBeaconSpec.BeaconBlockHeader memory finalizedHeader,
            bytes memory executionHeader,
            bytes32[] memory executionBlockHashBranch
        ) = _decodeFinalizedExecution(f[SF_IDX_FINALIZED]);
        return ConfigManifestProof({
            signedFinality: _decodeSignedFinality(f, finalizedHeader),
            signatureSlot: readUint64(f[SF_IDX_SIGNATURE_SLOT]),
            executionHeader: executionHeader,
            executionBlockHashBranch: executionBlockHashBranch,
            accountProof: f[CM_IDX_ACCOUNT_PROOF],
            manifestStorageProof: f[CM_IDX_MANIFEST_STORAGE_PROOF],
            manifestPreimage: RLP.readBytes(f[CM_IDX_MANIFEST_PREIMAGE])
        });
    }

    /// @notice Decode one `CommitteeRotation` item of a bundle payload.
    function decodeRotation(Memory.Slice item) internal pure returns (CommitteeRotation memory) {
        Memory.Slice[] memory f = RLP.readList(item);
        if (f.length != ROTATION_FIELDS) revert InvalidBundlePayload();
        (bytes32 nextCommitteePubkeysRoot, bytes memory nextCommitteeAggregate) =
            decodeCommitteeCommitment(f[ROT_IDX_NEXT_COMMITTEE]);
        return CommitteeRotation({
            signedFinality: SignedFinality({
                attestedHeader: decodeBeaconHeader(f[ROT_IDX_ATTESTED_HEADER]),
                syncAggregate: decodeSyncAggregate(f[ROT_IDX_SYNC_AGGREGATE]),
                nonSignerProofs: f[ROT_IDX_NON_SIGNER_PROOFS],
                finalizedHeader: decodeBeaconHeader(f[ROT_IDX_FINALIZED]),
                finalityBranch: decodeBranch(f[ROT_IDX_FINALITY_BRANCH], ClprBeaconSpec.FINALIZED_ROOT_DEPTH)
            }),
            nextCommitteePubkeysRoot: nextCommitteePubkeysRoot,
            nextCommitteeAggregate: nextCommitteeAggregate,
            nextCommitteeBranch: decodeBranch(
                f[ROT_IDX_NEXT_COMMITTEE_BRANCH], ClprBeaconSpec.NEXT_SYNC_COMMITTEE_DEPTH
            )
        });
    }

    function _decodeDelivery(Memory.Slice item) private pure returns (MessageDelivery memory) {
        Memory.Slice[] memory f = RLP.readList(item);
        if (f.length != DELIVERY_FIELDS) revert InvalidBundlePayload();
        (
            ClprBeaconSpec.BeaconBlockHeader memory finalizedHeader,
            bytes memory executionHeader,
            bytes32[] memory executionBlockHashBranch
        ) = _decodeFinalizedExecution(f[SF_IDX_FINALIZED]);
        MessageDelivery memory d = MessageDelivery({
            signedFinality: _decodeSignedFinality(f, finalizedHeader),
            signatureSlot: readUint64(f[SF_IDX_SIGNATURE_SLOT]),
            executionHeader: executionHeader,
            executionBlockHashBranch: executionBlockHashBranch,
            accountProof: f[DEL_IDX_ACCOUNT_PROOF],
            storageProofs: f[DEL_IDX_STORAGE_PROOFS],
            bundleContent: RLP.readBytes(f[DEL_IDX_BUNDLE_CONTENT]),
            manifestStorageProof: f[DEL_IDX_MANIFEST_STORAGE_PROOF],
            manifestPreimage: RLP.readBytes(f[DEL_IDX_MANIFEST_PREIMAGE])
        });
        bool proofAbsent = _firstByte(d.manifestStorageProof) == RLP_EMPTY_LIST;
        if (proofAbsent != (d.manifestPreimage.length == 0)) revert ManifestPairMismatch();
        return d;
    }

    function _decodeSignedFinality(Memory.Slice[] memory f, ClprBeaconSpec.BeaconBlockHeader memory finalizedHeader)
        private
        pure
        returns (SignedFinality memory)
    {
        return SignedFinality({
            attestedHeader: decodeBeaconHeader(f[SF_IDX_ATTESTED_HEADER]),
            syncAggregate: decodeSyncAggregate(f[SF_IDX_SYNC_AGGREGATE]),
            nonSignerProofs: f[SF_IDX_NON_SIGNER_PROOFS],
            finalizedHeader: finalizedHeader,
            finalityBranch: decodeBranch(f[SF_IDX_FINALITY_BRANCH], ClprBeaconSpec.FINALIZED_ROOT_DEPTH)
        });
    }

    function _decodeFinalizedExecution(Memory.Slice item)
        private
        pure
        returns (
            ClprBeaconSpec.BeaconBlockHeader memory finalizedHeader,
            bytes memory executionHeader,
            bytes32[] memory executionBlockHashBranch
        )
    {
        Memory.Slice[] memory f = RLP.readList(item);
        if (f.length != FINALIZED_EXECUTION_FIELDS) revert InvalidBundlePayload();
        return
            (
                decodeBeaconHeader(f[0]),
                RLP.readBytes(f[2]),
                decodeBranch(f[1], ClprBeaconSpec.EXECUTION_BLOCK_HASH_DEPTH)
            );
    }

    /// @notice The `stateRoot` of an RLP execution block header.
    /// @dev The field count is not pinned: execution forks append header fields, and `stateRoot`
    ///      stays item 3 (`parentHash, ommersHash, coinbase, stateRoot, …`). This only parses: callers
    ///      must bind the bytes to a proven block hash first.
    function executionHeaderStateRoot(bytes memory executionHeader) internal pure returns (bytes32) {
        (uint256 ptr, uint256 end) = RlpCursor.bounds(Memory.asSlice(executionHeader));
        (uint256 cursor, uint256 listLen, bool isList) = RlpCursor.head(ptr, end);
        if (!isList || cursor + listLen != end) revert InvalidExecutionHeader();
        uint256 itemPtr;
        uint256 itemLen;
        for (uint256 i = 0; i <= EXECUTION_HEADER_IDX_STATE_ROOT; i++) {
            if (cursor >= end) revert InvalidExecutionHeader();
            (itemPtr, itemLen, isList) = RlpCursor.head(cursor, end);
            cursor = itemPtr + itemLen;
        }
        if (isList || itemLen != 32) revert InvalidExecutionHeader();
        return RlpCursor.word(itemPtr);
    }

    // ─────────────────────────────────────────────────────────────────────────
    //   Shared item decoders
    // ─────────────────────────────────────────────────────────────────────────

    /// @dev Decode a config or rotation `[pubkeysRoot, aggregate]` committee; the aggregate is uncompressed.
    function decodeCommitteeCommitment(Memory.Slice committeeItem)
        internal
        pure
        returns (bytes32 pubkeysRoot, bytes memory aggregatePubkey)
    {
        Memory.Slice[] memory committee = RLP.readList(committeeItem);
        if (committee.length != COMMITTEE_FIELDS) revert InvalidCommittee();
        bytes memory root = RLP.readBytes(committee[0]);
        if (root.length != 32) revert InvalidCommittee();
        // forge-lint: disable-next-line(unsafe-typecast)
        pubkeysRoot = bytes32(root);
        aggregatePubkey = RLP.readBytes(committee[1]);
        if (aggregatePubkey.length != BLS_PUBKEY_LENGTH) revert InvalidCommittee();
    }

    function decodeBeaconHeader(Memory.Slice headerItem)
        internal
        pure
        returns (ClprBeaconSpec.BeaconBlockHeader memory header)
    {
        Memory.Slice[] memory fields = RLP.readList(headerItem);
        if (fields.length != HEADER_FIELDS) revert InvalidBeaconHeader();
        header.slot = readUint64(fields[0]);
        header.proposerIndex = readUint64(fields[1]);
        header.parentRoot = RLP.readBytes32(fields[2]);
        header.stateRoot = RLP.readBytes32(fields[3]);
        header.bodyRoot = RLP.readBytes32(fields[4]);
    }

    function decodeSyncAggregate(Memory.Slice item) internal pure returns (ClprBeaconSpec.SyncAggregate memory agg) {
        Memory.Slice[] memory f = RLP.readList(item);
        if (f.length != SYNC_AGGREGATE_FIELDS) revert InvalidSyncAggregate();
        agg.bits = RLP.readBytes(f[0]);
        agg.signature = RLP.readBytes(f[1]);
        if (agg.signature.length != BLS_SIGNATURE_LENGTH) revert InvalidSyncAggregate();
    }

    function decodeBranch(Memory.Slice branchItem, uint256 expectedDepth)
        internal
        pure
        returns (bytes32[] memory branch)
    {
        Memory.Slice[] memory items = RLP.readList(branchItem);
        if (items.length != expectedDepth) revert InvalidBranch();
        branch = new bytes32[](expectedDepth);
        for (uint256 i = 0; i < expectedDepth; i++) {
            branch[i] = RLP.readBytes32(items[i]);
        }
    }

    function readUint64(Memory.Slice item) private pure returns (uint64) {
        uint256 v = RLP.readUint256(item);
        if (v > type(uint64).max) revert Uint64Overflow();
        // forge-lint: disable-next-line(unsafe-typecast)
        return uint64(v);
    }

    /// @dev The `key ‖ proof` payload of one non-signer entry in a committee tree of `depth`. The
    ///      entry must be a canonical RLP string, `0xb8 len` below 256 bytes and `0xb9 len16` from 256
    ///      (`0xb901a0` on mainnet); checked in place so the payload is read as a slice, not copied.
    function nonSignerEntry(Memory.Slice item, uint256 depth) internal pure returns (bool ok, Memory.Slice entry) {
        uint256 entryLength = ClprCommitteeMerkle.entryLength(depth);
        uint256 prefixLength = entryLength < 256 ? 2 : 3;
        uint256 expectedPrefix = ((0xb6 + prefixLength) << (8 * (prefixLength - 1))) | entryLength;
        if (
            Memory.length(item) != prefixLength + entryLength
                || uint256(Memory.load(item, 0)) >> (256 - 8 * prefixLength) != expectedPrefix
        ) {
            return (false, entry);
        }
        return (true, Memory.slice(item, prefixLength));
    }

    // ─────────────────────────────────────────────────────────────────────────
    //   Trust anchor
    // ─────────────────────────────────────────────────────────────────────────

    function decodeTrustAnchor(bytes calldata trustAnchor) internal pure returns (TrustAnchor memory) {
        if (trustAnchor.length != TRUST_ANCHOR_LENGTH) revert InvalidTrustAnchor();
        return TrustAnchor({
            gvr: bytes32(trustAnchor[ANCHOR_OFFSET_GVR:ANCHOR_OFFSET_GVR + 32]),
            forkVersion: bytes4(
                trustAnchor[ANCHOR_OFFSET_FORK_VERSION:ANCHOR_OFFSET_FORK_VERSION + FORK_VERSION_LENGTH]
            ),
            channelId: bytes32(trustAnchor[ANCHOR_OFFSET_CHANNEL_ID:ANCHOR_OFFSET_CHANNEL_ID + 32]),
            codeHash: bytes32(trustAnchor[ANCHOR_OFFSET_CODE_HASH:ANCHOR_OFFSET_CODE_HASH + 32]),
            period: uint64(bytes8(trustAnchor[ANCHOR_OFFSET_PERIOD:ANCHOR_OFFSET_PERIOD + PERIOD_BYTE_LENGTH])),
            current: _decodeCommitteeSlot(trustAnchor, ANCHOR_OFFSET_COMMITTEES),
            next: _decodeCommitteeSlot(trustAnchor, ANCHOR_OFFSET_COMMITTEES + COMMITTEE_STRIDE)
        });
    }

    /// @dev Both committees' aggregates must be {BLS_PUBKEY_LENGTH} bytes; callers pass decoded,
    ///      length-checked keys.
    function encodeTrustAnchor(TrustAnchor memory a) internal pure returns (bytes memory) {
        return abi.encodePacked(
            a.gvr,
            a.forkVersion,
            a.channelId,
            a.codeHash,
            a.period,
            a.current.aggregatePubkey,
            a.current.root,
            a.next.aggregatePubkey,
            a.next.root
        );
    }

    function periodId(uint64 period) internal pure returns (bytes memory) {
        return abi.encodePacked(period);
    }

    // ─────────────────────────────────────────────────────────────────────────
    //   Helpers
    // ─────────────────────────────────────────────────────────────────────────

    function _decodeCommitteeSlot(bytes calldata trustAnchor, uint256 off) private pure returns (Committee memory) {
        return Committee({
            aggregatePubkey: trustAnchor[off:off + BLS_PUBKEY_LENGTH],
            root: bytes32(trustAnchor[off + BLS_PUBKEY_LENGTH:off + COMMITTEE_STRIDE])
        });
    }

    /// @dev First RLP prefix byte of an item: `0xc0` is an empty list.
    function _firstByte(Memory.Slice item) private pure returns (uint8) {
        // forge-lint: disable-next-line(unsafe-typecast)
        return uint8(bytes1(Memory.load(item, 0)));
    }
}
