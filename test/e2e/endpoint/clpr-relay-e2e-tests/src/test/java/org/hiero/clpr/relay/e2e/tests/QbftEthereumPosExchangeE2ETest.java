// SPDX-License-Identifier: Apache-2.0
package org.hiero.clpr.relay.e2e.tests;

import static org.assertj.core.api.Assertions.assertThat;

import com.hedera.pbj.runtime.io.buffer.Bytes;
import com.swirlds.metrics.api.Counter;
import java.io.IOException;
import java.math.BigInteger;
import java.net.ServerSocket;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Duration;
import java.util.ArrayDeque;
import java.util.Deque;
import java.util.List;
import java.util.Map;
import org.hiero.clpr.relay.app.ProofType;
import org.hiero.clpr.relay.app.RelayConfig;
import org.hiero.clpr.relay.app.RelayInstance;
import org.hiero.clpr.relay.core.ClprChannel;
import org.hiero.clpr.relay.e2e.chain.EthConfigProofBuilder;
import org.hiero.clpr.relay.e2e.chain.EthereumPosDevnet;
import org.hiero.clpr.relay.ethereum.beacon.BeaconApiClient;
import org.hiero.clpr.relay.ethereum.beacon.BeaconApiException;
import org.hiero.clpr.relay.evm.common.AbiCodec;
import org.hiero.clpr.relay.evm.common.EthSigner;
import org.hiero.clpr.relay.evm.common.EvmContractStateReader;
import org.hiero.clpr.relay.evm.common.jsonrpc.EvmJsonRpcClient;
import org.hiero.clpr.relay.evm.common.testfixtures.TestEvmJsonRpcClient;
import org.hiero.clpr.relay.integration.AnvilTxSubmitter;
import org.hiero.clpr.relay.integration.BesuContainer;
import org.hiero.clpr.relay.integration.ContractDeployer;
import org.hiero.clpr.relay.integration.ContractInteractor;
import org.hiero.clpr.relay.integration.DeployedContracts;
import org.hiero.clpr.relay.test.harness.ChainTxSubmitter;
import org.junit.jupiter.api.Assumptions;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.condition.EnabledIfEnvironmentVariable;

/**
 * Cross-chain CLPR message exchange between a Besu <b>QBFT</b> chain and a local Ethereum
 * <b>proof-of-stake</b> chain (execution + consensus layers), exercising at least one sync-committee
 * (trust-anchor) rotation.
 *
 * <p>The Ethereum-PoS side is a {@link EthereumPosDevnet} — a Docker/Testcontainers geth + nimbus devnet on
 * the consensus "minimal" preset that boots Fulu and transitions to Gloas (EIP-7732, ePBS) a few slots in,
 * so a sync-committee period elapses in a few minutes. After the first message is sent,
 * {@link EthereumPosDevnet#awaitNextSyncCommitteePeriod} forces the finalized period to advance; the
 * subsequent Ethereum→QBFT message then requires the Ethereum-PoS relay to build a bundle that advances the
 * peer's trust anchor across that rotation (see {@code EthereumPosBundleConstructor}).
 *
 * <h2>What this asserts</h2>
 * The Besu side installs the <b>real</b> Ethereum sync-committee verifier ({@code EthE2EVerifier}, the
 * configurable-preset {@code EthMainnetVerifier}), its trust anchor seeded by a config proof built from the
 * devnet's beacon state ({@link EthConfigProofBuilder}). So the <b>Ethereum→QBFT</b> direction asserts real
 * end-to-end <em>delivery</em>: the Ethereum-PoS relay pulls its peer's state, builds a bundle that spans the
 * forced committee rotation (step 10), and that bundle's {@code submitBundle} passes the real verifier and
 * confirms on-chain ({@code sync.bundle.submissions}).
 *
 * <p>The Ethereum side keeps the {@code StubClprVerifier}, which never installs a QBFT trust anchor, so the
 * <b>QBFT→Ethereum</b> direction is not asserted: the QBFT relay sends nothing to a peer that has no anchor
 * (there is no anchor for its verifier to check a bundle against). The test also asserts the channel id
 * derives identically on both chains and that the devnet forces a sync-committee (trust-anchor) rotation.
 *
 * <p><b>EXPERIMENT build:</b> the Ethereum config proof uses the branch-less 7-field {@code ConfigPayload}
 * (committee SSZ branches removed from the verifier, committees trusted as given) — that is what makes the
 * config proof buildable from a light client. See {@link EthConfigProofBuilder}.
 *
 * <h2>Gating / prerequisites</h2>
 * Runs only when {@code RUN_E2E_TESTS} is set, and skips (does not fail) unless Docker is available on the
 * host — Docker is the only requirement; the Ethereum-PoS devnet boots from a static, checked-in genesis.
 * Relays run in-process (not containerised); an in-process relay reaches both the Besu node and the
 * geth/nimbus devnet over their host-mapped ports.
 */
@EnabledIfEnvironmentVariable(named = "RUN_E2E_TESTS", matches = ".*")
class QbftEthereumPosExchangeE2ETest {

    /** 0.01 ether — the contract's minimum endpoint bond. */
    private static final BigInteger ENDPOINT_BOND_WEI = BigInteger.valueOf(10_000_000_000_000_000L);
    /** 0.1 ether — the contract's minimum connector stake. */
    private static final BigInteger CONNECTOR_STAKE_WEI = BigInteger.valueOf(100_000_000_000_000_000L);
    /** 1 ether — prepaid inbound-execution budget funded into each connector contract. */
    private static final long CONNECTOR_FUNDING_WEI = 1_000_000_000_000_000_000L;

    private static final String BESU_CAIP2 = "eip155:" + BesuContainer.CHAIN_ID;
    private static final byte[] TEST_SALT = new byte[32]; // all-zero salt, as in the integration suite

    @Test
    void deliversEthereumToQbftAcrossAForcedTrustAnchorRotation() throws Exception {
        Assumptions.assumeTrue(EthereumPosDevnet.isAvailable(), "Docker not available; skipping");

        // Reverse-ordered teardown stack so a failure mid-setup still tears down what started.
        final Deque<AutoCloseable> closeables = new ArrayDeque<>();
        try {
            // ---- 1. Bring up both chains ------------------------------------------------------------
            final BesuContainer besu = new BesuContainer();
            besu.start();
            closeables.push(besu::stop);

            final Path devnetWork = Files.createTempDirectory("clpr-eth-pos-devnet");
            final EthereumPosDevnet devnet = EthereumPosDevnet.start("clpr-qbft-ethpos", devnetWork);
            closeables.push(devnet);
            devnet.awaitLightClientReady(Duration.ofMinutes(12));
            final long startPeriod = devnet.currentFinalizedPeriod();

            // ---- 2. One shared operator/signer identity, funded on both chains ---------------------
            // The channel id is derived from the operator pubkey + salt + both chains' CAIP-2 ids, so the
            // same operator must register on both sides for the two registrations to produce one id. The
            // operator is a dedicated clean test EOA — NOT Besu's validator key: that address carries code
            // on the Ethereum-PoS devnet EL, so it can neither receive value nor originate txs there. It is
            // funded on both chains from each chain's funder below. (Well-known test account; test use only.)
            final String operatorKey = "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d";
            final EthSigner operator = new EthSigner(operatorKey);
            final byte[] operatorPub = EthSigner.derivePublicKey(operatorKey);

            final EvmJsonRpcClient besuRpc = new TestEvmJsonRpcClient(besu.jsonRpcUrl());
            final EvmJsonRpcClient ethRpc = new TestEvmJsonRpcClient(devnet.elRpcUrl());
            // Standalone beacon client for building the Ethereum config proof. The committee size is taken
            // from the fetched committee itself (this devnet's minimal preset yields 32, matching
            // EthE2EVerifier's depth-5 preset), so it is no longer passed to the client.
            final BeaconApiClient beacon = new BeaconApiClient(devnet.beaconApiUrl(), 3, Duration.ofSeconds(30));

            final AnvilTxSubmitter besuOperatorTx = new AnvilTxSubmitter(besuRpc, operator, BesuContainer.CHAIN_ID);
            final AnvilTxSubmitter ethOperatorTx =
                    new AnvilTxSubmitter(ethRpc, operator, EthereumPosDevnet.EL_CHAIN_ID);

            // Funders: Besu's genesis-funded dev/validator account, and the devnet's prefunded account.
            // They deploy the contract stacks and top the operator up.
            final EthSigner besuDev = new EthSigner(with0x(BesuContainer.DEV_PRIVATE_KEY));
            final AnvilTxSubmitter besuDevTx = new AnvilTxSubmitter(besuRpc, besuDev, BesuContainer.CHAIN_ID);
            final EthSigner ethFunder = new EthSigner(EthereumPosDevnet.PREFUNDED_PRIVATE_KEY);
            final AnvilTxSubmitter ethFunderTx = new AnvilTxSubmitter(ethRpc, ethFunder, EthereumPosDevnet.EL_CHAIN_ID);

            // Fund the operator on both chains. 9 ETH on Ethereum: each operator tx reserves
            // gasLimit·maxFeePerGas (~1.68 ETH) up front, far above what it spends; Besu is min-gas-price 0
            // but the operator still needs balance there for the endpoint/connector bonds + connector funding.
            fund(besuRpc, besuDevTx, operator.address(), 9_000_000_000_000_000_000L);
            fund(ethRpc, ethFunderTx, operator.address(), 9_000_000_000_000_000_000L);

            // ---- 3. Deploy the CLPR contract stack on each chain (from each chain's funder) --------
            // The funder pays for the deploys, but the operator must OWN each ClprService so it can run the
            // owner-only default-economics/ledger bootstrap in step 4 (the operator can't deploy on the
            // Ethereum side itself — its balance is below the per-deploy gas reservation there).
            final ContractDeployer besuDeployer = new ContractDeployer(besuRpc, besuDevTx);
            final DeployedContracts besuContracts = besuDeployer.deploy(BESU_CAIP2, operator.address());
            final DeployedContracts ethContracts =
                    new ContractDeployer(ethRpc, ethFunderTx).deploy(EthereumPosDevnet.EL_CAIP2, operator.address());
            // Real Ethereum sync-committee verifier on the Besu side (minimal preset: 8 slots/epoch,
            // 8 epochs/period → 64-slot period, committee depth 5 → 32 members). This is what verifies
            // the Ethereum-PoS bundles the Besu relay submits, so Ethereum→QBFT can deliver for real.
            final String ethVerifierOnBesu = besuDeployer.deployEthE2EVerifier(8L, 8L, 5L);

            final ContractInteractor besuOps = new ContractInteractor(
                    besuRpc, besuOperatorTx, operator, operatorPub, besuContracts, BesuContainer.CHAIN_ID);
            final ContractInteractor ethOps = new ContractInteractor(
                    ethRpc, ethOperatorTx, operator, operatorPub, ethContracts, EthereumPosDevnet.EL_CHAIN_ID);

            // ---- 4. Bring the service up and register the operator as an endpoint on both ----------
            besuOps.bootstrapDefaults(AbiCodec.fromHex(besuContracts.clprServiceAddress()));
            ethOps.bootstrapDefaults(AbiCodec.fromHex(ethContracts.clprServiceAddress()));
            besuOps.registerEndpoint(ENDPOINT_BOND_WEI);
            ethOps.registerEndpoint(ENDPOINT_BOND_WEI);

            // ---- 5. gRPC ports + cross-wired verifier configs (each side points at the PEER relay) --
            final int besuRelayPort = findFreePort();
            final int ethRelayPort = findFreePort();

            // chainId arg = the PEER's CAIP-2; peerServiceAddr/peerPort = the PEER relay's service + sync port.
            besuOps.configureVerifierConfig(
                    besuContracts.stubVerifierAddress(),
                    EthereumPosDevnet.EL_CAIP2,
                    AbiCodec.fromHex(ethContracts.clprServiceAddress()),
                    1000,
                    ethRelayPort);
            ethOps.configureVerifierConfig(
                    ethContracts.stubVerifierAddress(),
                    BESU_CAIP2,
                    AbiCodec.fromHex(besuContracts.clprServiceAddress()),
                    1000,
                    besuRelayPort);

            // Preload each mock application's response payload ("PONG").
            final byte[] pong = "PONG".getBytes(StandardCharsets.UTF_8);
            besuOps.configureAppResponse(besuContracts.mockAppAddress(), pong);
            ethOps.configureAppResponse(ethContracts.mockAppAddress(), pong);

            // ---- 6. Register the same channel on both chains ---------------------------------------
            // Besu side installs the REAL Ethereum verifier, seeded by a config proof built from the
            // devnet's beacon state (current + next sync committee, no SSZ branches — the experiment
            // layout) plus the Ethereum service's code hash. An empty manifest proof selects bring-up
            // mode. The Ethereum side keeps the stub verifier (QBFT→Ethereum stays preview-rejected).
            final byte[] ethConfigProof = buildConfigProofPastForkBoundary(
                    devnet, beacon, ethRpc, ethContracts.clprServiceAddress(), EthereumPosDevnet.EL_CAIP2);
            final byte[] channelIdBesu = besuOps.registerActiveChannelWithConfigProof(
                    EthereumPosDevnet.EL_CAIP2,
                    AbiCodec.fromHex(ethContracts.clprServiceAddress()),
                    TEST_SALT,
                    ethVerifierOnBesu,
                    ethContracts.stubVerifierAddress(),
                    ethConfigProof,
                    new byte[0]);
            final byte[] channelIdEth = ethOps.registerActiveChannel(
                    BESU_CAIP2,
                    AbiCodec.fromHex(besuContracts.clprServiceAddress()),
                    TEST_SALT,
                    ethContracts.stubVerifierAddress(),
                    ethVerifierOnBesu);
            assertThat(channelIdEth)
                    .as("the channel id must derive identically on both chains")
                    .isEqualTo(channelIdBesu);
            final byte[] channelId = channelIdBesu;
            final String channelIdHex = "0x" + AbiCodec.toHexNoPrefix(channelId);

            // ---- 7. Fund + register a connector on each side --------------------------------------
            fund(besuRpc, besuOperatorTx, besuContracts.mockConnectorAddress(), CONNECTOR_FUNDING_WEI);
            fund(ethRpc, ethOperatorTx, ethContracts.mockConnectorAddress(), CONNECTOR_FUNDING_WEI);
            final byte[] connectorIdBesu = besuOps.createConnector(
                    channelId,
                    TEST_SALT,
                    besuContracts.mockConnectorAddress(),
                    BesuContainer.DEV_ADDRESS,
                    CONNECTOR_STAKE_WEI);
            ethOps.createConnector(
                    channelId,
                    TEST_SALT,
                    ethContracts.mockConnectorAddress(),
                    BesuContainer.DEV_ADDRESS,
                    CONNECTOR_STAKE_WEI);

            // ---- 8. Start the two in-process relays ----------------------------------------------
            final RelayConfig besuRelayCfg = relayConfig(
                    "besu",
                    ProofType.QBFT,
                    besu.jsonRpcUrl(),
                    BesuContainer.CHAIN_ID,
                    null,
                    besuRelayPort,
                    besuContracts.clprServiceAddress(),
                    operatorKey,
                    channelIdHex,
                    EthereumPosDevnet.EL_CAIP2,
                    ProofType.EthereumPOS);
            final RelayConfig ethRelayCfg = relayConfig(
                    "ethereum",
                    ProofType.EthereumPOS,
                    devnet.elRpcUrl(),
                    EthereumPosDevnet.EL_CHAIN_ID,
                    devnet.beaconApiUrl(),
                    ethRelayPort,
                    ethContracts.clprServiceAddress(),
                    operatorKey,
                    channelIdHex,
                    BESU_CAIP2,
                    ProofType.QBFT);

            final RelayInstance besuRelay = RelayInstance.build(besuRelayCfg, "qbft");
            final RelayInstance ethRelay = RelayInstance.build(ethRelayCfg, "ethpos");
            besuRelay.start();
            closeables.push(besuRelay::stop);
            ethRelay.start();
            closeables.push(ethRelay::stop);

            // ---- 9. QBFT -> Ethereum: send on the Besu side --------------------------------------
            besuOps.sendMessage(
                    channelId,
                    connectorIdBesu,
                    AbiCodec.fromHex(ethContracts.mockAppAddress()),
                    "QBFT->ETH".getBytes(StandardCharsets.UTF_8));

            // ---- 10. Force at least one sync-committee (trust-anchor) rotation on the devnet -------
            final long rotatedPeriod = devnet.awaitNextSyncCommitteePeriod(Duration.ofMinutes(12));
            assertThat(rotatedPeriod)
                    .as("the devnet's finalized sync-committee period must advance (a forced trust-anchor rotation)")
                    .isGreaterThan(startPeriod);

            // ---- 11. Ethereum -> QBFT: now the Eth-PoS relay must pack the committee rotation ------
            ethOps.sendMessage(
                    channelId,
                    connectorIdBesu,
                    AbiCodec.fromHex(besuContracts.mockAppAddress()),
                    "ETH->QBFT".getBytes(StandardCharsets.UTF_8));

            // ---- 12. Assert the on-chain verdicts -------------------------------------------------
            // Ethereum -> QBFT: the Besu channel runs the REAL EthE2EVerifier, so the Ethereum-PoS
            // relay's bundle — which spans the forced committee rotation (step 10) — must verify and
            // DELIVER on-chain, recorded as a confirmed sync.bundle.submissions on the Besu relay.
            // QBFT -> Ethereum is not asserted: the Ethereum channel runs the StubClprVerifier, which has no
            // QBFT trust anchor, so the QBFT relay has nothing to prove and sends no bundle.
            awaitSuccessfulSubmission(besuRelay, "Ethereum -> QBFT (Ethereum-PoS rotation bundle delivered on Besu)");
        } finally {
            while (!closeables.isEmpty()) {
                try {
                    closeables.pop().close();
                } catch (final Exception ignored) {
                    // best-effort teardown
                }
            }
        }
    }

    /**
     * Ethereum→QBFT delivery when the Besu-side trust anchor is several sync-committee periods behind, so the
     * catch-up bundle must chain <b>multiple</b> committee rotations before the message is verified.
     *
     * <p>The relay normally keeps the peer's on-chain anchor current by submitting rotation bundles every sync
     * cycle, so to let the anchor fall behind on purpose the Besu relay is started <em>late</em>: the channel
     * is seeded at period {@code P0}, the Ethereum message is sent, then the devnet is allowed to advance
     * {@code >= P0 + 5} periods with no Besu relay running (so the Besu anchor stays at {@code P0}). When the
     * Besu relay finally starts, its first pull carries anchor {@code P0}, so the Ethereum-PoS relay builds one
     * bundle that chains ~4 committee rotations ({@code EthereumPosBundleConstructor}) and then delivers the
     * message against the post-rotation committee — all verified on-chain by the real {@code EthE2EVerifier}.
     *
     * <p>Asserts the message lands (the Besu channel's {@code receivedMessageId} advances) and that the Besu
     * channel's trust anchor advanced by multiple periods from {@code P0} — i.e. the accepted bundle genuinely
     * carried multiple rotations, not the single step the stored {@code next} covers for free.
     */
    @Test
    void deliversEthereumToQbftAcrossMultipleTrustAnchorRotations() throws Exception {
        Assumptions.assumeTrue(EthereumPosDevnet.isAvailable(), "Docker not available; skipping");

        final Deque<AutoCloseable> closeables = new ArrayDeque<>();
        try {
            // ---- 1-7. Identical bring-up to the base test: both chains, operator, deploys (+ the real
            // Ethereum verifier on Besu), endpoints, verifier configs, channel (Besu seeded at P0), connectors.
            final BesuContainer besu = new BesuContainer();
            besu.start();
            closeables.push(besu::stop);

            final Path devnetWork = Files.createTempDirectory("clpr-eth-pos-devnet-multirot");
            final EthereumPosDevnet devnet = EthereumPosDevnet.start("clpr-qbft-ethpos-multirot", devnetWork);
            closeables.push(devnet);
            devnet.awaitLightClientReady(Duration.ofMinutes(12));

            final String operatorKey = "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d";
            final EthSigner operator = new EthSigner(operatorKey);
            final byte[] operatorPub = EthSigner.derivePublicKey(operatorKey);

            final EvmJsonRpcClient besuRpc = new TestEvmJsonRpcClient(besu.jsonRpcUrl());
            final EvmJsonRpcClient ethRpc = new TestEvmJsonRpcClient(devnet.elRpcUrl());
            final BeaconApiClient beacon = new BeaconApiClient(devnet.beaconApiUrl(), 3, Duration.ofSeconds(30));

            final AnvilTxSubmitter besuOperatorTx = new AnvilTxSubmitter(besuRpc, operator, BesuContainer.CHAIN_ID);
            final AnvilTxSubmitter ethOperatorTx =
                    new AnvilTxSubmitter(ethRpc, operator, EthereumPosDevnet.EL_CHAIN_ID);
            final EthSigner besuDev = new EthSigner(with0x(BesuContainer.DEV_PRIVATE_KEY));
            final AnvilTxSubmitter besuDevTx = new AnvilTxSubmitter(besuRpc, besuDev, BesuContainer.CHAIN_ID);
            final EthSigner ethFunder = new EthSigner(EthereumPosDevnet.PREFUNDED_PRIVATE_KEY);
            final AnvilTxSubmitter ethFunderTx = new AnvilTxSubmitter(ethRpc, ethFunder, EthereumPosDevnet.EL_CHAIN_ID);
            fund(besuRpc, besuDevTx, operator.address(), 9_000_000_000_000_000_000L);
            fund(ethRpc, ethFunderTx, operator.address(), 9_000_000_000_000_000_000L);

            final ContractDeployer besuDeployer = new ContractDeployer(besuRpc, besuDevTx);
            final DeployedContracts besuContracts = besuDeployer.deploy(BESU_CAIP2, operator.address());
            final DeployedContracts ethContracts =
                    new ContractDeployer(ethRpc, ethFunderTx).deploy(EthereumPosDevnet.EL_CAIP2, operator.address());
            final String ethVerifierOnBesu = besuDeployer.deployEthE2EVerifier(8L, 8L, 5L);

            final ContractInteractor besuOps = new ContractInteractor(
                    besuRpc, besuOperatorTx, operator, operatorPub, besuContracts, BesuContainer.CHAIN_ID);
            final ContractInteractor ethOps = new ContractInteractor(
                    ethRpc, ethOperatorTx, operator, operatorPub, ethContracts, EthereumPosDevnet.EL_CHAIN_ID);
            besuOps.bootstrapDefaults(AbiCodec.fromHex(besuContracts.clprServiceAddress()));
            ethOps.bootstrapDefaults(AbiCodec.fromHex(ethContracts.clprServiceAddress()));
            besuOps.registerEndpoint(ENDPOINT_BOND_WEI);
            ethOps.registerEndpoint(ENDPOINT_BOND_WEI);

            final int besuRelayPort = findFreePort();
            final int ethRelayPort = findFreePort();
            besuOps.configureVerifierConfig(
                    besuContracts.stubVerifierAddress(),
                    EthereumPosDevnet.EL_CAIP2,
                    AbiCodec.fromHex(ethContracts.clprServiceAddress()),
                    1000,
                    ethRelayPort);
            ethOps.configureVerifierConfig(
                    ethContracts.stubVerifierAddress(),
                    BESU_CAIP2,
                    AbiCodec.fromHex(besuContracts.clprServiceAddress()),
                    1000,
                    besuRelayPort);
            final byte[] pong = "PONG".getBytes(StandardCharsets.UTF_8);
            besuOps.configureAppResponse(besuContracts.mockAppAddress(), pong);
            ethOps.configureAppResponse(ethContracts.mockAppAddress(), pong);

            final byte[] ethConfigProof = buildConfigProofPastForkBoundary(
                    devnet, beacon, ethRpc, ethContracts.clprServiceAddress(), EthereumPosDevnet.EL_CAIP2);
            // The period the Besu channel's trust anchor is seeded at — the catch-up is measured from here.
            final long anchorPeriod = devnet.currentFinalizedPeriod();
            final byte[] channelId = besuOps.registerActiveChannelWithConfigProof(
                    EthereumPosDevnet.EL_CAIP2,
                    AbiCodec.fromHex(ethContracts.clprServiceAddress()),
                    TEST_SALT,
                    ethVerifierOnBesu,
                    ethContracts.stubVerifierAddress(),
                    ethConfigProof,
                    new byte[0]);
            ethOps.registerActiveChannel(
                    BESU_CAIP2,
                    AbiCodec.fromHex(besuContracts.clprServiceAddress()),
                    TEST_SALT,
                    ethContracts.stubVerifierAddress(),
                    ethVerifierOnBesu);
            final String channelIdHex = "0x" + AbiCodec.toHexNoPrefix(channelId);

            fund(besuRpc, besuOperatorTx, besuContracts.mockConnectorAddress(), CONNECTOR_FUNDING_WEI);
            fund(ethRpc, ethOperatorTx, ethContracts.mockConnectorAddress(), CONNECTOR_FUNDING_WEI);
            final byte[] connectorIdBesu = besuOps.createConnector(
                    channelId,
                    TEST_SALT,
                    besuContracts.mockConnectorAddress(),
                    BesuContainer.DEV_ADDRESS,
                    CONNECTOR_STAKE_WEI);
            ethOps.createConnector(
                    channelId,
                    TEST_SALT,
                    ethContracts.mockConnectorAddress(),
                    BesuContainer.DEV_ADDRESS,
                    CONNECTOR_STAKE_WEI);

            // ---- 8. Start ONLY the Ethereum relay (it serves Ethereum state to the Besu relay's pulls). The
            // Besu relay is deliberately NOT started yet, so nothing advances the Besu channel's anchor off P0.
            final RelayConfig ethRelayCfg = relayConfig(
                    "ethereum",
                    ProofType.EthereumPOS,
                    devnet.elRpcUrl(),
                    EthereumPosDevnet.EL_CHAIN_ID,
                    devnet.beaconApiUrl(),
                    ethRelayPort,
                    ethContracts.clprServiceAddress(),
                    operatorKey,
                    channelIdHex,
                    BESU_CAIP2,
                    ProofType.QBFT);
            final RelayInstance ethRelay = RelayInstance.build(ethRelayCfg, "ethpos");
            ethRelay.start();
            closeables.push(ethRelay::stop);

            // ---- 9. Send the Ethereum→QBFT message now, while the anchor is still at P0.
            ethOps.sendMessage(
                    channelId,
                    connectorIdBesu,
                    AbiCodec.fromHex(besuContracts.mockAppAddress()),
                    "ETH->QBFT".getBytes(StandardCharsets.UTF_8));

            // ---- 10. Let the devnet advance >= 5 periods past the anchor so the catch-up needs ~4 rotation
            // steps (rotations = currentFinalized - anchor - 1). ~2 min/period at SLOT_DURATION_MS=2000.
            final long targetPeriod = anchorPeriod + 5;
            awaitFinalizedPeriodAtLeast(devnet, targetPeriod, Duration.ofMinutes(15));

            // ---- 11. Start the Besu relay. Its first pull carries anchor P0, so the Ethereum-PoS relay builds
            // one bundle chaining ~4 rotations then delivering the message against the post-rotation committee.
            final RelayConfig besuRelayCfg = relayConfig(
                    "besu",
                    ProofType.QBFT,
                    besu.jsonRpcUrl(),
                    BesuContainer.CHAIN_ID,
                    null,
                    besuRelayPort,
                    besuContracts.clprServiceAddress(),
                    operatorKey,
                    channelIdHex,
                    EthereumPosDevnet.EL_CAIP2,
                    ProofType.EthereumPOS);
            final RelayInstance besuRelay = RelayInstance.build(besuRelayCfg, "qbft");
            besuRelay.start();
            closeables.push(besuRelay::stop);

            // ---- 12. Assert the multi-rotation catch-up delivered the message and advanced the anchor. -----
            awaitSuccessfulSubmission(besuRelay, "Ethereum -> QBFT (multi-rotation catch-up bundle delivered on Besu)");
            final EvmContractStateReader besuReader =
                    new EvmContractStateReader(besuRpc, besuContracts.clprServiceAddress());
            awaitBesuReceivedMessage(besuReader, channelId);
            final long finalAnchorPeriod = besuChannelAnchorPeriod(besuReader, channelId);
            assertThat(finalAnchorPeriod)
                    .as(
                            "the accepted bundle must chain multiple rotations: the Besu channel's trust-anchor "
                                    + "period must advance well beyond the seeded period %d (its stored `next` covers "
                                    + "only +1 for free)",
                            anchorPeriod)
                    .isGreaterThanOrEqualTo(anchorPeriod + 2);
        } finally {
            while (!closeables.isEmpty()) {
                try {
                    closeables.pop().close();
                } catch (final Exception ignored) {
                    // best-effort teardown
                }
            }
        }
    }

    // -------------------------------------------------------------------------
    // helpers
    // -------------------------------------------------------------------------

    /** Blocks until the devnet's finalized sync-committee period reaches {@code target}, else fails. */
    private static void awaitFinalizedPeriodAtLeast(
            final EthereumPosDevnet devnet, final long target, final Duration timeout) {
        final long deadline = System.nanoTime() + timeout.toNanos();
        while (System.nanoTime() < deadline) {
            if (devnet.currentFinalizedPeriod() >= target) {
                return;
            }
            sleep(Duration.ofSeconds(4));
        }
        throw new IllegalStateException(
                "devnet did not reach finalized sync-committee period " + target + " within " + timeout);
    }

    /** How long to wait for the late-started Besu relay to catch up and land the message on-chain. */
    private static final Duration RECEIVED_MESSAGE_TIMEOUT = Duration.ofMinutes(4);

    /** Polls the Besu channel until it records at least one received message, else fails. */
    private static void awaitBesuReceivedMessage(final EvmContractStateReader besuReader, final byte[] channelId) {
        final long deadline = System.nanoTime() + RECEIVED_MESSAGE_TIMEOUT.toNanos();
        long received = 0L;
        while (System.nanoTime() < deadline) {
            received = besuReader
                    .readChannelState(Bytes.wrap(channelId), "latest")
                    .map(ClprChannel::receivedMessageId)
                    .orElse(0L);
            if (received >= 1L) {
                return;
            }
            sleep(Duration.ofSeconds(2));
        }
        assertThat(received)
                .as(
                        "the Ethereum->QBFT message must be delivered on Besu (channel receivedMessageId) within %s",
                        RECEIVED_MESSAGE_TIMEOUT)
                .isGreaterThanOrEqualTo(1L);
    }

    /**
     * The Besu channel's trust-anchor sync-committee period, decoded from its {@code trustAnchorId} — the
     * Ethereum verifier stores it as an 8-byte big-endian period ({@code EthMainnetCodec.periodId}). Returns
     * {@code -1} when the channel or anchor id is absent.
     */
    private static long besuChannelAnchorPeriod(final EvmContractStateReader besuReader, final byte[] channelId) {
        return besuReader
                .readChannelState(Bytes.wrap(channelId), "latest")
                .map(ClprChannel::trustAnchorId)
                .filter(id -> id.length() > 0)
                .map(id -> new BigInteger(1, id.toByteArray()).longValueExact())
                .orElse(-1L);
    }

    /** Builds a single-local-network, single-service relay config for the given chain and proof type. */
    private static RelayConfig relayConfig(
            final String localNetId,
            final ProofType proofType,
            final String jsonRpcUrl,
            final long chainId,
            final String beaconApiUrl,
            final int syncPort,
            final String serviceAddress,
            final String signingKeyHex,
            final String channelIdHex,
            final String peerCaip2,
            final ProofType peerProofType) {
        final var evm = new RelayConfig.CommonEvmParams(
                jsonRpcUrl, chainId, Long.MAX_VALUE, 2_000_000_000L, 1.2, 1000L, 30_000L, 3);
        final var qbft = proofType == ProofType.QBFT ? new RelayConfig.QbftConfig(10, 25, 1_048_576L) : null;
        // The devnet runs the consensus minimal preset (32-member sync committee, not mainnet's 512); the
        // relay reads the size from each fetched committee, so it is not part of BeaconConfig.
        final var beacon = proofType == ProofType.EthereumPOS
                ? new RelayConfig.BeaconConfig(beaconApiUrl, 10, 3, 30_000L, 30, 1_048_576L)
                : null;
        final var localNetwork = new RelayConfig.LocalNetworkConfig(localNetId, proofType, evm, beacon, null, qbft);
        final var service = new RelayConfig.ClprServiceConfig(
                signingKeyHex, localNetId, serviceAddress, false, 0L, List.of(channelIdHex), Map.of());
        return new RelayConfig(
                RelayConfig.GrpcConfig.plaintext(syncPort, 1_048_576),
                List.of(localNetwork),
                List.of(service),
                new RelayConfig.BackoffConfig(1_000L, 30_000L),
                Map.of(peerCaip2, peerProofType));
    }

    /**
     * Plain-ETH value transfer, waited to a successful receipt. Uses a generous 1M gas limit on purpose: a
     * value transfer costs ~205k gas on the Ethereum-PoS devnet EL (Amsterdam charges far more than the 21k
     * an ordinary transfer takes elsewhere), so the usual 21k/100k under-gasses it and it fails out-of-gas.
     * The wait matters too — an unconfirmed transfer can still be pending when the recipient sends its first
     * tx, leaving it to see balance 0.
     */
    private static void fund(
            final EvmJsonRpcClient rpc, final ChainTxSubmitter submitter, final String to, final long weiAmount) {
        final String txHash = submitter.sendRawTx(to, new byte[0], weiAmount, 1_000_000L);
        final long deadline = System.nanoTime() + Duration.ofSeconds(60).toNanos();
        while (System.nanoTime() < deadline) {
            final var receipt = rpc.ethGetTransactionReceipt(txHash);
            if (receipt != null && !receipt.isNull()) {
                final var status = receipt.get("status");
                if (status != null && ("0x0".equalsIgnoreCase(status.asText()) || "0".equals(status.asText()))) {
                    throw new IllegalStateException("funding transfer failed to " + to + " — receipt=" + receipt);
                }
                return;
            }
            sleep(Duration.ofSeconds(1));
        }
        throw new IllegalStateException("funding tx not mined within 60s: " + txHash);
    }

    /** How long to wait for a relay to deliver a bundle on-chain. */
    private static final Duration SUBMISSION_TIMEOUT = Duration.ofMinutes(3);

    /**
     * Polls until {@code relay} records at least one on-chain-confirmed bundle submission
     * ({@code sync.bundle.submissions}), else fails. This is the delivery verdict: the relay built a
     * real bundle, its {@code submitBundle} preview PASSED the real verifier, and the transaction was
     * confirmed on-chain.
     */
    private static void awaitSuccessfulSubmission(final RelayInstance relay, final String direction) {
        final long deadline = System.nanoTime() + SUBMISSION_TIMEOUT.toNanos();
        while (System.nanoTime() < deadline) {
            if (successfulSubmissionCount(relay) >= 1L) {
                return;
            }
            sleep(Duration.ofSeconds(2));
        }
        assertThat(successfulSubmissionCount(relay))
                .as(
                        "%s: the relay must build a real bundle whose submitBundle the real verifier accepts "
                                + "and that confirms on-chain (sync.bundle.submissions) within %s",
                        direction, SUBMISSION_TIMEOUT)
                .isGreaterThanOrEqualTo(1L);
    }

    /** Sums the relay's {@code sync.bundle.submissions} counters (on-chain-confirmed deliveries). */
    private static long successfulSubmissionCount(final RelayInstance relay) {
        return relay.metrics().findMetricsByCategory("sync").stream()
                .filter(m -> m.getName().startsWith("bundle.submissions"))
                .filter(Counter.class::isInstance)
                .mapToLong(m -> ((Counter) m).get())
                .sum();
    }

    /**
     * Builds the Ethereum config proof from a fully-post-Gloas sync-committee period.
     *
     * <p>Period 0 spans the Fulu→Gloas fork (the minimal-preset devnet forks at slot 8), so seeding the
     * trust anchor there would make the relay source committees and build rotations from fork-boundary
     * light-client data. Waiting for the finalized period to reach 1 (slots ≥ 64, entirely Gloas) keeps the
     * seeded anchor and every forward rotation the relay builds on Gloas headers. The next committee for the
     * period may not be published the instant finality crosses the boundary, so {@code buildConfigProof} is
     * retried ({@link IllegalStateException}); it performs no on-chain writes, so retrying it is safe.
     */
    private static byte[] buildConfigProofPastForkBoundary(
            final EthereumPosDevnet devnet,
            final BeaconApiClient beacon,
            final EvmJsonRpcClient ethRpc,
            final String ethServiceAddress,
            final String ethCaip2) {
        final Duration timeout = Duration.ofMinutes(10);
        final long deadline = System.nanoTime() + timeout.toNanos();
        while (devnet.currentFinalizedPeriod() < 1L && System.nanoTime() < deadline) {
            sleep(Duration.ofSeconds(6));
        }
        RuntimeException last = null;
        while (System.nanoTime() < deadline) {
            try {
                return EthConfigProofBuilder.buildConfigProof(beacon, ethRpc, ethServiceAddress, ethCaip2);
            } catch (final BeaconApiException | IllegalStateException e) {
                // Next committee not published yet, or a transient beacon error — retry.
                last = e;
                sleep(Duration.ofSeconds(12));
            }
        }
        throw new IllegalStateException(
                "could not build the Ethereum config proof past the fork boundary within " + timeout, last);
    }

    private static int findFreePort() throws IOException {
        try (var socket = new ServerSocket(0)) {
            return socket.getLocalPort();
        }
    }

    private static String with0x(final String hex) {
        return hex.startsWith("0x") ? hex : "0x" + hex;
    }

    private static void sleep(final Duration d) {
        try {
            Thread.sleep(d.toMillis());
        } catch (final InterruptedException e) {
            Thread.currentThread().interrupt();
            throw new IllegalStateException("interrupted", e);
        }
    }
}
