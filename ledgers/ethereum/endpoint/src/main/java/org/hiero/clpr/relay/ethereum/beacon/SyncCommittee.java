// SPDX-License-Identifier: Apache-2.0
package org.hiero.clpr.relay.ethereum.beacon;

import com.hedera.cryptography.hints.HintsLibraryBridge;
import com.hedera.pbj.runtime.io.buffer.Bytes;
import java.util.List;
import org.hiero.clpr.relay.ethereum.ssz.Ssz;

/**
 * The SSZ {@code SyncCommittee} container: the member BLS pubkeys plus their precomputed aggregate.
 * Pinned by the trust anchor and by the {@code BeaconState.{current,next}_sync_committee} branches.
 *
 * <p>The committee size is taken from {@code pubkeys} rather than fixed at {@link Ssz#SYNC_COMMITTEE_SIZE}
 * (mainnet 512), so a minimal-preset local devnet (size 32) is supported; the size must be a power of two
 * (an SSZ {@code Vector} merkleizes cleanly only then), which this record's constructor enforces on every
 * committee, whatever its source.
 *
 * @param pubkeys         the committee's 48-byte ZCash/beacon-chain compressed BLS12-381 G1 public keys
 *                        (a power-of-two count: mainnet 512, minimal 32)
 * @param aggregatePubkey the 48-byte compressed aggregate public key
 */
public record SyncCommittee(List<Bytes> pubkeys, Bytes aggregatePubkey) {

    public SyncCommittee {
        final int size = pubkeys.size();
        if (size <= 0 || (size & (size - 1)) != 0) {
            throw new IllegalArgumentException("sync committee size must be a positive power of two, got " + size);
        }
        pubkeys = List.copyOf(pubkeys);
    }

    /**
     * The SSZ root of the pubkey vector — the intermediate node of {@link #hashTreeRoot()} that, paired
     * with the aggregate pubkey's leaf, composes the committee root. This 32-byte node is a complete
     * commitment to the whole key set: shipping it lets a peer verifier recompute the committee root (and
     * later prove non-signer membership) without ever receiving the explicit keys.
     */
    public Bytes pubkeysRoot() {
        final byte[][] pubkeyRoots = new byte[pubkeys.size()][];
        for (int i = 0; i < pubkeys.size(); i++) {
            pubkeyRoots[i] = Ssz.pubkeyHash64(pubkeys.get(i).toByteArray());
        }
        return Bytes.wrap(Ssz.merkleize(pubkeyRoots));
    }

    /**
     * {@code hash_tree_root}: the root of the 512-pubkey vector paired with the aggregate pubkey's
     * root — the value the trust anchor and the sync-committee branches pin.
     */
    public Bytes hashTreeRoot() {
        return Bytes.wrap(Ssz.sha256(pubkeysRoot().toByteArray(), Ssz.pubkeyHash64(aggregatePubkey.toByteArray())));
    }

    /**
     * The aggregate public key decompressed to EIP-2537 uncompressed form (128 bytes) — the shape the
     * on-chain verifier consumes in a committee commitment ({@code [pubkeysRoot, aggregate]}) and in its
     * {@code aggregate − Σ(non-signers)} G1 math. Decompressing off-chain spares the verifier an on-chain
     * G1 decompression; the verifier re-compresses it only to check {@code pubkeysRoot ‖ aggregate}.
     *
     * <p>Mirrors the decompression {@code EthereumPosBundleConstructor} applies to a rotation's next
     * committee, so a config-seed committee and a rotation committee encode identically on the wire.
     *
     * @throws IllegalStateException if the compressed aggregate is not a valid BLS12-381 G1 point
     */
    public Bytes aggregatePubkeyUncompressed() {
        final byte[] uncompressed =
                HintsLibraryBridge.getInstance().decompressG1ToEip2537(aggregatePubkey.toByteArray());
        if (uncompressed == null) {
            throw new IllegalStateException("G1 decompression failed for the sync committee aggregate pubkey");
        }
        return Bytes.wrap(uncompressed);
    }
}
