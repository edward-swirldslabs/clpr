// SPDX-License-Identifier: Apache-2.0
package org.hiero.clpr.relay.qbft;

import org.hiero.clpr.relay.core.CommitmentLevel;

/**
 * Maps a {@link CommitmentLevel} to the JSON-RPC block tag a Besu QBFT node can answer.
 *
 * <p>QBFT has immediate finality: a block is final once it is committed, so the {@code latest} block
 * already satisfies {@link CommitmentLevel#FINALIZED} and {@link CommitmentLevel#SAFE}. A QBFT node does
 * not track the {@code finalized} and {@code safe} tags of Ethereum proof of stake: Besu answers
 * {@code -39001 Unknown block} for either. Every level therefore resolves to {@code latest}.
 */
final class QbftBlockTags {

    private QbftBlockTags() {}

    /**
     * @param commitmentLevel the commitment level the caller asked for
     * @return the block tag that reads a QBFT block meeting that level: always {@code latest}
     */
    static String headBlockTag(final CommitmentLevel commitmentLevel) {
        // An exhaustive switch, so a new commitment level has to be mapped here before it compiles.
        return switch (commitmentLevel) {
            case FINALIZED, SAFE, LATEST -> CommitmentLevel.LATEST.toBlockTag();
        };
    }
}
