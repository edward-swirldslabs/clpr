// SPDX-License-Identifier: Apache-2.0
package org.hiero.clpr.relay.qbft;

import static org.hiero.clpr.relay.evm.common.EvmUtils.toSlotHex;
import static org.hiero.clpr.relay.evm.common.jsonrpc.EvmJsonRpcClient.toBlockTag;
import static org.hiero.clpr.relay.evm.common.storage.ClprServiceStorageLayout.CONFIG_SERVICE_ADDRESS_SLOT;

import com.hedera.pbj.runtime.io.buffer.Bytes;
import com.swirlds.logging.api.Logger;
import com.swirlds.logging.api.Loggers;
import java.math.BigInteger;
import java.util.List;
import org.hiero.clpr.ClprLedgerConfigurationResponse;
import org.hiero.clpr.evm.BlockHeader;
import org.hiero.clpr.evm.StorageProofEntry;
import org.hiero.clpr.qbft.QbftContractModeValidatorSource;
import org.hiero.clpr.qbft.QbftLedgerConfigurationPayload;
import org.hiero.clpr.relay.core.CommitmentLevel;
import org.hiero.clpr.relay.core.ContractStateReader;
import org.hiero.clpr.relay.core.LedgerConfigurationPayloadProvider;
import org.hiero.clpr.relay.evm.common.BlockHeaderRlpCodec;
import org.hiero.clpr.relay.evm.common.jsonrpc.EvmJsonRpcClient;
import org.hiero.clpr.relay.evm.common.model.Address;
import org.hiero.clpr.relay.evm.common.model.EvmStorageMerkleProof;
import org.hiero.clpr.relay.evm.common.model.ProofResponse;
import org.hiero.clpr.relay.qbft.ValidatorContractProofSource.ProvenValidatorSet;

/**
 * EVM/Besu-QBFT "contract" validator-selection mode implementation of
 * {@link LedgerConfigurationPayloadProvider} — the counterpart to
 * {@link QbftLedgerConfigurationProvider} for a network whose validator set is held by a
 * validator smart contract rather than encoded in each block header's {@code extra_data}.
 *
 * <p>Assembles the platform-neutral {@code ledger_configuration}, the current block header, the
 * {@code ClprService} account proof and a storage proof of its {@code _config.serviceAddress} slot, all pinned
 * to the same block, and attaches a {@link QbftContractModeValidatorSource}: a proof of the validator
 * contract's {@code address[]} array under that same block's state root, plus the contract's address and
 * array slot (not otherwise derivable by the peer). A calling peer uses this to build its own config proof's
 * contract-mode descriptor and validator-contract-proof fields — see {@code clpr-smart-contracts}'s
 * {@code src/verifiers/evm/qbft/qbft-contract-mode.md}.
 */
public final class QbftContractModeLedgerConfigurationProvider implements LedgerConfigurationPayloadProvider {
    private static final Logger log = Loggers.getLogger(QbftContractModeLedgerConfigurationProvider.class);

    /** How many blocks behind the head the config header may be before the call gives up. */
    static final int MAX_CONFIG_BLOCK_WALKBACK = 32;

    private final EvmJsonRpcClient rpcClient;
    private final ContractStateReader stateReader;
    private final Address clprServiceAddress;
    private final ValidatorContractProofSource validatorSource;

    /**
     * @param rpcClient          the JSON-RPC client used to fetch block headers and proofs
     * @param stateReader        the contract state reader used to read the ledger configuration
     * @param clprServiceAddress the ClprService contract address — the account the EIP-1186
     *                           proof is constructed against
     * @param validatorSource    reads and proves the validator contract's array
     */
    public QbftContractModeLedgerConfigurationProvider(
            final EvmJsonRpcClient rpcClient,
            final ContractStateReader stateReader,
            final Address clprServiceAddress,
            final ValidatorContractProofSource validatorSource) {
        this.rpcClient = rpcClient;
        this.stateReader = stateReader;
        this.clprServiceAddress = clprServiceAddress;
        this.validatorSource = validatorSource;
    }

    @Override
    public ClprLedgerConfigurationResponse provide(final CommitmentLevel commitmentLevel) {
        // Resolve the symbolic tag to a concrete block exactly once, then settle on a block the verifier can
        // accept as the config header (see selectConfigBlock), so every subsequent read (ledger
        // configuration, ClprService proof, validator-contract proof) hits that same block. The tag is
        // always "latest": a QBFT block is final once committed (see QbftBlockTags).
        final var configBlock =
                selectConfigBlock(rpcClient.ethGetBlockHeaderByNumber(QbftBlockTags.headBlockTag(commitmentLevel)));
        final var currentHeader = configBlock.header();
        final String currentBlockTag = toBlockTag(currentHeader.number().longValueExact());

        final var ledgerConfig = stateReader.readLedgerConfiguration(currentBlockTag);

        final String serviceAddressSlotHex = toSlotHex(CONFIG_SERVICE_ADDRESS_SLOT);
        final ProofResponse proofResp = rpcClient.ethGetProof(
                clprServiceAddress.toHexString(), new String[] {serviceAddressSlotHex}, currentBlockTag);
        final List<StorageProofEntry> storageProofs = proofResp.storageProof().stream()
                .map(QbftContractModeLedgerConfigurationProvider::toProtoStorageProofEntry)
                .toList();

        final var contractProof = configBlock.proven().proof();
        final var validatorSourcePayload = QbftContractModeValidatorSource.newBuilder()
                .validatorContractAddress(
                        Bytes.wrap(contractProof.validatorContract().value()))
                .arraySlot(contractProof.arraySlot())
                .validatorContractAccountProof(contractProof.accountProof())
                .validatorContractStorageProofs(contractProof.storageProof().stream()
                        .map(QbftContractModeLedgerConfigurationProvider::toProtoStorageProofEntry)
                        .toList())
                .build();

        final var payload = QbftLedgerConfigurationPayload.newBuilder()
                .ledgerConfiguration(ledgerConfig)
                .currentBlockHeader(toPayloadHeader(currentHeader))
                .clprServiceAccountProof(proofResp.accountProof())
                .clprServiceStorageProofs(storageProofs)
                .contractModeValidatorSource(validatorSourcePayload)
                .build();
        return ClprLedgerConfigurationResponse.newBuilder()
                .qbft(QbftLedgerConfigurationPayload.PROTOBUF.toBytes(payload))
                .build();
    }

    /** A candidate config block: its header and the validator array proven under its state root. */
    private record ConfigBlock(org.hiero.clpr.relay.evm.common.model.BlockHeader header, ProvenValidatorSet proven) {}

    /**
     * Picks the block the peer's {@code verifyConfig} can use as the config header, starting at {@code head}
     * and stepping back while it cannot.
     *
     * <p>The verifier takes the initial trusted set from the validator array proven under the header's own
     * state root, then requires a quorum of that set to have sealed the header. In contract mode a block is
     * sealed by the set from the state of the block <em>before</em> it, so the proof only verifies when
     * {@code array(N) == array(N-1)}. A change block (where the array first holds a new set) is sealed by the
     * old set and would fail the quorum check: "do not use a change block" in the spec's
     * {@code trust_anchor.md}. Each rejected candidate moves one block back, up to
     * {@value #MAX_CONFIG_BLOCK_WALKBACK} blocks; that many consecutive change blocks means the validator
     * set is changing on essentially every block, and the call fails with that context rather than serve an
     * unverifiable config.
     */
    private ConfigBlock selectConfigBlock(final org.hiero.clpr.relay.evm.common.model.BlockHeader head) {
        org.hiero.clpr.relay.evm.common.model.BlockHeader candidate = head;
        ProvenValidatorSet candidateSet = validatorSource.proveValidatorSet(head.number());
        for (int walkedBack = 0; ; walkedBack++) {
            final long candidateNumber = candidate.number().longValueExact();
            if (candidateNumber < 1) {
                throw new IllegalStateException("No block at or after height 1 from head " + head.number()
                        + " has the same validator set as its predecessor; block 0 carries no validator seals and"
                        + " cannot be a config header");
            }
            final ProvenValidatorSet previousSet =
                    validatorSource.proveValidatorSet(BigInteger.valueOf(candidateNumber - 1));
            if (previousSet.set().equals(candidateSet.set())) {
                return new ConfigBlock(candidate, candidateSet);
            }
            if (walkedBack >= MAX_CONFIG_BLOCK_WALKBACK) {
                throw new IllegalStateException("Blocks " + candidateNumber + " to "
                        + head.number() + " are all validator-set change blocks (the validator contract's array"
                        + " differs from the previous block's at each); no block among the last "
                        + (MAX_CONFIG_BLOCK_WALKBACK + 1) + " blocks can serve as a config header");
            }
            log.info(
                    "block {} is a validator-set change block (set differs from block {}); using an earlier block as"
                            + " the config header",
                    candidateNumber,
                    candidateNumber - 1);
            candidate = rpcClient.ethGetBlockHeaderByNumber(toBlockTag(candidateNumber - 1));
            candidateSet = previousSet;
        }
    }

    private static StorageProofEntry toProtoStorageProofEntry(final EvmStorageMerkleProof e) {
        return StorageProofEntry.newBuilder().key(e.key()).proof(e.proof()).build();
    }

    private static StorageProofEntry toProtoStorageProofEntry(final ProofResponse.StorageProofEntry e) {
        return StorageProofEntry.newBuilder()
                .key(e.key())
                .value(e.value())
                .proof(e.proof())
                .build();
    }

    private static BlockHeader toPayloadHeader(final org.hiero.clpr.relay.evm.common.model.BlockHeader parsed) {
        return BlockHeader.newBuilder()
                .rlp(BlockHeaderRlpCodec.encodeRlp(parsed))
                .build();
    }
}
