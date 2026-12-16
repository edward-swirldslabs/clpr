// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {Test} from "forge-std/Test.sol";
import {ClprBeaconSpec} from "@hiero-ledger/clpr/verifiers/proof/beacon/ClprBeaconSpec.sol";
import {ClprBeaconBls} from "@hiero-ledger/clpr/verifiers/proof/beacon/ClprBeaconBls.sol";
import {ClprBeaconSsz} from "@hiero-ledger/clpr/verifiers/proof/beacon/ClprBeaconSsz.sol";
import {EthMainnetCodec} from "@hiero-ledger/clpr/verifiers/evm/ethereum/EthMainnetCodec.sol";
import {ClprBls12381} from "@hiero-ledger/clpr/verifiers/proof/beacon/ClprBls12381.sol";
import {RLP} from "@openzeppelin/contracts/utils/RLP.sol";
import {ClprCommitteeMerkle} from "@hiero-ledger/clpr/verifiers/proof/beacon/ClprCommitteeMerkle.sol";

/// @dev Shared fixtures for every Ethereum-verifier suite — unit, window, gas benchmark and
///      compliance. One home, so the fixture the correctness tests verify is the same one the gas
///      benchmarks measure and the compliance adapter feeds to the verifier.
abstract contract EthCommitteeFixtures is Test {
    uint256 internal constant SYNC_COMMITTEE_SIZE = 512;
    uint256 internal constant SUPERMAJORITY = 342; // ceil(2/3 · 512)
    /// Mirrors EthMainnetVerifier's mainnet preset: SLOTS_PER_EPOCH(32) × EPOCHS_PER_PERIOD(256).
    uint64 internal constant SLOTS_PER_SYNC_COMMITTEE_PERIOD = 8192;

    // Anchor scalars the builders below anchor against, shared by every Ethereum-verifier suite.
    bytes4 internal constant FORK_VERSION = 0x07000000; // Gloas mainnet, the fork ClprBeaconSpec targets
    bytes32 internal constant GVR = bytes32(uint256(0x9999));
    bytes32 internal constant CHANNEL_ID = bytes32(uint256(0xC04EC));
    bytes32 internal constant SERVICE_CODE_HASH = bytes32(uint256(0xC0DE));

    // BLS12-381 G1 generator (ZCash/Ethereum serialization): member 0 of committee 1.
    bytes internal constant G1_GEN_X =
        hex"17f1d3a73197d7942695638c4fa9ac0fc3688c4f9774b905a14e3a3f171bac586c55e83ff97a1aeffb3af00adb22c6bb";
    bytes internal constant G1_GEN_Y =
        hex"08b3f481e3aaa0f1a09e30ed741d8ae4fcf5e095d5d00af600db18cb2c04b3edd03cc744a2888ae40caa232946c5e7e1";
    bytes internal constant G1_GEN_COMPRESSED =
        hex"97f1d3a73197d7942695638c4fa9ac0fc3688c4f9774b905a14e3a3f171bac586c55e83ff97a1aeffb3af00adb22c6bb";
    bytes internal constant G1_GEN_Y_NEG =
        hex"114d1d6855d545a8aa7d76c8cf2e21f267816aef1db507c96655b9d5caac42364e6f38ba0ecb751bad54dcd6b939c2ca";

    bytes internal genUncompressed; // 128-byte EIP-2537 uncompressed G1 generator (pad16‖x‖pad16‖y)

    function setUp() public virtual {
        genUncompressed = abi.encodePacked(bytes16(0), G1_GEN_X, bytes16(0), G1_GEN_Y);
    }

    /// @dev Depth of every committee the builders below produce: mainnet's 9 (512 members) unless a
    ///      suite overrides it. Secrets keep a stride of {SYNC_COMMITTEE_SIZE}, so keys stay distinct
    ///      at any smaller size.
    function _committeeDepth() internal pure virtual returns (uint256) {
        return ClprCommitteeMerkle.DEPTH;
    }

    function _committeeSize() internal pure returns (uint256) {
        return ClprCommitteeMerkle.committeeSize(_committeeDepth());
    }

    /// @dev `scalar · G1`.
    function _memberKey(uint256 scalar) internal view returns (bytes memory) {
        (bool ok, bytes memory out) =
            ClprBls12381.BLS12_G1MSM.staticcall(abi.encodePacked(genUncompressed, bytes32(scalar)));
        assertTrue(ok, "G1MSM member key failed");
        assertEq(out.length, 128, "member key length");
        return out;
    }

    /// @dev Member `i` of committee `sk` holds secret `(sk - 1)·512 + i + 1`: every key differs, within
    ///      a committee and across committees, and member 0 of committee 1 is the generator.
    function _secret(uint256 sk, uint256 i) internal pure returns (uint256) {
        return (sk - 1) * SYNC_COMMITTEE_SIZE + i + 1;
    }

    /// @dev Uncompressed keys of members `from .. from + n - 1` of committee `sk`. Consecutive secrets
    ///      differ by one, so each key after the first is one G1ADD.
    function _memberKeys(uint256 sk, uint256 from, uint256 n) internal view returns (bytes[] memory keys) {
        keys = new bytes[](n);
        if (n == 0) return keys;
        keys[0] = _memberKey(_secret(sk, from));
        for (uint256 i = 1; i < n; i++) {
            keys[i] = ClprBls12381.g1Add(keys[i - 1], genUncompressed);
        }
    }

    /// The first `n` members of committee 1, uncompressed.
    function _uncompressedKeys(uint256 n) internal view returns (bytes[] memory keys) {
        return _uncompressedKeys(n, 1);
    }

    /// The first `n` members of committee `sk`, uncompressed.
    function _uncompressedKeys(uint256 n, uint256 sk) internal view returns (bytes[] memory keys) {
        return _memberKeys(sk, 0, n);
    }

    /// The last `count` members of committee `sk`: the non-signers when {_bits} sets the first
    /// `size - count`.
    function _nonSignerKeys(uint256 count, uint256 sk) internal view returns (bytes[] memory keys) {
        return _memberKeys(sk, _committeeSize() - count, count);
    }

    /// The first `n` members of committee 1, compressed (48 bytes).
    function _compressedKeys(uint256 n) internal view returns (bytes[] memory keys) {
        return _compressedKeys(n, 1);
    }

    /// The first `n` members of committee `sk`, compressed (48 bytes).
    function _compressedKeys(uint256 n, uint256 sk) internal view returns (bytes[] memory keys) {
        keys = _memberKeys(sk, 0, n);
        for (uint256 i = 0; i < n; i++) {
            keys[i] = ClprBls12381.compressG1(keys[i]);
        }
    }

    /// Aggregate signature over `signingRoot` by the first `n` members of committee 1.
    function _aggSig(bytes32 signingRoot, uint256 n) internal view returns (bytes memory) {
        return _aggSig(signingRoot, n, 1);
    }

    /// Aggregate signature over `signingRoot` by the first `n` members of committee `sk`.
    function _aggSig(bytes32 signingRoot, uint256 n, uint256 sk) internal view returns (bytes memory) {
        return _aggSigOf(signingRoot, n * (sk - 1) * SYNC_COMMITTEE_SIZE + n * (n + 1) / 2);
    }

    /// Aggregate signature `scalar · H(signingRoot)` via the EIP-2537 G2MSM precompile, where `scalar`
    /// is the sum of the signers' secrets.
    function _aggSigOf(bytes32 signingRoot, uint256 scalar) internal view returns (bytes memory) {
        bytes memory h = ClprBeaconBls.hashToG2(signingRoot); // 256-byte uncompressed G2
        (bool ok, bytes memory out) = ClprBls12381.BLS12_G2MSM.staticcall(abi.encodePacked(h, bytes32(scalar)));
        assertTrue(ok, "G2MSM failed");
        assertEq(out.length, 256, "sig length");
        return out;
    }

    /// Full-committee aggregate pubkey of committee 1.
    function _committeeAggregate() internal view returns (bytes memory) {
        return _committeeAggregate(1);
    }

    /// Full-committee aggregate pubkey of committee `sk`: the sum of its members' secrets, times G1.
    function _committeeAggregate(uint256 sk) internal view returns (bytes memory) {
        return _memberKey(_committeeSecret(sk));
    }

    function _committeeSecret(uint256 sk) internal pure returns (uint256) {
        uint256 n = _committeeSize();
        return n * (sk - 1) * SYNC_COMMITTEE_SIZE + n * (n + 1) / 2;
    }

    // ── Non-signer proofs ─────────────────────────────────────────────────────

    /// @dev The SSZ `pubkeys` tree of `keys`, built here rather than by {ClprCommitteeMerkle}:
    ///      `levels[0]` holds the leaves `sha256(compressed48 ‖ 16 zero bytes)`, `levels[depth]` the root.
    function _pubkeysLevels(bytes[] memory keys) internal pure returns (bytes32[][] memory levels) {
        levels = new bytes32[][](_committeeDepth() + 1);
        levels[0] = new bytes32[](keys.length);
        for (uint256 i = 0; i < keys.length; i++) {
            levels[0][i] = sha256(abi.encodePacked(ClprBls12381.compressG1(keys[i]), bytes16(0)));
        }
        for (uint256 d = 1; d < levels.length; d++) {
            bytes32[] memory below = levels[d - 1];
            levels[d] = new bytes32[](below.length / 2);
            for (uint256 j = 0; j < levels[d].length; j++) {
                levels[d][j] = sha256(abi.encodePacked(below[2 * j], below[2 * j + 1]));
            }
        }
    }

    /// @dev SSZ `pubkeys` root over a committee of uncompressed keys, from the production leaf
    ///      `ClprCommitteeMerkle.leaf`. The contracts only ever receive this root, never derive it.
    function _committeeMerkleRoot(bytes[] memory keys) internal view returns (bytes32) {
        require(keys.length == _committeeSize(), "committee must have _committeeSize() keys");
        bytes32[] memory leaves = new bytes32[](keys.length);
        for (uint256 i = 0; i < keys.length; i++) {
            leaves[i] = ClprCommitteeMerkle.leaf(keys[i]);
        }
        return _merkleize(leaves);
    }

    /// @dev `key ‖ depth bottom-up siblings` entries for members `indices` of committee `sk`, in order.
    function _nonSignerEntries(uint256 sk, uint256[] memory indices) internal view returns (bytes[] memory entries) {
        entries = new bytes[](indices.length);
        if (indices.length == 0) return entries;
        bytes[] memory keys = _memberKeys(sk, 0, _committeeSize());
        bytes32[][] memory levels = _pubkeysLevels(keys);
        for (uint256 k = 0; k < indices.length; k++) {
            bytes memory entry = keys[indices[k]];
            uint256 idx = indices[k];
            for (uint256 d = 0; d + 1 < levels.length; d++) {
                entry = abi.encodePacked(entry, levels[d][idx ^ 1]);
                idx >>= 1;
            }
            entries[k] = entry;
        }
    }

    /// @dev The `nonSignerProofs` RLP list carrying `entries`.
    function _nonSignerListOf(bytes[] memory entries) internal pure returns (bytes memory) {
        bytes[] memory encoded = new bytes[](entries.length);
        for (uint256 k = 0; k < entries.length; k++) {
            encoded[k] = RLP.encode(entries[k]);
        }
        return RLP.encode(encoded);
    }

    /// @dev Indices `size - count .. size - 1`: the clear bits of {_bits}`(size - count)`.
    function _lastIndices(uint256 count) internal pure returns (uint256[] memory out) {
        out = new uint256[](count);
        for (uint256 k = 0; k < count; k++) {
            out[k] = _committeeSize() - count + k;
        }
    }

    /// RLP `[pubkeys, aggregate]` full-key committee list.
    function _encodeCommittee(bytes[] memory pubkeys, bytes memory agg) internal pure returns (bytes memory) {
        bytes[] memory enc = new bytes[](pubkeys.length);
        for (uint256 i = 0; i < pubkeys.length; i++) {
            enc[i] = RLP.encode(pubkeys[i]);
        }
        bytes[] memory items = new bytes[](2);
        items[0] = RLP.encode(enc); // already-encoded pubkeys list
        items[1] = RLP.encode(agg);
        return RLP.encode(items);
    }

    /// RLP `[pubkeysRoot, aggregate]` — a rotation's next committee as `EthMainnetCodec.decodeCommitteeCommitment` expects.
    function _encodeCommitteeCommitment(bytes32 pubkeysRoot, bytes memory agg) internal pure returns (bytes memory) {
        bytes[] memory items = new bytes[](2);
        items[0] = RLP.encode(abi.encodePacked(pubkeysRoot));
        items[1] = RLP.encode(agg);
        return RLP.encode(items);
    }

    /// A participation bitvector with every bit set (full participation).
    function _allOneBits() internal pure returns (bytes memory bits) {
        bits = new bytes(_committeeSize() / 8);
        for (uint256 i = 0; i < bits.length; i++) {
            bits[i] = 0xff;
        }
    }

    /// Fold an SSZ leaf up to its root along `gindex`.
    function _foldSsz(bytes32 leaf, bytes32[] memory branch, uint256 gindex) internal pure returns (bytes32) {
        bytes32 computed = leaf;
        uint256 idx = gindex;
        for (uint256 i = 0; i < branch.length; i++) {
            computed = idx & 1 == 1
                ? sha256(abi.encodePacked(branch[i], computed))
                : sha256(abi.encodePacked(computed, branch[i]));
            idx >>= 1;
        }
        return computed;
    }

    /// The 428-byte window anchor trusting committee `currentSk` for `period` and `nextSk` for
    /// `period + 1`: `gvr ‖ forkVersion ‖ channelId ‖ codeHash ‖ period8 ‖ [aggregate128 ‖ root32] × 2`.
    function _anchor(uint64 period, uint256 currentSk, uint256 nextSk, bytes32 channelId, bytes32 codeHash)
        internal
        view
        returns (bytes memory)
    {
        return abi.encodePacked(
            GVR,
            FORK_VERSION,
            channelId,
            codeHash,
            period,
            _committeeAggregate(currentSk),
            _committeeMerkleRoot(_uncompressedKeys(_committeeSize(), currentSk)),
            _committeeAggregate(nextSk),
            _committeeMerkleRoot(_uncompressedKeys(_committeeSize(), nextSk))
        );
    }

    /// `Bitvector[size]`, LSB-first within each byte: the first `n` committee indices signed.
    function _bits(uint256 n) internal pure returns (bytes memory b) {
        b = new bytes(_committeeSize() / 8);
        for (uint256 i = 0; i < n; i++) {
            // casting to 'uint8' is safe because `2 ** (i & 7)` <= 128 and the byte is a uint8 already.
            // forge-lint: disable-next-line(unsafe-typecast)
            b[i >> 3] = bytes1(uint8(uint8(b[i >> 3]) | uint8(2 ** (i & 7))));
        }
    }

    /// The first slot of sync-committee period `period` (offset so it is never a boundary slot).
    function _slotIn(uint64 period) internal pure returns (uint64) {
        return period * SLOTS_PER_SYNC_COMMITTEE_PERIOD + 17;
    }

    /// RLP-encode an SSZ branch as `EthMainnetCodec.decodeBranch` expects: a list of 32-byte strings.
    function _encodeBranch(bytes32[] memory branch) internal pure returns (bytes memory) {
        bytes[] memory enc = new bytes[](branch.length);
        for (uint256 i = 0; i < branch.length; i++) {
            enc[i] = RLP.encode(abi.encodePacked(branch[i]));
        }
        return RLP.encode(enc);
    }

    /// @dev SSZ merkleization of a power-of-two list of leaves: `parent = sha256(left ‖ right)`.
    function _merkleize(bytes32[] memory leaves) internal pure returns (bytes32) {
        uint256 n = leaves.length;
        require(n != 0 && n & (n - 1) == 0, "leaf count must be a power of two");
        bytes32[] memory level = leaves;
        while (n > 1) {
            n >>= 1;
            bytes32[] memory up = new bytes32[](n);
            for (uint256 i = 0; i < n; i++) {
                up[i] = sha256(abi.encodePacked(level[2 * i], level[2 * i + 1]));
            }
            level = up;
        }
        return level[0];
    }

    /// Test-side reference: SSZ `hash_tree_root(SyncCommittee)` from the COMPRESSED 48-byte keys —
    /// the beacon-native encoding the `next_sync_committee` proof commits to. Production derives the
    /// `pubkeys` root from uncompressed keys (`_committeeMerkleRoot`); this independent replica
    /// cross-checks it and builds the `next_sync_committee` leaf of synthetic beacon states.
    function _committeeRootFromCompressed(bytes[] memory compressed, bytes memory compressedAgg)
        internal
        pure
        returns (bytes32)
    {
        bytes32[] memory leaves = new bytes32[](compressed.length);
        for (uint256 i = 0; i < compressed.length; i++) {
            leaves[i] = sha256(abi.encodePacked(compressed[i], bytes16(0))); // pad64(pubkey48)
        }
        bytes32 pubkeysRoot = _merkleize(leaves);
        return sha256(abi.encodePacked(pubkeysRoot, sha256(abi.encodePacked(compressedAgg, bytes16(0)))));
    }

    // ── verifyConfig payload ─────────────────────────────────────────────────

    /// SSZ `hash_tree_root(SyncCommittee)` of committee `sk`, from the test-side compressed replica.
    function _syncCommitteeLeaf(uint256 sk) internal view returns (bytes32) {
        return _committeeRootFromCompressed(
            _compressedKeys(_committeeSize(), sk), ClprBls12381.compressG1(_committeeAggregate(sk))
        );
    }

    /// @dev Inputs to a `verifyConfig` payload. `currentSk`'s committee is opened under the anchor
    ///      header at `anchorSlot`, `nextSk`'s under the update header at `updateSlot`, and the first
    ///      `signers` members of committee `signerSk` sign the update header.
    struct ConfigSpec {
        uint64 anchorSlot;
        uint64 updateSlot;
        uint256 currentSk;
        uint256 nextSk;
        uint256 signerSk;
        uint256 signers;
        bytes forkVersion;
        bytes ledgerConfiguration;
        bytes32 codeHash;
    }

    /// Partial `BeaconState` holding only `leaf` at `gindex`; every other node is a tagged synthetic hash.
    function _configStateTree(uint256 gindex, bytes32 leaf, string memory tag)
        internal
        pure
        returns (bytes32 stateRoot, bytes32[] memory branch)
    {
        uint256[] memory gindices = new uint256[](1);
        gindices[0] = gindex;
        bytes32[] memory leaves = new bytes32[](1);
        leaves[0] = leaf;
        bytes32[][] memory branches;
        (stateRoot, branches) = _sparseTree(gindices, leaves, tag);
        branch = branches[0];
    }

    /// A partial SSZ tree holding `leaves[i]` at `gindices[i]`. Every node whose subtree holds no leaf
    /// is `keccak256(tag, gindex)`. Returns the root and each leaf's bottom-up branch. No gindex may
    /// be an ancestor of another.
    function _sparseTree(uint256[] memory gindices, bytes32[] memory leaves, string memory tag)
        internal
        pure
        returns (bytes32 root, bytes32[][] memory branches)
    {
        root = _sparseNode(1, gindices, leaves, tag);
        branches = new bytes32[][](gindices.length);
        for (uint256 i = 0; i < gindices.length; i++) {
            uint256 depth = _floorLog2(gindices[i]);
            branches[i] = new bytes32[](depth);
            for (uint256 d = 0; d < depth; d++) {
                branches[i][d] = _sparseNode((gindices[i] >> d) ^ 1, gindices, leaves, tag);
            }
        }
    }

    function _sparseNode(uint256 gindex, uint256[] memory gindices, bytes32[] memory leaves, string memory tag)
        private
        pure
        returns (bytes32)
    {
        bool hasLeafBelow;
        uint256 depth = _floorLog2(gindex);
        for (uint256 i = 0; i < gindices.length; i++) {
            if (gindices[i] == gindex) return leaves[i];
            uint256 leafDepth = _floorLog2(gindices[i]);
            if (leafDepth > depth && gindices[i] >> (leafDepth - depth) == gindex) hasLeafBelow = true;
        }
        if (!hasLeafBelow) return keccak256(abi.encodePacked(tag, gindex));
        return sha256(
            abi.encodePacked(
                _sparseNode(2 * gindex, gindices, leaves, tag), _sparseNode(2 * gindex + 1, gindices, leaves, tag)
            )
        );
    }

    function _floorLog2(uint256 x) internal pure returns (uint256 n) {
        while (x > 1) {
            x >>= 1;
            n++;
        }
    }

    /// @dev A valid config: the update header sits one slot after the anchor and the whole `current`
    ///      committee signs it.
    function _configItems(
        uint64 slot,
        uint256 currentSk,
        uint256 nextSk,
        bytes memory forkVersion,
        bytes memory ledgerConfiguration,
        bytes32 codeHash
    ) internal view returns (bytes[] memory) {
        return _configItems(
            ConfigSpec({
                anchorSlot: slot,
                updateSlot: slot + 1,
                currentSk: currentSk,
                nextSk: nextSk,
                signerSk: currentSk,
                signers: _committeeSize(),
                forkVersion: forkVersion,
                ledgerConfiguration: ledgerConfiguration,
                codeHash: codeHash
            })
        );
    }

    function _configItems(ConfigSpec memory s) internal view returns (bytes[] memory cfg) {
        (bytes32 anchorStateRoot, bytes32[] memory currentBranch) = _configStateTree(
            ClprBeaconSpec.CURRENT_SYNC_COMMITTEE_GINDEX, _syncCommitteeLeaf(s.currentSk), "config-anchor-state"
        );
        (bytes32 updateStateRoot, bytes32[] memory nextBranch) = _configStateTree(
            ClprBeaconSpec.NEXT_SYNC_COMMITTEE_GINDEX, _syncCommitteeLeaf(s.nextSk), "config-update-state"
        );
        ClprBeaconSpec.BeaconBlockHeader memory update = ClprBeaconSpec.BeaconBlockHeader({
            slot: s.updateSlot,
            proposerIndex: 12,
            parentRoot: keccak256("config-update-parent"),
            stateRoot: updateStateRoot,
            bodyRoot: keccak256("config-update-body")
        });
        bytes32 signingRoot = ClprBeaconSsz.computeSigningRoot(
            ClprBeaconSsz.beaconBlockHeaderRoot(update),
            ClprBeaconSsz.computeSyncCommitteeDomain(bytes4(s.forkVersion), GVR)
        );

        cfg = new bytes[](EthMainnetCodec.CONFIG_FIELDS);
        cfg[EthMainnetCodec.CONFIG_IDX_ANCHOR_HEADER] = _headerRlp(
            ClprBeaconSpec.BeaconBlockHeader({
                slot: s.anchorSlot,
                proposerIndex: 11,
                parentRoot: keccak256("config-parent"),
                stateRoot: anchorStateRoot,
                bodyRoot: keccak256("config-body")
            })
        );
        cfg[EthMainnetCodec.CONFIG_IDX_COMMITTEE] = _encodeCommitteeCommitment(
            _committeeMerkleRoot(_uncompressedKeys(_committeeSize(), s.currentSk)), _committeeAggregate(s.currentSk)
        );
        cfg[EthMainnetCodec.CONFIG_IDX_COMMITTEE_BRANCH] = _encodeBranch(currentBranch);
        cfg[EthMainnetCodec.CONFIG_IDX_UPDATE_HEADER] = _headerRlp(update);
        cfg[EthMainnetCodec.CONFIG_IDX_SYNC_AGGREGATE] =
            _syncAggregateRlp(_bits(s.signers), _aggSig(signingRoot, s.signers, s.signerSk));
        cfg[EthMainnetCodec.CONFIG_IDX_NON_SIGNER_PROOFS] =
            _nonSignerListOf(_nonSignerEntries(s.signerSk, _lastIndices(_committeeSize() - s.signers)));
        cfg[EthMainnetCodec.CONFIG_IDX_NEXT_COMMITTEE] = _encodeCommitteeCommitment(
            _committeeMerkleRoot(_uncompressedKeys(_committeeSize(), s.nextSk)), _committeeAggregate(s.nextSk)
        );
        cfg[EthMainnetCodec.CONFIG_IDX_NEXT_COMMITTEE_BRANCH] = _encodeBranch(nextBranch);
        cfg[EthMainnetCodec.CONFIG_IDX_GVR] = RLP.encode(GVR);
        cfg[EthMainnetCodec.CONFIG_IDX_FORK_VERSION] = RLP.encode(s.forkVersion);
        cfg[EthMainnetCodec.CONFIG_IDX_LEDGER] = RLP.encode(s.ledgerConfiguration);
        cfg[EthMainnetCodec.CONFIG_IDX_CODE_HASH] = RLP.encode(s.codeHash);
    }

    /// {_configItems} RLP-encoded, at the fixtures' {FORK_VERSION}.
    function _configRlp(
        uint64 slot,
        uint256 currentSk,
        uint256 nextSk,
        bytes memory ledgerConfiguration,
        bytes32 codeHash
    ) internal view returns (bytes memory) {
        return RLP.encode(
            _configItems(slot, currentSk, nextSk, abi.encodePacked(FORK_VERSION), ledgerConfiguration, codeHash)
        );
    }

    function _headerRlp(ClprBeaconSpec.BeaconBlockHeader memory h) internal pure returns (bytes memory) {
        bytes[] memory f = new bytes[](5);
        f[0] = RLP.encode(uint256(h.slot));
        f[1] = RLP.encode(uint256(h.proposerIndex));
        f[2] = RLP.encode(h.parentRoot);
        f[3] = RLP.encode(h.stateRoot);
        f[4] = RLP.encode(h.bodyRoot);
        return RLP.encode(f);
    }

    function _syncAggregateRlp(bytes memory bits, bytes memory signature) internal pure returns (bytes memory) {
        bytes[] memory agg = new bytes[](2);
        agg[0] = RLP.encode(bits);
        agg[1] = RLP.encode(signature);
        return RLP.encode(agg);
    }
}
