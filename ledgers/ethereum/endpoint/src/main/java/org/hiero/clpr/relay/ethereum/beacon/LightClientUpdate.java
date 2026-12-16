// SPDX-License-Identifier: Apache-2.0
package org.hiero.clpr.relay.ethereum.beacon;

import com.hedera.pbj.runtime.io.buffer.Bytes;
import java.util.List;
import org.jspecify.annotations.Nullable;

/**
 * A beacon {@code LightClientUpdate} (or finality/optimistic update): the attested header signed by
 * the current sync committee, the aggregate signature, the finalized header the attested state commits
 * to (plus its SSZ {@code finality_branch}), and — for a sync-committee period boundary — the next
 * committee plus its SSZ branch.
 *
 * <p>The finality fields come from {@code /eth/v1/beacon/light_client/finality_update}: the attested
 * header is signed by the committee, and its beacon state's {@code finalized_checkpoint} commits to
 * {@code finalizedHeader} via {@code finalityBranch}. Both are {@code null} for an optimistic/committee
 * update that carries no finality proof. The rotation fields ({@code nextSyncCommittee} +
 * {@code nextSyncCommitteeBranch}) are present only across a sync-committee period boundary.
 *
 * @param attestedHeader          the attested {@code LightClientHeader}
 * @param syncAggregate           the committee's aggregate signature over {@code attestedHeader}
 * @param signatureSlot           the slot at which the aggregate was produced
 * @param finalizedHeader         the finalized {@code LightClientHeader} the attested state commits to, or {@code null}
 * @param finalityBranch          the SSZ {@code finality_branch} proving {@code finalizedHeader}, or {@code null}
 * @param nextSyncCommittee       the next period's sync committee, or {@code null}
 * @param nextSyncCommitteeBranch the {@code next_sync_committee} branch (depth follows the chain's fork; forwarded
 *                                verbatim, not folded here), or {@code null}
 */
public record LightClientUpdate(
        LightClientHeader attestedHeader,
        SyncAggregate syncAggregate,
        long signatureSlot,
        @Nullable LightClientHeader finalizedHeader,
        @Nullable List<Bytes> finalityBranch,
        @Nullable SyncCommittee nextSyncCommittee,
        @Nullable List<Bytes> nextSyncCommitteeBranch) {

    public LightClientUpdate {
        finalityBranch = finalityBranch == null ? null : List.copyOf(finalityBranch);
        nextSyncCommitteeBranch = nextSyncCommitteeBranch == null ? null : List.copyOf(nextSyncCommitteeBranch);
    }

    public boolean hasRotation() {
        return nextSyncCommittee != null;
    }

    public boolean hasFinality() {
        return finalizedHeader != null;
    }
}
