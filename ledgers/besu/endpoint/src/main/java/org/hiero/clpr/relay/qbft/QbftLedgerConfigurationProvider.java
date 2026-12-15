// SPDX-License-Identifier: Apache-2.0
package org.hiero.clpr.relay.qbft;

import static org.hiero.clpr.relay.evm.common.jsonrpc.EvmJsonRpcClient.toBlockTag;

import org.hiero.clpr.ClprLedgerConfigurationResponse;
import org.hiero.clpr.evm.BlockHeader;
import org.hiero.clpr.qbft.QbftLedgerConfigurationPayload;
import org.hiero.clpr.relay.core.CommitmentLevel;
import org.hiero.clpr.relay.core.ContractStateReader;
import org.hiero.clpr.relay.core.LedgerConfigurationPayloadProvider;
import org.hiero.clpr.relay.evm.common.BlockHeaderRlpCodec;
import org.hiero.clpr.relay.evm.common.jsonrpc.EvmJsonRpcClient;
import org.hiero.clpr.relay.evm.common.model.Address;
import org.hiero.clpr.relay.evm.common.model.ProofResponse;

/**
 * {@link LedgerConfigurationPayloadProvider} for Besu QBFT chains in "header" validator-selection mode,
 * the counterpart to {@link QbftBundleConstructor}.
 *
 * <p>A peer builds its {@code QbftHeaderModeVerifier.verifyConfig} proof from this payload. That config
 * proof takes a recent block header (the initial trusted set is the header's own
 * {@code extraData.validators}) and the code hash of the {@code ClprService} account. The service address,
 * chain id and throttles are declared by the channel creator (trust on first use) and are not proven, so
 * this provider carries:
 *
 * <ul>
 *   <li>the platform-neutral {@code ledger_configuration} (service address, chain id, throttles, ...), read
 *       <b>at the exact block number</b> of the header, not at the symbolic tag, so a moving
 *       {@code "latest"} tag cannot leave the configuration inconsistent with the header;
 *   <li>the current block header, as RLP;
 *   <li>the account proof of the {@code ClprService} contract at that block, from which the peer reads the
 *       account's {@code codeHash}.
 * </ul>
 *
 * It proves no storage slot, since the verifier reads none in this mode.
 *
 * <p>Any block works as the config header. Header mode needs no analogue of the contract-mode
 * "do not use a change block" rule, because the header lists the set that seals it.
 *
 * <p>The header is read at {@code latest} whatever the requested {@link CommitmentLevel}: a QBFT block is
 * final once committed, and a QBFT node does not answer the {@code finalized} or {@code safe} tags (see
 * {@link QbftBlockTags}).
 */
public final class QbftLedgerConfigurationProvider implements LedgerConfigurationPayloadProvider {

    private static final String[] NO_STORAGE_KEYS = new String[0];

    private final EvmJsonRpcClient rpcClient;
    private final ContractStateReader stateReader;
    private final Address clprServiceAddress;

    /**
     * @param rpcClient          the JSON-RPC client used to fetch the block header and the account proof
     * @param stateReader        the contract state reader used to read the ledger configuration
     * @param clprServiceAddress the ClprService contract address, the account the proof is built for
     */
    public QbftLedgerConfigurationProvider(
            final EvmJsonRpcClient rpcClient, final ContractStateReader stateReader, final Address clprServiceAddress) {
        this.rpcClient = rpcClient;
        this.stateReader = stateReader;
        this.clprServiceAddress = clprServiceAddress;
    }

    @Override
    public ClprLedgerConfigurationResponse provide(final CommitmentLevel commitmentLevel) {
        // Resolve the symbolic tag to a concrete block exactly once so every later read hits the same block.
        final var currentHeader = rpcClient.ethGetBlockHeaderByNumber(QbftBlockTags.headBlockTag(commitmentLevel));
        final long blockNumber = currentHeader.number().longValueExact();
        final String currentBlockTag = toBlockTag(blockNumber);

        // Fail fast on a mode mismatch: a header that lists no validators means this network is not in
        // header validator-selection mode (for example it is in contract mode), and no peer could build a
        // valid config proof from it.
        try {
            QbftExtraData.decode(currentHeader.extraData());
        } catch (final IllegalArgumentException e) {
            throw new IllegalStateException(
                    "Block " + blockNumber + " does not carry a header-mode QBFT validator list in its extraData;"
                            + " is this network configured for the right validator-selection mode?",
                    e);
        }

        final var ledgerConfig = stateReader.readLedgerConfiguration(currentBlockTag);

        // An account-only proof: no storage keys.
        final ProofResponse proofResp =
                rpcClient.ethGetProof(clprServiceAddress.toHexString(), NO_STORAGE_KEYS, currentBlockTag);

        final var payload = QbftLedgerConfigurationPayload.newBuilder()
                .ledgerConfiguration(ledgerConfig)
                .currentBlockHeader(toPayloadHeader(currentHeader))
                .clprServiceAccountProof(proofResp.accountProof())
                .build();
        return ClprLedgerConfigurationResponse.newBuilder()
                .qbft(QbftLedgerConfigurationPayload.PROTOBUF.toBytes(payload))
                .build();
    }

    private static BlockHeader toPayloadHeader(final org.hiero.clpr.relay.evm.common.model.BlockHeader parsed) {
        return BlockHeader.newBuilder()
                .rlp(BlockHeaderRlpCodec.encodeRlp(parsed))
                .build();
    }
}
