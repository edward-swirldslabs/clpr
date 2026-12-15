// SPDX-License-Identifier: Apache-2.0
package org.hiero.clpr.relay.hiero;

import static org.assertj.core.api.Assertions.assertThat;

import com.hedera.pbj.runtime.io.buffer.Bytes;
import java.util.List;
import org.hiero.clpr.ClprChannelStatus;
import org.hiero.clpr.hiero.ClprBundleIdentityView;
import org.hiero.clpr.hiero.ClprChannelView;
import org.hiero.clpr.hiero.ClprIdentityPathView;
import org.hiero.clpr.hiero.ClprIdentitySignedBlockProofView;
import org.hiero.clpr.hiero.ClprStateItemView;
import org.hiero.clpr.hiero.ClprStateValueView;
import org.junit.jupiter.api.Test;

class HieroBundleIdentityTest {
    @Test
    void renewedBlockSignatureForSameState_hasSameIdentity() throws Exception {
        final Bytes first = proof(2920, 1, 2, leaf(4, 1));
        final Bytes renewed = proof(2920, 1, 3, leaf(4, 1));

        assertThat(first).isNotEqualTo(renewed);
        assertThat(HieroBundleIdentity.of(first)).isNotNull().isEqualTo(HieroBundleIdentity.of(renewed));
    }

    @Test
    void changedSigningKeyOrScheme_hasDifferentIdentity() throws Exception {
        final Bytes first = proof(2920, 1, 2, leaf(4, 1));

        assertThat(HieroBundleIdentity.of(first))
                .isNotEqualTo(HieroBundleIdentity.of(proof(2920, 2, 2, leaf(4, 1))))
                .isNotEqualTo(HieroBundleIdentity.of(proof(3432, 1, 2, leaf(4, 1))));
    }

    @Test
    void changedMessageOrRecoveryLeaf_hasDifferentIdentity() throws Exception {
        assertThat(HieroBundleIdentity.of(proof(2920, 1, 2, leaf(4, 1), leaf(4, 2))))
                .isNotEqualTo(HieroBundleIdentity.of(proof(2920, 1, 2, leaf(4, 1), leaf(4, 3))));
    }

    @Test
    void configurationAndUnknownStateLeaves_arePreservedVerbatim() throws Exception {
        final Bytes first = proof(2920, 1, 2, leaf(4, 1));
        final Bytes withConfig = proof(2920, 1, 2, leaf(4, 1), leaf(4, 99));
        final Bytes changedConfig = proof(2920, 1, 2, leaf(4, 1), leaf(4, 100));

        assertThat(HieroBundleIdentity.of(first)).isNotEqualTo(HieroBundleIdentity.of(withConfig));
        assertThat(HieroBundleIdentity.of(withConfig)).isNotEqualTo(HieroBundleIdentity.of(changedConfig));
    }

    @Test
    void changedBlockLeaf_hasDifferentIdentity() throws Exception {
        assertThat(HieroBundleIdentity.of(proof(2920, 1, 2, leaf(4, 1), leaf(5, 2))))
                .isNotEqualTo(HieroBundleIdentity.of(proof(2920, 1, 2, leaf(4, 1), leaf(5, 3))));
    }

    @Test
    void unknownSignatureFormat_fallsBackToRawBytes() throws Exception {
        assertThat(HieroBundleIdentity.of(proof(100, 1, 2, leaf(4, 1)))).isNull();
        assertThat(HieroBundleIdentity.of(Bytes.EMPTY)).isNull();
    }

    @Test
    void codecSuppliesIdentityForRenewedRealStateLeaves() {
        final var channel = ClprChannelView.newBuilder()
                .ackedMessageId(4)
                .receivedMessageId(3)
                .status(ClprChannelStatus.ACTIVE)
                .build();
        final Bytes stateItem = ClprStateItemView.PROTOBUF.toBytes(ClprStateItemView.newBuilder()
                .value(ClprStateValueView.newBuilder().clprChannel(channel).build())
                .build());
        final var leaf =
                ClprIdentityPathView.newBuilder().stateItemLeaf(stateItem).build();
        final var codec = new HieroProofCodec();
        final var first = codec.decodeBundle(proof(3432, 1, 2, leaf));
        final var renewed = codec.decodeBundle(proof(3432, 1, 3, leaf));

        assertThat(first.submissionIdentity()).isNotNull().isEqualTo(renewed.submissionIdentity());
        assertThat(first.rawBundleBytes()).isNotEqualTo(renewed.rawBundleBytes());
        assertThat(first.metadata()).isEqualTo(renewed.metadata());
    }

    private static ClprIdentityPathView leaf(final int kind, final int value) {
        final Bytes bytes = Bytes.wrap(new byte[] {(byte) value});
        final var builder = ClprIdentityPathView.newBuilder();
        return (kind == 4 ? builder.stateItemLeaf(bytes) : builder.blockItemLeaf(bytes)).build();
    }

    private static Bytes proof(
            final int signatureSize, final int key, final int signatureSuffix, final ClprIdentityPathView... leaves) {
        final byte[] signature = new byte[signatureSize];
        signature[0] = (byte) key;
        signature[signature.length - 1] = (byte) signatureSuffix;
        return ClprBundleIdentityView.PROTOBUF.toBytes(ClprBundleIdentityView.newBuilder()
                .paths(List.of(leaves))
                .signedBlockProof(ClprIdentitySignedBlockProofView.newBuilder()
                        .blockSignature(Bytes.wrap(signature))
                        .build())
                .build());
    }
}
