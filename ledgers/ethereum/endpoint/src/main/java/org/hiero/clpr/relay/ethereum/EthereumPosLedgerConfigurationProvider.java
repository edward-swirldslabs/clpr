// SPDX-License-Identifier: Apache-2.0
package org.hiero.clpr.relay.ethereum;

import static org.hiero.clpr.relay.evm.common.jsonrpc.EvmJsonRpcClient.toBlockTag;

import com.hedera.pbj.runtime.io.buffer.Bytes;
import java.util.List;
import org.hiero.clpr.ClprLedgerConfigurationResponse;
import org.hiero.clpr.ethereum.EthereumPosBeaconBlockHeader;
import org.hiero.clpr.ethereum.EthereumPosLedgerConfigurationPayload;
import org.hiero.clpr.ethereum.EthereumPosSyncAggregate;
import org.hiero.clpr.ethereum.EthereumPosSyncCommittee;
import org.hiero.clpr.relay.core.CommitmentLevel;
import org.hiero.clpr.relay.core.ContractStateReader;
import org.hiero.clpr.relay.core.LedgerConfigurationPayloadProvider;
import org.hiero.clpr.relay.ethereum.beacon.BeaconApiClient;
import org.hiero.clpr.relay.ethereum.beacon.BeaconBlockHeader;
import org.hiero.clpr.relay.ethereum.beacon.LightClientBootstrap;
import org.hiero.clpr.relay.ethereum.beacon.LightClientUpdate;
import org.hiero.clpr.relay.ethereum.beacon.SyncAggregate;
import org.hiero.clpr.relay.ethereum.beacon.SyncCommittee;
import org.hiero.clpr.relay.evm.common.AbiCodec;
import org.hiero.clpr.relay.evm.common.jsonrpc.EvmJsonRpcClient;

/**
 * Ethereum-PoS implementation of {@link LedgerConfigurationPayloadProvider} — the sync-committee
 * analog of {@code SeiLedgerConfigurationProvider}.
 *
 * <p>Assembles the Ethereum-PoS ledger configuration payload from a light-client <b>bootstrap + signed
 * update</b> — the material a peer's Ethereum-PoS verifier needs to seed its initial trust anchor by
 * re-encoding it into the on-chain {@code EthMainnetCodec.ConfigPayload} (see
 * {@link EthereumPosConfigProofCodec}). It reads:
 *
 * <ol>
 *   <li>The current EVM block header at the requested commitment level — resolved once via
 *       {@code eth_getBlockByNumber} — and the on-chain {@code ClprLedgerConfiguration} read via
 *       {@link ContractStateReader} <b>at that exact block number</b>, not the symbolic tag, so the
 *       configuration is internally consistent (same race-avoidance as the QBFT providers).</li>
 *   <li>The finalized light-client <b>bootstrap</b> — the {@code anchorHeader} (period {@code P}), the
 *       {@code current} sync committee, and the {@code current_sync_committee} branch opening it under
 *       {@code anchorHeader.stateRoot}.</li>
 *   <li>A period-{@code P} light-client <b>update</b> — the {@code updateHeader} the current committee
 *       signed ({@code syncAggregate}), the {@code next} sync committee (period {@code P+1}), and the
 *       {@code next_sync_committee} branch opening it under {@code updateHeader.stateRoot}.</li>
 *   <li>The source {@code ClprService} account {@code codeHash} ({@code keccak256(eth_getCode)}), which the
 *       verifier pins so later bundles' EIP-1186 account proofs must match.</li>
 * </ol>
 *
 * <p>Carrying the whole bootstrap+update — rather than a pre-computed anchor — lets the peer's verifier
 * open both committees against the beacon state roots and BLS-check that {@code current} signed
 * {@code updateHeader}, deriving the {@code {period, current, next}} anchor rather than trusting the
 * source. The current committee's full pubkey set travels so the verifier can reconstruct the
 * sync-aggregate non-signers; the chain-pinning genesis validators root and fork version complete the
 * signing domain.
 */
public final class EthereumPosLedgerConfigurationProvider implements LedgerConfigurationPayloadProvider {

    private final EvmJsonRpcClient rpcClient;
    private final ContractStateReader stateReader;
    private final BeaconApiClient beaconClient;
    private final String clprServiceAddress;

    /**
     * @param rpcClient          the EVM JSON-RPC client used to resolve the commitment level to a concrete
     *                           block number, read contract state, and read the service account code
     * @param stateReader        the contract state reader used to read the ledger configuration
     * @param beaconClient       the beacon-node client used to fetch the bootstrap, update, genesis
     *                           validators root, and fork version
     * @param clprServiceAddress the source {@code ClprService} address (0x-prefixed, 20 bytes) whose code
     *                           hash is pinned into the trust anchor
     */
    public EthereumPosLedgerConfigurationProvider(
            final EvmJsonRpcClient rpcClient,
            final ContractStateReader stateReader,
            final BeaconApiClient beaconClient,
            final String clprServiceAddress) {
        this.rpcClient = rpcClient;
        this.stateReader = stateReader;
        this.beaconClient = beaconClient;
        this.clprServiceAddress = clprServiceAddress;
    }

    @Override
    public ClprLedgerConfigurationResponse provide(final CommitmentLevel commitmentLevel) {
        // Resolve the symbolic tag to a concrete block exactly once so the config read is consistent.
        final var currentHeader = rpcClient.ethGetBlockHeaderByNumber(commitmentLevel.toBlockTag());
        final String currentBlockTag = toBlockTag(currentHeader.number().longValueExact());
        final var ledgerConfig = stateReader.readLedgerConfiguration(currentBlockTag);

        // Bootstrap (period P): anchor header + current committee + the branch opening it under the header's
        // state root. The anchor period is period(anchorHeader.slot).
        final LightClientBootstrap bootstrap = beaconClient.getBootstrap(beaconClient.getFinalizedBlockRootHex());
        final SyncCommittee current = bootstrap.currentSyncCommittee();
        final BeaconBlockHeader anchorHeader = bootstrap.header().beacon();
        final long period = anchorHeader.slot() / beaconClient.getSlotsPerSyncCommitteePeriod();

        // Period-P update: the attested header the current committee signed, revealing the next committee
        // (period P+1) and its branch under the update header's state root — the same source rotations use.
        final List<LightClientUpdate> updates = beaconClient.getUpdates(period, 1);
        if (updates.isEmpty()) {
            throw new IllegalStateException("no light-client update for period " + period
                    + " for ClprService " + clprServiceAddress
                    + " — the beacon node has not produced one yet; cannot seed a config trust anchor");
        }
        final LightClientUpdate update = updates.getFirst();
        if (update.nextSyncCommittee() == null || update.nextSyncCommitteeBranch() == null) {
            throw new IllegalStateException("no next_sync_committee in the light-client update for period " + period
                    + " for ClprService " + clprServiceAddress
                    + " — the next committee is not published yet; cannot seed a config trust anchor");
        }

        final String code = rpcClient.ethGetCode(clprServiceAddress, "latest");
        if (code == null || code.isBlank() || "0x".equals(code)) {
            throw new IllegalStateException("no code at ClprService " + clprServiceAddress
                    + " — cannot pin a code hash into the config trust anchor");
        }
        final Bytes codeHash = Bytes.wrap(AbiCodec.Keccak256.keccak256(AbiCodec.fromHex(code)));

        final var payload = EthereumPosLedgerConfigurationPayload.newBuilder()
                .syncCommittee(toPbjCommittee(current))
                .ledgerConfiguration(ledgerConfig)
                .genesisValidatorsRoot(beaconClient.getGenesisValidatorsRoot())
                .forkVersion(beaconClient.getCurrentForkVersion())
                // The slot the bootstrap (current) committee is current for; its period (slot /
                // SLOTS_PER_SYNC_COMMITTEE_PERIOD) pins the peer's initial trust anchor and seeds rotation
                // tracking. Equals anchorHeader.slot.
                .slot(anchorHeader.slot())
                .anchorHeader(toPbjHeader(anchorHeader))
                .currentSyncCommitteeBranch(bootstrap.currentSyncCommitteeBranch())
                .updateHeader(toPbjHeader(update.attestedHeader().beacon()))
                .syncAggregate(toPbjAggregate(update.syncAggregate()))
                .nextSyncCommittee(toPbjCommittee(update.nextSyncCommittee()))
                .nextSyncCommitteeBranch(update.nextSyncCommitteeBranch())
                .codeHash(codeHash)
                .build();

        return ClprLedgerConfigurationResponse.newBuilder()
                .ethereumPos(EthereumPosLedgerConfigurationPayload.PROTOBUF.toBytes(payload))
                .build();
    }

    private static EthereumPosSyncCommittee toPbjCommittee(final SyncCommittee committee) {
        return EthereumPosSyncCommittee.newBuilder()
                .pubkeys(committee.pubkeys())
                .aggregatePubkey(committee.aggregatePubkey())
                .build();
    }

    private static EthereumPosBeaconBlockHeader toPbjHeader(final BeaconBlockHeader header) {
        return EthereumPosBeaconBlockHeader.newBuilder()
                .slot(header.slot())
                .proposerIndex(header.proposerIndex())
                .parentRoot(header.parentRoot())
                .stateRoot(header.stateRoot())
                .bodyRoot(header.bodyRoot())
                .build();
    }

    private static EthereumPosSyncAggregate toPbjAggregate(final SyncAggregate aggregate) {
        return EthereumPosSyncAggregate.newBuilder()
                .bits(aggregate.bits())
                .signature(aggregate.signature())
                .build();
    }
}
