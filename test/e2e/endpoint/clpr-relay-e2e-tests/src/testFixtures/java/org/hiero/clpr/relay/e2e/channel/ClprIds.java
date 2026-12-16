// SPDX-License-Identifier: Apache-2.0
package org.hiero.clpr.relay.e2e.channel;

import java.math.BigInteger;
import java.nio.charset.StandardCharsets;
import org.hiero.clpr.relay.evm.common.AbiCodec;
import org.hiero.clpr.relay.evm.common.jsonrpc.EvmJsonRpcClient;

/**
 * Channel and connector identifiers, plus the digest a connector registration signs.
 *
 * <p>The two ids are read back from the contract via {@code eth_call} rather than recomputed here.
 * Both derivations are consensus-critical — {@code channelId} hashes both sides' chain id, service
 * address and verifier in a canonical order together with a salt — and a local reimplementation
 * would be one contract change away from silently producing ids that no longer match. Since
 * {@code deriveChannelId} and {@code deriveConnectorId} are exposed precisely so callers can compute
 * an id before opening a channel or registering a connector, asking the contract is both cheaper and
 * drift-proof.
 *
 * <p>The registration digest <em>is</em> computed locally: it is a plain {@code keccak256} over packed
 * bytes with no contract-side helper to call, and it has to be signed off-chain anyway.
 */
public final class ClprIds {

    private ClprIds() {}

    /**
     * Ask the service to derive the channel id.
     *
     * <p>Callable on either side of a channel: the derivation orders the two sides canonically, so
     * chain A (local A, peer B) and chain B (local B, peer A) yield the same value as long as each passes
     * its own verifier as {@code verifier} and the other chain's as {@code peerVerifier}.
     *
     * @param rpc JSON-RPC client for the chain to ask
     * @param serviceAddress that chain's {@code ClprService}
     * @param peerChainId the peer's CAIP-2 id as the local verifier's {@code verifyConfig} returns it,
     *     e.g. {@code eip155:31338}
     * @param peerServiceAddress the peer {@code ClprService} as {@code verifyConfig} returns it: the raw
     *     20 bytes for an EVM peer
     * @param verifier the verifier this chain's service uses for the peer
     * @param peerVerifier the peer's verifier for this chain: the raw 20 bytes for an EVM peer
     * @param salt32 32-byte label distinguishing channels between the same services and verifiers
     * @return the 32-byte channel id
     */
    public static byte[] deriveChannelId(
            final EvmJsonRpcClient rpc,
            final String serviceAddress,
            final String peerChainId,
            final byte[] peerServiceAddress,
            final String verifier,
            final byte[] peerVerifier,
            final byte[] salt32) {
        final byte[] tailChainId = AbiCodec.encodeBytes(peerChainId.getBytes(StandardCharsets.UTF_8));
        final byte[] tailPeerService = AbiCodec.encodeBytes(peerServiceAddress);
        final byte[] tailPeerVerifier = AbiCodec.encodeBytes(peerVerifier);
        // Head: [0] offset(peerChainId), [1] offset(peerServiceAddress), [2] verifier,
        // [3] offset(peerVerifier), [4] salt.
        final long headSize = 5L * 32L;
        final long offChainId = headSize;
        final long offPeerService = offChainId + tailChainId.length;
        final long offPeerVerifier = offPeerService + tailPeerService.length;

        final byte[] callData = AbiCodec.concat(
                AbiCodec.functionSelector("deriveChannelId(string,bytes,address,bytes,bytes32)"),
                AbiCodec.encodeUint(offChainId),
                AbiCodec.encodeUint(offPeerService),
                AbiCodec.encodeAddress(verifier),
                AbiCodec.encodeUint(offPeerVerifier),
                AbiCodec.encodeBytes32(salt32),
                tailChainId,
                tailPeerService,
                tailPeerVerifier);
        return callForBytes32(rpc, serviceAddress, callData, "deriveChannelId");
    }

    /**
     * Ask the service to derive a connector id: {@code keccak256(pubKey64 || salt)}, the same on every channel.
     *
     * @param rpc JSON-RPC client
     * @param serviceAddress the {@code ClprService}
     * @param pubKey64 operator public key, 64 bytes uncompressed
     * @param salt32 operator-chosen 32-byte label
     * @return the 32-byte connector id
     */
    public static byte[] deriveConnectorId(
            final EvmJsonRpcClient rpc, final String serviceAddress, final byte[] pubKey64, final byte[] salt32) {
        // Head: [0] offset to pubKey (bytes), [1] salt (inline).
        final long headSize = 2L * 32L;
        final byte[] callData = AbiCodec.concat(
                AbiCodec.functionSelector("deriveConnectorId(bytes,bytes32)"),
                AbiCodec.encodeUint(headSize),
                AbiCodec.encodeBytes32(salt32),
                AbiCodec.encodeUint(pubKey64.length),
                AbiCodec.padRight32(pubKey64));
        return callForBytes32(rpc, serviceAddress, callData, "deriveConnectorId");
    }

    /**
     * Digest a connector key signs for {@code createConnector}: {@code keccak256(abi.encodePacked(uint256 chainId,
     * address service, bytes32 channelId, bytes32 connectorId, address connectorContract, address admin,
     * uint256 stake))}.
     *
     * <p>Sign it with {@code EthSigner.signMessage}, which applies the EIP-191 personal-sign prefix — the
     * contract recovers with that same prefix, so signing the bare digest would fail recovery.
     *
     * @param chainId the chain's EVM chain id ({@code block.chainid})
     * @param serviceAddress the {@code ClprService}
     * @param channelId the channel the connector serves
     * @param connectorId the connector id
     * @param connectorContract the connector contract
     * @param admin the connector admin
     * @param stakeWei the stake sent as the call's value
     * @return the 32-byte digest to sign
     */
    public static byte[] registrationDigest(
            final long chainId,
            final String serviceAddress,
            final byte[] channelId,
            final byte[] connectorId,
            final String connectorContract,
            final String admin,
            final BigInteger stakeWei) {
        return AbiCodec.Keccak256.keccak256(AbiCodec.concat(
                AbiCodec.encodeUint(chainId),
                address20(serviceAddress),
                channelId,
                connectorId,
                address20(connectorContract),
                address20(admin),
                AbiCodec.encodeUint256(stakeWei)));
    }

    // encodePacked: 20 raw address bytes, not ABI-padded.
    private static byte[] address20(final String hexAddress) {
        final byte[] addressBytes = AbiCodec.fromHex(hexAddress);
        if (addressBytes.length != 20) {
            throw new IllegalArgumentException("expected a 20-byte address, got " + addressBytes.length + " bytes");
        }
        return addressBytes;
    }

    private static byte[] callForBytes32(
            final EvmJsonRpcClient rpc, final String serviceAddress, final byte[] callData, final String what) {
        final String result = rpc.ethCall(serviceAddress, AbiCodec.toHex(callData), "latest");
        final byte[] decoded = AbiCodec.fromHex(result);
        if (decoded.length < 32) {
            throw new IllegalStateException(
                    what + " on " + serviceAddress + " returned " + decoded.length + " bytes, expected 32: " + result);
        }
        return AbiCodec.decodeBytes32(decoded, 0);
    }
}
