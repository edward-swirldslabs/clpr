// SPDX-License-Identifier: Apache-2.0
package org.hiero.clpr.relay.e2e.chain;

import com.hedera.pbj.runtime.io.buffer.Bytes;
import java.io.ByteArrayOutputStream;
import java.nio.charset.StandardCharsets;
import java.util.List;
import org.hiero.clpr.relay.ethereum.EthereumPosConfigProofCodec;
import org.hiero.clpr.relay.ethereum.EthereumPosConfigProofCodec.ConfigProofMaterial;
import org.hiero.clpr.relay.ethereum.beacon.BeaconApiClient;
import org.hiero.clpr.relay.ethereum.beacon.LightClientBootstrap;
import org.hiero.clpr.relay.ethereum.beacon.LightClientUpdate;
import org.hiero.clpr.relay.evm.common.AbiCodec;

/**
 * Builds the RLP {@code ConfigPayload} the Ethereum sync-committee verifier ({@code EthMainnetVerifier}
 * / its devnet subclass {@code EthE2EVerifier}) consumes in {@code verifyConfig} to seed a channel's
 * initial trust anchor.
 *
 * <p>This is the <b>light-client bootstrap + signed-update</b> layout: the two committees are proven
 * against beacon state roots rather than trusted. All twelve fields are buildable purely from a light
 * client — the whole point of the model:
 * <ul>
 *   <li><b>bootstrap</b> ({@code /eth/v1/beacon/light_client/bootstrap}) — supplies {@code anchorHeader}
 *       (period {@code P = slot / slotsPerSyncCommitteePeriod}), the {@code current} committee, and the
 *       {@code current_sync_committee} branch;</li>
 *   <li><b>update</b> ({@code /eth/v1/beacon/light_client/updates?start_period=P&count=1}) — supplies the
 *       {@code updateHeader} (its attested header, signed by {@code current}), the {@code syncAggregate},
 *       the {@code next} committee (period {@code P+1}), and the {@code next_sync_committee} branch.</li>
 * </ul>
 * The actual RLP encoding (committees, headers, branches, sync aggregate, and the reconstructed
 * non-signer proofs) is delegated to the production {@link EthereumPosConfigProofCodec}, so a config-seed
 * proof and a later bundle rotation encode identically.
 *
 * <p>The {@code ledgerConfiguration} field is the protobuf {@code ClprMessage} CONTROL wrapper the
 * verifier decodes ({@code control{ config_update{ LedgerConfiguration } } }), hand-encoded here to match
 * {@code ClprProtobuf.encodeControlMessage} on the contract side. {@code codeHash} is
 * {@code keccak256(eth_getCode(serviceAddress))} — the account code hash later bundles' account proofs
 * must match.
 *
 * <p>Pair this with an EMPTY config-time manifest proof: {@code EthMainnetVerifier._verifyConfigEndpointManifest}
 * returns the uninitialized (bring-up) manifest for an empty proof, so no execution-state manifest proof
 * is needed at establishment.
 */
public final class EthConfigProofBuilder {

    // Generous per-channel throttles advertised in the seeded config. The Ethereum verifier does not
    // prove these against any storage (the manifest proof is skipped), so they are trusted as given;
    // they only need to be at least as large as anything the relay packs into a bundle.
    private static final long MAX_MESSAGES_PER_BUNDLE = 100L;
    private static final long MAX_MESSAGE_PAYLOAD_BYTES = 16_384L;
    private static final long MAX_GAS_PER_MESSAGE = 5_000_000L;
    private static final long MAX_QUEUE_DEPTH = 1_024L;
    private static final long MAX_SYNC_BYTES = 1_000_000L;
    private static final long MAX_LOCAL_ENDPOINTS = 0L;
    private static final long MAX_PEER_ENDPOINTS = 0L;

    /** CLPR protocol version baked into the seeded ledger configuration (matches {@code RelayProtocol}). */
    private static final long PROTOCOL_VERSION = 1L;

    private EthConfigProofBuilder() {}

    /**
     * Build the twelve-field config proof against the Ethereum devnet's beacon + execution state.
     *
     * @param beacon            the Ethereum beacon-node client (consensus layer)
     * @param ethRpc            the Ethereum execution-layer JSON-RPC client
     * @param ethServiceAddress the {@code ClprService} address on the Ethereum chain (0x-prefixed, 20 bytes)
     * @param ethCaip2          the Ethereum chain's CAIP-2 id (e.g. {@code eip155:<id>})
     * @return the RLP-encoded config proof
     */
    public static byte[] buildConfigProof(
            final BeaconApiClient beacon,
            final org.hiero.clpr.relay.evm.common.jsonrpc.EvmJsonRpcClient ethRpc,
            final String ethServiceAddress,
            final String ethCaip2) {
        final String code = ethRpc.ethGetCode(ethServiceAddress, "latest");
        if (code == null || code.isBlank() || "0x".equals(code)) {
            throw new IllegalStateException(
                    "no code at ClprService " + ethServiceAddress + " — cannot build a config trust anchor for it");
        }
        final Bytes codeHash = Bytes.wrap(AbiCodec.Keccak256.keccak256(AbiCodec.fromHex(code)));

        // Bootstrap (period P): anchor header + current committee + its SSZ branch under the header's state root.
        final LightClientBootstrap bootstrap = beacon.getBootstrap(beacon.getFinalizedBlockRootHex());
        final long slotsPerPeriod = beacon.getSlotsPerSyncCommitteePeriod();
        final long period = bootstrap.header().beacon().slot() / slotsPerPeriod;

        // Period-P update: the attested header the current committee signed, revealing the next committee
        // (period P+1) + its branch under the update header's state root. Same source rotations use.
        final List<LightClientUpdate> updates = beacon.getUpdates(period, 1);
        if (updates.isEmpty()) {
            throw new IllegalStateException(
                    "no light-client update for period " + period + " — the devnet has not produced one yet");
        }
        final LightClientUpdate update = updates.getFirst();
        if (update.nextSyncCommittee() == null || update.nextSyncCommitteeBranch() == null) {
            throw new IllegalStateException("no next_sync_committee in the light-client update for period " + period
                    + " — the devnet has not produced the next committee yet");
        }

        final Bytes ledgerConfiguration =
                Bytes.wrap(encodeControlMessage(ethCaip2, AbiCodec.fromHex(ethServiceAddress)));

        return EthereumPosConfigProofCodec.encode(new ConfigProofMaterial(
                bootstrap.header().beacon(),
                bootstrap.currentSyncCommittee(),
                bootstrap.currentSyncCommitteeBranch(),
                update.attestedHeader().beacon(),
                update.syncAggregate(),
                update.nextSyncCommittee(),
                update.nextSyncCommitteeBranch(),
                beacon.getGenesisValidatorsRoot(),
                beacon.getCurrentForkVersion(),
                ledgerConfiguration,
                codeHash));
    }

    // ─────────────────────────────────────────────────────────────────────────
    //   CONTROL message protobuf — mirrors ClprProtobuf.encodeControlMessage on the contract side:
    //   ClprMessage{ control(3){ config_update(1){ LedgerConfiguration } } }.
    // ─────────────────────────────────────────────────────────────────────────

    private static byte[] encodeControlMessage(final String chainId, final byte[] serviceAddress) {
        final long seconds = System.currentTimeMillis() / 1000L;
        final byte[] timestampMsg = varintField(1, seconds); // Timestamp{ seconds=1 }; nanos (2) elided at 0
        final byte[] throttlesMsg = concat(
                varintField(1, MAX_MESSAGES_PER_BUNDLE),
                varintField(2, MAX_MESSAGE_PAYLOAD_BYTES),
                varintField(3, MAX_GAS_PER_MESSAGE),
                varintField(4, MAX_QUEUE_DEPTH),
                varintField(5, MAX_SYNC_BYTES),
                varintField(6, MAX_LOCAL_ENDPOINTS),
                varintField(7, MAX_PEER_ENDPOINTS));
        final byte[] configMsg = concat(
                varintField(1, PROTOCOL_VERSION),
                lenField(2, chainId.getBytes(StandardCharsets.UTF_8)),
                lenField(3, serviceAddress),
                lenField(4, timestampMsg),
                lenField(5, throttlesMsg));
        // ControlMessage{ config_update(1) = configMsg }, then ClprMessage{ control(3) = ControlMessage }.
        final byte[] configUpdate = lenField(1, configMsg);
        final byte[] controlMsg = lenField(1, configUpdate);
        return lenField(3, controlMsg);
    }

    /** A protobuf varint (wire type 0) field: {@code tag(fieldNo,0) ‖ varint(value)}. */
    private static byte[] varintField(final int fieldNo, final long value) {
        return concat(varint(((long) fieldNo << 3)), varint(value));
    }

    /** A protobuf length-delimited (wire type 2) field: {@code tag(fieldNo,2) ‖ varint(len) ‖ bytes}. */
    private static byte[] lenField(final int fieldNo, final byte[] value) {
        return concat(varint(((long) fieldNo << 3) | 2L), varint(value.length), value);
    }

    /** Base-128 varint encoding. */
    private static byte[] varint(final long valueIn) {
        long value = valueIn;
        final ByteArrayOutputStream out = new ByteArrayOutputStream();
        do {
            int b = (int) (value & 0x7F);
            value >>>= 7;
            if (value != 0) {
                b |= 0x80;
            }
            out.write(b);
        } while (value != 0);
        return out.toByteArray();
    }

    private static byte[] concat(final byte[]... parts) {
        final ByteArrayOutputStream out = new ByteArrayOutputStream();
        for (final byte[] p : parts) {
            out.writeBytes(p);
        }
        return out.toByteArray();
    }
}
