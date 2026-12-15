// SPDX-License-Identifier: Apache-2.0
package org.hiero.clpr.relay.integration;

import java.time.Duration;
import org.testcontainers.containers.GenericContainer;
import org.testcontainers.containers.wait.strategy.Wait;
import org.testcontainers.images.builder.Transferable;
import org.testcontainers.utility.MountableFile;

/**
 * A {@link GenericContainer} wrapper for running Hyperledger Besu in development mode. The
 * container exposes an HTTP JSON-RPC endpoint (see {@link #jsonRpcUrl()}) and auto-mines a
 * new block for each submitted transaction.
 *
 * <p>The dev-mode genesis funds {@link #DEV_ADDRESS} with a large balance. The corresponding
 * private key is {@link #DEV_PRIVATE_KEY} — this is the well-known Besu dev key documented in
 * the Besu quickstart guide and must not be used on any real network.
 */
public final class BesuContainer extends GenericContainer<BesuContainer> {

    /** Well-known Besu dev private key (documented in Besu docs). Test use only. */
    public static final String DEV_PRIVATE_KEY = "8f2a55949038a9610f50fb23b5883af3b4ecb3c3bb792cbcefbd1542c692be63";

    /** Well-known Besu dev account address. */
    public static final String DEV_ADDRESS = "0xfe3b557e8fb62b89f4916b721be55ceb828dbd73";

    /** The chain id used by Besu in {@code --network=dev} mode. */
    public static final long CHAIN_ID = 1337L;

    private static final int JSON_RPC_PORT = 8545;

    /**
     * Create a new Besu container.
     *
     * <p>Runs {@code hyperledger/besu:26.5.0} — the same image as the e2e {@code BesuNode} — so the
     * genesis can enable Prague ({@code pragueTime:0}) and with it the EIP-2537 BLS12-381 precompiles the
     * Ethereum sync-committee verifier needs. Besu 26.x ships the Pectra system-contract addresses by
     * default, so a Prague genesis boots without declaring them (25.7.0 refused: "Withdrawal Request
     * Contract Address not found"). The {@code --miner-enabled} / {@code --miner-coinbase} flags 26.x
     * removed are not needed under QBFT: block production is driven by the validator node key below (and
     * {@code createemptyblocks} in the genesis keeps the head advancing when no transactions flow).
     */
    public BesuContainer() {
        super("hyperledger/besu:26.5.0");
        withExposedPorts(JSON_RPC_PORT);
        withCommand(
                "--genesis-file=/genesis.json",
                // The node's key MUST be the single validator hardcoded in the genesis extraData
                // (DEV_ADDRESS). QBFT only lets a validator propose; without this Besu generates a random
                // node key, is not in the validator set, and never produces a block — so the chain stays
                // at genesis and any tx receipt never arrives. (Mining-free tests didn't surface this.)
                "--node-private-key-file=/node-key",
                "--rpc-http-enabled",
                "--rpc-http-host=0.0.0.0",
                "--rpc-http-port=" + JSON_RPC_PORT,
                "--rpc-http-api=ETH,NET,WEB3,DEBUG,MINER,ADMIN,QBFT",
                "--host-allowlist=*",
                "--min-gas-price=0",
                "--data-path=/tmp/besu");
        withCopyToContainer(MountableFile.forClasspathResource("besu-genesis.json"), "/genesis.json");
        // The validator's private key (DEV_ADDRESS's key), so this node is the QBFT proposer.
        withCopyToContainer(Transferable.of("0x" + DEV_PRIVATE_KEY), "/node-key");
        // Besu returns HTTP 415 to GET on the JSON-RPC endpoint (it expects POST with a body),
        // so we can't use the built-in HTTP wait strategy with a predicate. Wait on the log
        // line emitted once the JSON-RPC service is listening.
        waitingFor(Wait.forLogMessage(".*JSON-RPC service started.*", 1).withStartupTimeout(Duration.ofMinutes(2)));
    }

    /**
     * The full URL (including scheme, host, and mapped port) where the Besu JSON-RPC endpoint
     * can be reached.
     */
    public String jsonRpcUrl() {
        return "http://" + getHost() + ":" + getMappedPort(JSON_RPC_PORT);
    }

    public String validatorAddress() {
        // Single validator hardcoded in extraData of besu-genesis.json
        return "0xfe3b557e8fb62b89f4916b721be55ceb828dbd73";
    }
}
