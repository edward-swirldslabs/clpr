// SPDX-License-Identifier: Apache-2.0
package org.hiero.clpr.relay.app;

import com.swirlds.config.api.ConfigData;
import com.swirlds.config.api.ConfigProperty;
import com.swirlds.config.api.validation.annotation.Positive;
import java.math.BigInteger;
import java.util.Collections;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import org.hiero.clpr.relay.grpc.client.CertificateHashes;
import org.hiero.clpr.relay.grpc.client.ClientTlsMode;
import org.hiero.clpr.relay.qbft.QbftBundleLimits;
import org.jspecify.annotations.Nullable;

/**
 * Top-level configuration record for the CLPR EVM Relay application.
 *
 * <p>Scalar blocks ({@code grpc.*}, {@code backoff.*}) are loaded via the swirlds-config framework.
 * The {@code localNetworks}, {@code clprServices}, and {@code peerProofTypes} sections are parsed
 * from the YAML file by {@code RelayConfigLoader}, because list/map-of-objects shapes cannot be
 * represented by the property-based config model.
 *
 * @param grpc                gRPC server settings (port, max message size)
 * @param localNetworks       named local network entries; each entry declares a proof type and the
 *                            network connection parameters for a chain the relay submits to
 * @param clprServices        {@code ClprService} contract deployments; each references a local
 *                            network, carries its signing key(s), and lists predefined channels
 *                            and/or enables on-chain channel discovery
 * @param backoff             per-channel loop failure-backoff configuration
 * @param peerProofTypes      map of peer CAIP-2 {@code chainId} (e.g. {@code "eip155:1337"},
 *                            {@code "hiero:mainnet"}) to that peer's {@link ProofType}; used to
 *                            resolve a channel's peer proof type. When the config provides none,
 *                            {@code RelayConfigLoader} substitutes {@link #DEFAULT_PEER_PROOF_TYPES}
 */
public record RelayConfig(
        GrpcConfig grpc,
        List<LocalNetworkConfig> localNetworks,
        List<ClprServiceConfig> clprServices,
        BackoffConfig backoff,
        Map<String, ProofType> peerProofTypes) {

    /**
     * Known peer CAIP-2 {@code chainId} → {@link ProofType} mappings, used by {@code RelayConfigLoader}
     * as the fallback when the config supplies no {@code peerProofTypes}. Covers the public networks
     * plus the local/dev chains the test harness (clpr-e2e) uses, so standard deployments need no
     * explicit mapping.
     */
    public static final Map<String, ProofType> DEFAULT_PEER_PROOF_TYPES = Map.ofEntries(
            // EVM / QBFT chains (CAIP-2 eip155:<chainId>).
            Map.entry("eip155:1337", ProofType.QBFT), // Besu dev / e2e tests
            Map.entry("eip155:31337", ProofType.QBFT), // Besu devnet (besu1)
            Map.entry("eip155:31338", ProofType.QBFT), // Besu devnet (besu2)
            // Hiero networks (CAIP-2 hiero:<network>).
            Map.entry("hiero:mainnet", ProofType.Hiero),
            Map.entry("hiero:testnet", ProofType.Hiero),
            Map.entry("hiero:previewnet", ProofType.Hiero),
            Map.entry("hiero:localnet", ProofType.Hiero));

    /**
     * A single {@code ClprService} contract deployment the relay operates against.
     *
     * @param defaultSigningPrivateKeyHex        default hex-encoded ECDSA secp256k1 signing key used
     *                                           for every channel on this service that has no
     *                                           per-channel override; required when the service
     *                                           discovers channels or has predefined channels
     *                                           without their own key
     * @param localNetwork                       id of the {@link LocalNetworkConfig} this service is
     *                                           deployed on
     * @param serviceAddress                     hex address of the deployed {@code ClprService}
     *                                           contract
     * @param discoverChannels                when {@code true}, poll the contract for channels
     *                                           that appear on-chain and register them at runtime
     * @param discoveryStartBlock                block number from which channel discovery begins
     *                                           its {@code ChannelCompleted} log scan; set to the
     *                                           contract deployment block to avoid rescanning a large
     *                                           chain from genesis
     * @param predefinedChannels              hex-encoded channel ids registered at startup
     *                                           (used when discovery is disabled, or alongside it)
     * @param perChannelSigningPrivateKeyHex  per-channel signing-key overrides keyed by
     *                                           channel id (predefined or discovered later)
     */
    public record ClprServiceConfig(
            String defaultSigningPrivateKeyHex,
            String localNetwork,
            String serviceAddress,
            boolean discoverChannels,
            long discoveryStartBlock,
            List<String> predefinedChannels,
            Map<String, String> perChannelSigningPrivateKeyHex) {}

    /**
     * A named local network: a chain the relay connects to locally.
     *
     * <p>The {@code proofType} selects the correct {@code BundlePayloadCodec} for inbound sync payloads
     * and the {@code getLedgerConfiguration} payload type. The typed sub-blocks ({@code evm},
     * {@code qbft}, {@code qbftContractMode}, {@code beacon}) carry the network
     * connection and proof parameters required to make RPC calls and build bundles.
     *
     * @param id               unique identifier for this network (referenced by
     *                         {@link ClprServiceConfig})
     * @param proofType        proof format discriminator used to build the implementation bundle and
     *                         to select the {@code BundlePayloadCodec} for inbound bundles
     * @param evm              EVM network connection parameters; non-null when {@code proofType} is
     *                         {@link ProofType#QBFT}, {@link ProofType#QBFTContractMode},
     *                         or {@link ProofType#EthereumPOS}
     * @param beacon           Ethereum-PoS beacon (consensus-layer) proof parameters; non-null when
     *                         {@code proofType} is {@link ProofType#EthereumPOS}, otherwise
     *                         {@code null}
     * @param qbftContractMode QBFT contract-mode proof parameters; non-null when {@code proofType} is
     *                         {@link ProofType#QBFTContractMode}, otherwise {@code null}
     * @param qbft             QBFT hop-based header-mode proof parameters; non-null when
     *                         {@code proofType} is {@link ProofType#QBFT}, otherwise {@code null}
     */
    public record LocalNetworkConfig(
            String id,
            ProofType proofType,
            CommonEvmParams evm,
            @Nullable BeaconConfig beacon,
            @Nullable QbftContractModeConfig qbftContractMode,
            @Nullable QbftConfig qbft) {

        /** A network with no {@link QbftConfig}: every proof type except {@code QBFT}. */
        public LocalNetworkConfig(
                final String id,
                final ProofType proofType,
                final CommonEvmParams evm,
                @Nullable final BeaconConfig beacon,
                @Nullable final QbftContractModeConfig qbftContractMode) {
            this(id, proofType, evm, beacon, qbftContractMode, null);
        }
    }

    /**
     * Common EVM network connection parameters. Present on {@link LocalNetworkConfig} entries whose
     * {@code proofType} is {@link ProofType#QBFT}
     * or {@link ProofType#QBFTContractMode} — both run an EVM JSON-RPC and the
     * {@code ClprService} contract. Proof-format-specific parameters live in the separate
     * {@link QbftConfig} and {@link QbftContractModeConfig} blocks.
     *
     * @param jsonRpcUrl          HTTP URL of the EVM JSON-RPC endpoint
     *                            (default: {@code http://localhost:8545})
     * @param chainId             EIP-155 chain identifier (default: {@code 1} — Ethereum mainnet)
     * @param maxGasPriceCap      hard cap on {@code maxFeePerGas} in wei; the default
     *                            {@link Long#MAX_VALUE} imposes no cap
     * @param gasPriorityFee      EIP-1559 priority fee in wei (default: {@code 2000000000} = 2 gwei)
     * @param gasBufferMultiplier multiplier applied to the current {@code baseFeePerGas} when
     *                            computing {@code maxFeePerGas} (default: {@code 1.2})
     * @param pollIntervalMs      interval in milliseconds between successive on-chain state polls by
     *                            the listener (default: {@code 1000} = 1 s)
     * @param requestTimeoutMs    per-request JSON-RPC response timeout in milliseconds; on expiry the
     *                            request is treated as a transient error and retried up to
     *                            {@code maxRpcRetries} times (default: {@code 30000} = 30 s)
     * @param maxRpcRetries       maximum JSON-RPC retry attempts on transient errors (channel
     *                            refused, timeout, HTTP 429/503); total attempts is one more than
     *                            this (default: {@code 3})
     */
    public record CommonEvmParams(
            String jsonRpcUrl,
            long chainId,
            long maxGasPriceCap,
            long gasPriorityFee,
            double gasBufferMultiplier,
            long pollIntervalMs,
            long requestTimeoutMs,
            int maxRpcRetries) {}

    /**
     * QBFT hop-based header-mode proof parameters. Present on {@link LocalNetworkConfig} entries whose
     * {@code proofType} is {@link ProofType#QBFT}. The validator set is followed by hops (one header per
     * change block), found from the headers' own {@code extraData}.
     *
     * @param maxMessagesPerBundle maximum number of messages to include in a single bundle (default:
     *                             {@code 10}); at least {@code 1}
     * @param maxHopsPerBundle     maximum number of validator-set hops in a single bundle (default:
     *                             {@code 25}); at least {@code 1}. A peer whose trust anchor is further behind
     *                             is caught up over several bundles: each one is proven at the next change
     *                             block instead of the head, and the peer's anchor moves there
     * @param maxBundleSize        maximum assembled bundle-proof size, in bytes; a bundle exceeding it is
     *                             not emitted (defence-in-depth against a gas/size blowup on the peer's
     *                             {@code submitBundle}). Hops ride in the same bundle as messages, so lower
     *                             {@code maxHopsPerBundle} if validator sets are large enough that this cap
     *                             is reached first (default: {@code 1048576}); at least {@code 1}
     */
    public record QbftConfig(int maxMessagesPerBundle, int maxHopsPerBundle, long maxBundleSize) {

        public QbftConfig {
            // The one rule for these bounds lives in QbftBundleLimits; building it here fails a bad value at load.
            new QbftBundleLimits(maxMessagesPerBundle, maxHopsPerBundle, maxBundleSize);
        }

        /** The bundle bounds for {@code QbftBundleConstructor}; the one place these fields are mapped to them. */
        public QbftBundleLimits limits() {
            return new QbftBundleLimits(maxMessagesPerBundle, maxHopsPerBundle, maxBundleSize);
        }
    }

    /**
     * QBFT "contract" validator-selection mode proof parameters. Present on
     * {@link LocalNetworkConfig} entries whose {@code proofType} is
     * {@link ProofType#QBFTContractMode}: the network's validator set is held by a validator smart
     * contract (e.g. the Consensys
     * <a href="https://github.com/Consensys/validator-smart-contracts">validator-smart-contracts</a>
     * reference implementation) rather than encoded in every block header. Wired to a
     * {@code ValidatorContractProofSource} implementation in {@code ClprChannelHandler}'s
     * {@code QBFTContractMode} branch — a customized network can supply its own implementation there
     * without touching this config shape, as long as it produces the {@code ContractProof} form the
     * on-chain verifier checks.
     *
     * <p>{@code arraySlotHex} depends on the deployed validator contract's storage layout — the
     * default {@code StandardValidatorContractProofSource} assumes a plain Solidity
     * {@code address[]} state variable (length at the slot, elements at
     * {@code keccak256(slot) + i}); read the deployed contract's storage layout to find the slot for
     * a customized implementation.
     *
     * @param validatorContractAddress hex address of the deployed validator contract
     * @param arraySlotHex             hex-encoded storage slot of the validator contract's
     *                                 {@code address[]} array (32 bytes, {@code 0x}-prefixed or not)
     * @param maxMessagesPerBundle     maximum number of messages to include in a single bundle
     *                                 (default: {@code 10})
     * @param maxHopsPerBundle         maximum number of validator-set hops in a single bundle (default:
     *                                 {@code 5}); at least {@code 1}. Every hop re-proves the whole array, so
     *                                 the default is lower than header mode's. A peer further behind is caught
     *                                 up over several bundles, each proven at the next change block
     * @param maxBundleSize            maximum assembled bundle-proof size, in bytes; a bundle exceeding it
     *                                 is not emitted (defence-in-depth against a gas/size blowup on the
     *                                 peer's {@code submitBundle}), a backstop behind
     *                                 {@code maxHopsPerBundle} (default: {@code 1048576}); at least {@code 1}
     */
    public record QbftContractModeConfig(
            String validatorContractAddress,
            String arraySlotHex,
            int maxMessagesPerBundle,
            int maxHopsPerBundle,
            long maxBundleSize) {

        public QbftContractModeConfig {
            new QbftBundleLimits(maxMessagesPerBundle, maxHopsPerBundle, maxBundleSize);
        }

        /**
         * The bundle bounds for {@code QbftContractModeBundleConstructor}; the one place these fields are mapped
         * to them.
         */
        public QbftBundleLimits limits() {
            return new QbftBundleLimits(maxMessagesPerBundle, maxHopsPerBundle, maxBundleSize);
        }

        /**
         * Parses {@link #arraySlotHex} into the storage slot it names. The single parse point for
         * this value — both {@code RelayConfigLoader} (validation) and {@code ClprChannelHandler}
         * (wiring) call this rather than parsing the hex string themselves.
         *
         * @return the parsed slot
         * @throws IllegalArgumentException if the value is not valid hex, is negative, or exceeds 256 bits
         */
        public BigInteger arraySlot() {
            final String stripped = arraySlotHex.startsWith("0x") || arraySlotHex.startsWith("0X")
                    ? arraySlotHex.substring(2)
                    : arraySlotHex;
            final BigInteger slot = new BigInteger(stripped, 16);
            if (slot.signum() < 0 || slot.bitLength() > 256) {
                throw new IllegalArgumentException(
                        "arraySlotHex '" + arraySlotHex + "' must be a non-negative value not exceeding 256 bits");
            }
            return slot;
        }
    }

    /**
     * Ethereum-PoS beacon (consensus-layer) configuration. Present on {@link LocalNetworkConfig}
     * entries whose {@code proofType} is {@link ProofType#EthereumPOS}.
     *
     * @param beaconApiUrl         HTTP URL of the beacon node REST API
     *                             (default: {@code http://localhost:5052})
     * @param maxMessagesPerBundle maximum number of messages to include in a single bundle
     *                             (default: {@code 10})
     * @param maxRetries           maximum retry attempts for a beacon API call on a transient
     *                             failure, in addition to the initial attempt (default: {@code 3})
     * @param requestTimeoutMs     per-request beacon API response timeout in milliseconds
     *                             (default: {@code 30000} = 30 s)
     * @param maxRotationsPerBundle ceiling on sync-committee rotations packed into one bundle (default:
     *                             {@code 30}). A peer this many periods behind (or fewer) is caught up and its
     *                             message delivered in a single bundle against the current finalized block; a
     *                             peer further behind is advanced over several rotation-only bundles. Must be
     *                             at least 1 and must not exceed the on-chain verifier's {@code MAX_ROTATIONS}
     *                             (30) or every over-sized catch-up bundle reverts on-chain.
     * @param maxBundleSize        maximum assembled bundle-proof size, in bytes; a bundle exceeding it is
     *                             not emitted (default: {@code 1048576} = 1 MiB). Must be at least 1.
     */
    public record BeaconConfig(
            String beaconApiUrl,
            int maxMessagesPerBundle,
            int maxRetries,
            long requestTimeoutMs,
            int maxRotationsPerBundle,
            long maxBundleSize) {
        public BeaconConfig {
            if (maxBundleSize < 1) {
                throw new IllegalArgumentException("beacon.maxBundleSize must be at least 1 byte");
            }
            if (maxRotationsPerBundle < 1) {
                throw new IllegalArgumentException(
                        "beacon.maxRotationsPerBundle must be at least 1, got " + maxRotationsPerBundle);
            }
        }
    }

    /**
     * gRPC server configuration. The server hosts {@code sync} and {@code getLedgerConfiguration} on
     * one port, in plaintext by default or over TLS when {@code tlsEnabled} is set.
     *
     * <p>It also carries the transport policy of the outbound peer client ({@code clientTls*}).
     *
     * <p>System properties: {@code relay.grpc.port}, {@code relay.grpc.maxMessageSize},
     * {@code relay.grpc.tlsEnabled}, {@code relay.grpc.tlsCertificateChainFile},
     * {@code relay.grpc.tlsPrivateKeyFile}, {@code relay.grpc.clientTlsMode},
     * {@code relay.grpc.clientTlsPinnedCertificateHashes} (comma-separated)
     *
     * @param port                    TCP port the gRPC server listens on (default: {@code 9545})
     * @param maxMessageSize          maximum gRPC message size in bytes (default: {@code 1048576} = 1 MiB).
     *                                Applied symmetrically to the inbound PBJ-Helidon server and to
     *                                outbound {@code ClprEndpointClient} Netty channels
     * @param tlsEnabled              serve the gRPC port over TLS instead of plaintext (default:
     *                                {@code false}). TLS here is server-authenticated only; clients are not
     *                                asked for a certificate. When {@code true},
     *                                {@code tlsCertificateChainFile} and {@code tlsPrivateKeyFile} are required
     * @param tlsCertificateChainFile path to the PEM X.509 certificate chain the server presents, leaf first
     *                                (default: empty; required when {@code tlsEnabled}, ignored otherwise)
     * @param tlsPrivateKeyFile       path to the unencrypted PEM private key matching the leaf certificate: RSA
     *                                (PKCS#8 or PKCS#1) or ECDSA (PKCS#8 only; SEC1 {@code BEGIN EC PRIVATE KEY}
     *                                is rejected) (default: empty; required when {@code tlsEnabled}, ignored
     *                                otherwise)
     * @param clientTlsMode           how the outbound peer client dials peers: {@code plaintext} (default),
     *                                {@code auto} (TLS first, plaintext only when the peer does not speak TLS)
     *                                or {@code tls} (TLS only). Independent of the server's {@code tlsEnabled}
     * @param clientTlsPinnedCertificateHashes SHA-384 hashes of peer certificates to accept over TLS regardless
     *                                of chain, as published by the mirror node ({@code node_cert_hash}):
     *                                96 hex characters, optional {@code 0x} prefix (default: none). Peers
     *                                whose certificate chains to a CA in the JDK default trust store are
     *                                accepted without a pin. Not allowed when {@code clientTlsMode} is
     *                                {@code plaintext}
     */
    @ConfigData("relay.grpc")
    public record GrpcConfig(
            @ConfigProperty(defaultValue = "9545") int port,

            @Positive @ConfigProperty(defaultValue = "1048576")
            int maxMessageSize,

            @ConfigProperty(defaultValue = "false") boolean tlsEnabled,

            @ConfigProperty(defaultValue = "") String tlsCertificateChainFile,

            @ConfigProperty(defaultValue = "") String tlsPrivateKeyFile,

            @ConfigProperty(defaultValue = "plaintext") String clientTlsMode,

            @ConfigProperty(defaultValue = "") List<String> clientTlsPinnedCertificateHashes) {

        public GrpcConfig {
            if (tlsEnabled) {
                if (tlsCertificateChainFile == null || tlsCertificateChainFile.isBlank()) {
                    throw new IllegalArgumentException(
                            "relay.grpc.tlsCertificateChainFile is required when relay.grpc.tlsEnabled=true");
                }
                if (tlsPrivateKeyFile == null || tlsPrivateKeyFile.isBlank()) {
                    throw new IllegalArgumentException(
                            "relay.grpc.tlsPrivateKeyFile is required when relay.grpc.tlsEnabled=true");
                }
            }
            final ClientTlsMode mode = parseClientTlsMode(clientTlsMode);
            final Set<String> pins = normalizePins(clientTlsPinnedCertificateHashes);
            if (mode == ClientTlsMode.PLAINTEXT && !pins.isEmpty()) {
                throw new IllegalArgumentException(
                        "relay.grpc.clientTlsPinnedCertificateHashes has no effect when relay.grpc.clientTlsMode is"
                                + " plaintext; set clientTlsMode to auto or tls");
            }
        }

        /**
         * A plaintext gRPC server on {@code port} and a plaintext outbound client; TLS is off and no key
         * material or certificate pins are configured. A factory rather than a second constructor because
         * swirlds-config requires config records to have exactly one.
         */
        public static GrpcConfig plaintext(final int port, final int maxMessageSize) {
            return new GrpcConfig(port, maxMessageSize, false, "", "", "plaintext", List.of());
        }

        /**
         * The outbound client's transport policy.
         *
         * @return the parsed {@code clientTlsMode}
         */
        public ClientTlsMode clientTlsPolicy() {
            return parseClientTlsMode(clientTlsMode);
        }

        /**
         * The pinned peer certificate hashes in normalized form (lower-case hex, no {@code 0x}).
         *
         * @return the pinned hashes, empty when none are configured
         */
        public Set<String> pinnedCertificateHashes() {
            return normalizePins(clientTlsPinnedCertificateHashes);
        }

        private static ClientTlsMode parseClientTlsMode(final String value) {
            try {
                return ClientTlsMode.parse(value);
            } catch (final IllegalArgumentException e) {
                throw new IllegalArgumentException("relay.grpc.clientTlsMode: " + e.getMessage(), e);
            }
        }

        private static Set<String> normalizePins(@Nullable final List<String> hashes) {
            if (hashes == null) {
                return Set.of();
            }
            final var normalized = new LinkedHashSet<String>();
            for (final String hash : hashes) {
                if (hash == null || hash.isBlank()) {
                    continue; // an empty default, or a stray comma in the system-property form
                }
                try {
                    normalized.add(CertificateHashes.normalize(hash));
                } catch (final IllegalArgumentException e) {
                    throw new IllegalArgumentException(
                            "relay.grpc.clientTlsPinnedCertificateHashes: " + e.getMessage(), e);
                }
            }
            return Collections.unmodifiableSet(normalized);
        }
    }

    /**
     * Failure-backoff policy for the relay's per-channel loops (the sync loop and the listener
     * poll loop). When a loop iteration throws an unchecked exception the loop survives, logs at
     * ERROR, and waits a bounded, exponentially-growing delay before retrying — never the tight
     * per-iteration cadence. The first clean iteration resets the backoff.
     *
     * <p>System properties: {@code relay.backoff.baseMs}, {@code relay.backoff.capMs}
     *
     * @param baseMs first-failure backoff in milliseconds; the delay doubles per consecutive failure
     *               up to {@code capMs} (default: {@code 1000} = 1 s)
     * @param capMs  ceiling on the per-failure backoff in milliseconds (default: {@code 30000} =
     *               30 s)
     */
    @ConfigData("relay.backoff")
    public record BackoffConfig(
            @Positive @ConfigProperty(defaultValue = "1000") long baseMs,

            @Positive @ConfigProperty(defaultValue = "30000")
            long capMs) {
        public BackoffConfig {
            if (capMs < baseMs)
                throw new IllegalArgumentException(
                        "relay.backoff.capMs (" + capMs + ") must be >= baseMs (" + baseMs + ")");
        }
    }
}
