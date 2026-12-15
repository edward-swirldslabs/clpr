// SPDX-License-Identifier: Apache-2.0
package org.hiero.clpr.relay.ethereum;

import com.hedera.cryptography.hints.HintsLibraryBridge;
import com.hedera.pbj.runtime.io.buffer.Bytes;
import java.math.BigInteger;
import java.util.ArrayList;
import java.util.List;
import org.hiero.clpr.relay.ethereum.beacon.BeaconBlockHeader;
import org.hiero.clpr.relay.ethereum.beacon.SyncAggregate;
import org.hiero.clpr.relay.ethereum.beacon.SyncCommittee;
import org.hiero.clpr.relay.ethereum.ssz.Ssz;
import org.hiero.clpr.relay.evm.common.AbiCodec;

/**
 * Encodes the on-chain Ethereum config proof — the RLP {@code ConfigPayload} that {@code EthMainnetCodec}
 * decodes and {@code EthMainnetVerifier.verifyConfig} consumes to seed a channel's initial trust anchor.
 *
 * <p>The payload is a light-client <b>bootstrap + signed update</b>:
 *
 * <ol>
 *   <li><b>bootstrap</b> — {@code anchorHeader} (period {@code P}) with the {@code current} committee opened
 *       under its {@code state_root} by {@code currentBranch};</li>
 *   <li><b>update</b> — {@code updateHeader} (period {@code P}) signed by {@code current}
 *       ({@code syncAggregate} + the {@code nonSignerProofs} reconstructed here), with the {@code next}
 *       committee (period {@code P+1}) opened under <i>its</i> {@code state_root} by {@code nextBranch};</li>
 *   <li>plus the chain-pinning {@code gvr} / {@code forkVersion}, the protobuf CONTROL-message
 *       {@code ledgerConfiguration}, and the service {@code codeHash}.</li>
 * </ol>
 *
 * The verifier seeds the anchor as {@code {period(anchorHeader.slot), current, next}}.
 *
 * <p>The twelve RLP fields are, in order:
 *
 * <pre>
 *   [0] anchorHeader        [slot, proposerIndex, parentRoot, stateRoot, bodyRoot]
 *   [1] current             [pubkeysRoot(32), aggregate(128, EIP-2537)]
 *   [2] currentBranch       SSZ current_sync_committee branch, folds current → anchorHeader.stateRoot
 *   [3] updateHeader        [slot, proposerIndex, parentRoot, stateRoot, bodyRoot]
 *   [4] syncAggregate       [bits, signature]
 *   [5] nonSignerProofs     one entry per non-signer: uncompressedPubkey(128) ‖ log2(N)-deep branch
 *   [6] next                [pubkeysRoot(32), aggregate(128, EIP-2537)]
 *   [7] nextBranch          SSZ next_sync_committee branch, folds next → updateHeader.stateRoot
 *   [8] gvr                 genesis validators root (32)
 *   [9] forkVersion         consensus fork version (4)
 *  [10] ledgerConfiguration protobuf ClprMessage CONTROL wrapper (control → config_update → config)
 *  [11] codeHash            keccak256(eth_getCode(serviceAddress))
 * </pre>
 *
 * <p>The beacon header, committee-commitment, sync-aggregate, branch, and non-signer-proof encodings are
 * byte-for-byte the ones {@code EthereumPosBundleConstructor} produces for a bundle's rotations and
 * delivery — the on-chain codec decodes both with the same helpers — so a config-seed committee and a
 * later rotation committee are indistinguishable on the wire.
 */
public final class EthereumPosConfigProofCodec {

    private EthereumPosConfigProofCodec() {}

    /**
     * The decoded material for one config proof. {@code current} must carry its full pubkey set (the
     * non-signer proofs are reconstructed from it); {@code next} is reduced to its commitment on the wire.
     *
     * @param anchorHeader         the bootstrap header (period {@code P}) the current committee is opened under
     * @param current              the current sync committee (period {@code P}), full pubkey set
     * @param currentBranch        SSZ branch folding {@code current} to {@code anchorHeader.stateRoot}
     * @param updateHeader         the attested header (period {@code P}) the current committee signed
     * @param syncAggregate        the current committee's aggregate signature over {@code updateHeader}
     * @param next                 the next sync committee (period {@code P+1})
     * @param nextBranch           SSZ branch folding {@code next} to {@code updateHeader.stateRoot}
     * @param genesisValidatorsRoot the 32-byte beacon genesis validators root
     * @param forkVersion          the 4-byte consensus fork version for the signing domain over {@code updateHeader}
     * @param ledgerConfiguration  the protobuf CONTROL-message wrapping the ledger configuration
     * @param codeHash             keccak256 of the source ClprService account code
     */
    public record ConfigProofMaterial(
            BeaconBlockHeader anchorHeader,
            SyncCommittee current,
            List<Bytes> currentBranch,
            BeaconBlockHeader updateHeader,
            SyncAggregate syncAggregate,
            SyncCommittee next,
            List<Bytes> nextBranch,
            Bytes genesisValidatorsRoot,
            Bytes forkVersion,
            Bytes ledgerConfiguration,
            Bytes codeHash) {

        public ConfigProofMaterial {
            currentBranch = List.copyOf(currentBranch);
            nextBranch = List.copyOf(nextBranch);
        }
    }

    /** RLP-encodes the twelve-field {@code ConfigPayload} from {@code m}. */
    public static byte[] encode(final ConfigProofMaterial m) {
        final List<byte[]> nonSignerProofs = buildNonSignerProofs(m.current(), m.syncAggregate());
        return AbiCodec.rlpList(
                encodeBeaconHeader(m.anchorHeader()), // [0]
                encodeCommitteeCommitment(m.current()), // [1]
                AbiCodec.rlpList(encodeByteList(m.currentBranch())), // [2]
                encodeBeaconHeader(m.updateHeader()), // [3]
                encodeSyncAggregate(m.syncAggregate()), // [4]
                encodeNonSignerProofs(nonSignerProofs), // [5]
                encodeCommitteeCommitment(m.next()), // [6]
                AbiCodec.rlpList(encodeByteList(m.nextBranch())), // [7]
                AbiCodec.rlpBytes(m.genesisValidatorsRoot().toByteArray()), // [8]
                AbiCodec.rlpBytes(m.forkVersion().toByteArray()), // [9]
                AbiCodec.rlpBytes(m.ledgerConfiguration().toByteArray()), // [10]
                AbiCodec.rlpBytes(m.codeHash().toByteArray())); // [11]
    }

    /**
     * Reconstructs the non-signer proofs the on-chain verifier subtracts from the committee aggregate: one
     * entry per committee member whose {@code syncAggregate} bit is 0, as {@code uncompressedPubkey(128) ‖
     * branch}, where the branch merkle-proves the member's 64-byte pubkey chunk against the committee
     * {@code pubkeysRoot}. The committee size (hence the SSZ bitvector length, the branch depth, and the
     * entry length) is taken from the committee itself, so both the mainnet 512-member and the minimal-preset
     * 32-member cases work.
     *
     * <p>Canonical copy for the Ethereum-PoS proof path (config and bundle both encode non-signers this way).
     *
     * @throws IllegalArgumentException if the bitvector length does not match the committee size, or a
     *                                  member pubkey fails BLS12-381 G1 decompression
     */
    public static List<byte[]> buildNonSignerProofs(final SyncCommittee committee, final SyncAggregate aggregate) {
        final int committeeSize = committee.pubkeys().size();
        final byte[] bits = aggregate.bits().toByteArray();
        if (bits.length != committeeSize / 8) {
            throw new IllegalArgumentException("sync_committee_bits is " + bits.length + " bytes but the committee has "
                    + committeeSize + " members (expected " + (committeeSize / 8) + " bytes)");
        }
        final int treeDepth = Integer.numberOfTrailingZeros(committeeSize); // size is a power of two
        final int entryBytes = 128 + treeDepth * 32;
        final byte[][] chunks = new byte[committeeSize][];
        for (int i = 0; i < committeeSize; i++) {
            chunks[i] = Ssz.pubkeyHash64(committee.pubkeys().get(i).toByteArray());
        }
        final List<byte[]> entries = new ArrayList<>();
        for (int i = 0; i < committeeSize; i++) {
            // SSZ bitvector is little-endian: bit i is at byte i/8, bit i%8.
            final boolean signed = (bits[i / 8] & (1 << (i % 8))) != 0;
            if (signed) {
                continue;
            }
            final byte[] uncompressed = HintsLibraryBridge.getInstance()
                    .decompressG1ToEip2537(committee.pubkeys().get(i).toByteArray());
            if (uncompressed == null) {
                throw new IllegalArgumentException("G1 decompression failed for non-signer at committee index " + i);
            }
            final byte[][] branch = Ssz.generateProof(chunks, i);
            final byte[] entry = new byte[entryBytes];
            System.arraycopy(uncompressed, 0, entry, 0, 128);
            for (int j = 0; j < branch.length; j++) {
                System.arraycopy(branch[j], 0, entry, 128 + j * 32, 32);
            }
            entries.add(entry);
        }
        return entries;
    }

    /** RLP {@code [pubkeysRoot(32), aggregate(128, EIP-2537 uncompressed)]}. */
    private static byte[] encodeCommitteeCommitment(final SyncCommittee committee) {
        return AbiCodec.rlpList(
                AbiCodec.rlpBytes(committee.pubkeysRoot().toByteArray()),
                AbiCodec.rlpBytes(committee.aggregatePubkeyUncompressed().toByteArray()));
    }

    /** RLP {@code [slot, proposerIndex, parentRoot, stateRoot, bodyRoot]}. */
    private static byte[] encodeBeaconHeader(final BeaconBlockHeader h) {
        return AbiCodec.rlpList(
                AbiCodec.rlpBigInt(BigInteger.valueOf(h.slot())),
                AbiCodec.rlpBigInt(BigInteger.valueOf(h.proposerIndex())),
                AbiCodec.rlpBytes(h.parentRoot().toByteArray()),
                AbiCodec.rlpBytes(h.stateRoot().toByteArray()),
                AbiCodec.rlpBytes(h.bodyRoot().toByteArray()));
    }

    /** RLP {@code [bits, signature]}. */
    private static byte[] encodeSyncAggregate(final SyncAggregate a) {
        return AbiCodec.rlpList(
                AbiCodec.rlpBytes(a.bits().toByteArray()),
                AbiCodec.rlpBytes(a.signature().toByteArray()));
    }

    /** RLP list of the non-signer entries, each a byte string. */
    private static byte[] encodeNonSignerProofs(final List<byte[]> nonSignerProofs) {
        return AbiCodec.rlpList(nonSignerProofs.stream().map(AbiCodec::rlpBytes).toArray(byte[][]::new));
    }

    /** RLP-encodes a list of byte strings as the elements of a list (each via {@code rlpBytes}). */
    private static byte[][] encodeByteList(final List<Bytes> items) {
        return items.stream().map(b -> AbiCodec.rlpBytes(b.toByteArray())).toArray(byte[][]::new);
    }
}
