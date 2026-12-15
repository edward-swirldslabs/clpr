// SPDX-License-Identifier: Apache-2.0
package org.hiero.clpr.relay.qbft;

import static org.assertj.core.api.Assertions.assertThat;
import static org.hiero.clpr.relay.evm.common.ByteUtils.ZERO_HASH;
import static org.hiero.clpr.relay.evm.common.storage.ClprServiceStorageLayout.ENDPOINT_MANIFEST_COMMITMENT_SLOT;

import com.hedera.pbj.runtime.io.buffer.Bytes;
import java.math.BigInteger;
import java.util.Arrays;
import java.util.List;
import org.hiero.clpr.relay.evm.common.AbiCodec;
import org.hiero.clpr.relay.evm.common.RlpReader;
import org.hiero.clpr.relay.evm.common.model.Address;
import org.hiero.clpr.relay.evm.common.model.BlockHeader;
import org.hiero.clpr.relay.evm.common.model.EvmStorageMerkleProof;
import org.junit.jupiter.api.Test;

/** The RLP envelope both QBFT verifiers read. */
class QbftChannelProofsTest {

    private static final Bytes MANIFEST_SLOT_KEY = slotKey(ENDPOINT_MANIFEST_COMMITMENT_SLOT.intValueExact());
    private static final Bytes MANIFEST_PREIMAGE = Bytes.wrap(new byte[] {0x08, 0x01});

    private static Bytes slotKey(final int slot) {
        final byte[] key = new byte[32];
        key[31] = (byte) slot;
        return Bytes.wrap(key);
    }

    private static Bytes node(final int length, final int fill) {
        final byte[] node = new byte[length];
        Arrays.fill(node, (byte) fill);
        return Bytes.wrap(node);
    }

    private static BlockHeader header() {
        return new BlockHeader(
                ZERO_HASH,
                ZERO_HASH,
                Address.ZERO,
                ZERO_HASH,
                ZERO_HASH,
                ZERO_HASH,
                ZERO_HASH,
                BigInteger.ZERO,
                BigInteger.ONE,
                BigInteger.ZERO,
                BigInteger.ZERO,
                BigInteger.ZERO,
                Bytes.EMPTY,
                ZERO_HASH,
                ZERO_HASH,
                BigInteger.ZERO,
                ZERO_HASH,
                BigInteger.ZERO,
                BigInteger.ZERO,
                ZERO_HASH,
                ZERO_HASH,
                null, // blockAccessListHash (EIP-7928) — pre-Amsterdam test header
                null, // slotNumber (EIP-7732) — pre-Amsterdam test header
                ZERO_HASH);
    }

    private static List<Bytes> envelope(final EvmStorageMerkleProof manifestProof, final Bytes manifestPreimage) {
        final byte[] validatorSource = AbiCodec.rlpList(AbiCodec.rlpList(), AbiCodec.rlpList());
        final byte[] encoded = QbftChannelProofs.encodeEnvelope(
                header(),
                validatorSource,
                List.of(node(70, 3)),
                List.of(new EvmStorageMerkleProof(slotKey(15), List.of(node(200, 4)))),
                Bytes.wrap(new byte[] {0x01, 0x02, 0x03}),
                manifestProof,
                manifestPreimage);
        return RlpReader.splitList(Bytes.wrap(encoded));
    }

    private static boolean isList(final Bytes rlpItem) {
        return (rlpItem.getByte(0) & 0xFF) >= 0xC0;
    }

    @Test
    void manifestProofIsEntryWrappedNotFlatNodeStrings() {
        // The shape QbftVerifierBase's verifyProvenSlots reads: [[slotKey, [nodes]]], with the single entry
        // itself a list. A flat list of node strings was a past bug.
        final var manifestProof = new EvmStorageMerkleProof(MANIFEST_SLOT_KEY, List.of(node(532, 1), node(83, 2)));

        final List<Bytes> fields = envelope(manifestProof, MANIFEST_PREIMAGE);

        assertThat(fields).as("7 elements with a manifest").hasSize(7);
        final List<Bytes> entries = RlpReader.splitList(fields.get(5));
        assertThat(entries).hasSize(1);
        assertThat(isList(entries.get(0)))
                .as("the entry is a list, not a node string")
                .isTrue();
        final List<Bytes> entry = RlpReader.splitList(entries.get(0));
        assertThat(entry).hasSize(2);
        assertThat(RlpReader.bytesValue(entry.get(0))).isEqualTo(MANIFEST_SLOT_KEY);
        assertThat(isList(entry.get(1))).as("the nodes are a list").isTrue();
        assertThat(RlpReader.splitList(entry.get(1))).hasSize(2);
        assertThat(RlpReader.bytesValue(fields.get(6))).isEqualTo(MANIFEST_PREIMAGE);
    }

    @Test
    void withoutAManifestTheEnvelopeHasFiveElements() {
        assertThat(envelope(null, null)).hasSize(5);
    }

    @Test
    void aManifestProofWithoutItsPreimageIsNotSent() {
        final var manifestProof = new EvmStorageMerkleProof(MANIFEST_SLOT_KEY, List.of(node(10, 1)));

        assertThat(envelope(manifestProof, null)).hasSize(5);
    }
}
