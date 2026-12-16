// SPDX-License-Identifier: Apache-2.0
package org.hiero.clpr.relay.e2e.chain;

import static java.nio.file.StandardCopyOption.REPLACE_EXISTING;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import java.io.IOException;
import java.io.InputStream;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Duration;
import java.time.Instant;
import java.util.zip.ZipEntry;
import java.util.zip.ZipInputStream;
import org.testcontainers.DockerClientFactory;
import org.testcontainers.containers.GenericContainer;
import org.testcontainers.containers.Network;
import org.testcontainers.containers.wait.strategy.Wait;
import org.testcontainers.images.RemoteDockerImage;
import org.testcontainers.utility.DockerImageName;
import org.testcontainers.utility.MountableFile;

/**
 * A local Ethereum <b>proof-of-stake</b> devnet run entirely under <b>Docker / Testcontainers</b> that boots
 * at Fulu and <b>transitions to Gloas</b> (EIP-7732, ePBS) a few slots in — a single geth + nimbus node pair.
 * It gives the Ethereum-PoS relay the two endpoints it needs: the EL JSON-RPC URL ({@link #elRpcUrl()}) for
 * {@code EvmJsonRpcClient}, and the CL REST URL ({@link #beaconApiUrl()}) for {@code BeaconApiClient} (the
 * {@code /eth/v1/beacon/light_client/*} endpoints).
 *
 * <p><b>Why a transition, not Gloas-at-genesis.</b> Under ePBS the execution payload is no longer embedded in
 * the beacon block — it is revealed separately and the node builds/reveals/imports its own payload locally.
 * nimbus never marks the <i>genesis</i> execution payload "available", so a chain that activates Gloas at
 * epoch&nbsp;0 cannot build its first block and stalls at slot&nbsp;0. Booting Fulu and transitioning to Gloas
 * at {@code GLOAS_FORK_EPOCH=1} (slot&nbsp;8 on the minimal preset) is how ePBS devnets actually come up; a
 * single peerless node produces and finalizes Gloas blocks fine past the transition (the "no peers on libp2p
 * topic" log lines are non-fatal gossip broadcasts, not block production). The paired EL {@code amsterdamTime}
 * is rewritten at boot to line up with that beacon transition.
 *
 * <p><b>Docker is the only host requirement.</b> The genesis is static and checked in under
 * {@code src/testFixtures/resources/eth-pos-devnet/} (see its {@code README.md} / {@code generate-genesis.sh});
 * this fixture stages it into {@code workDir}, rewrites the beacon {@code genesis_time} / {@code MIN_GENESIS_TIME}
 * and the EL {@code amsterdamTime} to boot-time, and launches the two containers on a private Docker network.
 * No Kurtosis CLI and no genesis-generator run on the test path.
 *
 * <p><b>Fast trust-anchor rotations.</b> The devnet runs the consensus "minimal" preset
 * ({@code SLOTS_PER_EPOCH=8}, {@code EPOCHS_PER_SYNC_COMMITTEE_PERIOD=8} → a sync-committee period is 64
 * slots) at a short slot time, so a sync-committee period — i.e. a CLPR trust-anchor rotation boundary —
 * elapses in a few minutes rather than the ~27 h of mainnet. {@link #awaitNextSyncCommitteePeriod} blocks
 * until the finalized period advances, which is how a test forces at least one rotation.
 *
 * <p>The in-process relay reaches both containers over their host-mapped ports; the containers reach each
 * other over the private Docker network by the aliases {@code geth} / {@code beacon}.
 *
 * <p>Not thread-safe; one instance owns one geth + one nimbus container. {@link #close()} tears them down
 * and is idempotent.
 */
public final class EthereumPosDevnet implements AutoCloseable {

    private static final ObjectMapper MAPPER = new ObjectMapper();

    /**
     * Execution-layer chain id of the devnet, baked into the committed EL genesis
     * ({@code eth-pos-devnet/el/genesis.json}). If it is ever regenerated with a different id, update this
     * constant to match.
     */
    public static final long EL_CHAIN_ID = 3151908L;

    /** CAIP-2 id of the devnet's execution chain, e.g. {@code eip155:3151908}. */
    public static final String EL_CAIP2 = "eip155:" + EL_CHAIN_ID;

    /**
     * Private key of the account the committed EL genesis pre-funds (address
     * {@code 0x8943545177806ED17B9F23F0a21ee5948eCaa776}, derivation {@code m/44'/60'/0'/0/0} of the
     * standard ethereum-package mnemonic). Usable to deploy contracts and to fund other accounts. These are
     * throwaway devnet keys — never reuse them anywhere real.
     */
    public static final String PREFUNDED_PRIVATE_KEY =
            "0xbcdf20249abf0ed6d944c0288fad489e33f66b3960d9e6229c1cd214ed3bbe31";

    /** Execution client. The EL has no SSZ preset, so a stock geth image is fine (pin for reproducibility). */
    private static final String GETH_IMAGE = "ethereum/client-go:v1.17.9";

    /**
     * Consensus client. MUST be a <b>minimal-preset</b> build: minimal preset constants are compiled into the
     * client, and ethereum-package's maintained minimal clients are nimbus/prysm/grandine (lighthouse's
     * minimal images are frozen and no longer load a current genesis). Keep in lockstep with the generator
     * version in {@code generate-genesis.sh}.
     */
    private static final String NIMBUS_IMAGE = "ethpandaops/nimbus-eth2:unstable-minimal";

    /** Classpath root of the committed genesis artifacts. */
    private static final String RESOURCE_ROOT = "/eth-pos-devnet";

    private static final int EL_RPC_PORT = 8545;
    private static final int EL_ENGINE_PORT = 8551;
    private static final int CL_REST_PORT = 5052;

    /** Fee recipient / prefunded address (matches {@link #PREFUNDED_PRIVATE_KEY}). */
    private static final String FEE_RECIPIENT = "0x8943545177806ED17B9F23F0a21ee5948eCaa776";

    /**
     * Seconds from staging to the rewritten genesis. Images are pre-pulled before this window opens, so it
     * only needs to cover container create + start (no image pull), which is comfortably under this budget on
     * warm Docker.
     */
    private static final long GENESIS_DELAY_SECONDS = 20L;

    /** Image pulls on a cold runner can be slow; give container startup generous headroom. */
    private static final Duration STARTUP_TIMEOUT = Duration.ofMinutes(5);

    private final String label;
    private final Path workDir;
    private final HttpClient http =
            HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(10)).build();

    private Network network;
    private GenericContainer<?> geth;
    private GenericContainer<?> nimbus;
    private String elRpcUrl;
    private String beaconApiUrl;
    private volatile long slotsPerSyncCommitteePeriod = -1L;
    private boolean started;

    private EthereumPosDevnet(final String label, final Path workDir) {
        this.label = label;
        this.workDir = workDir;
    }

    /** @return {@code true} if Docker is available — the only host dependency this devnet has. */
    public static boolean isAvailable() {
        try {
            return DockerClientFactory.instance().isDockerAvailable();
        } catch (final Throwable t) {
            return false;
        }
    }

    /**
     * Launches the devnet (geth + nimbus) and resolves its EL/CL endpoints. Blocking; returns once both
     * containers are up and the beacon REST API is serving. The caller should then
     * {@link #awaitLightClientReady} before using the light-client endpoints.
     *
     * @param label   a short name used for logging/diagnostics; need not be unique
     * @param workDir a writable directory the static genesis is staged and patched into
     * @return a started devnet; {@link #close()} it when done
     */
    public static EthereumPosDevnet start(final String label, final Path workDir) throws Exception {
        final EthereumPosDevnet devnet = new EthereumPosDevnet(label, workDir);
        devnet.launch();
        return devnet;
    }

    private void launch() throws IOException {
        Files.createDirectories(workDir);
        network = Network.newNetwork();
        stageStaticFiles();

        // Pre-pull both images so the genesis-time window below only has to cover container start, not a cold
        // image pull — the beacon genesis_time is set GENESIS_DELAY_SECONDS into the future and the chain must
        // not be booted with a genesis already in the past. (The EL amsterdamTime must be patched before
        // `geth init`, which is why genesis time is fixed up front rather than after starting geth.)
        new RemoteDockerImage(DockerImageName.parse(GETH_IMAGE)).get();
        new RemoteDockerImage(DockerImageName.parse(NIMBUS_IMAGE)).get();

        // Rewrite the three boot-time-dependent values so the Fulu->Gloas transition lands in test time:
        // the beacon genesis_time + MIN_GENESIS_TIME, and the EL amsterdamTime (paired with CL Gloas), which
        // is shifted by the same offset it had relative to the original genesis timestamp.
        final long genesisTime = Instant.now().getEpochSecond() + GENESIS_DELAY_SECONDS;
        final long baseline = readMinGenesisTime(workDir.resolve("cl/config.yaml"));
        patchGenesisTime(workDir.resolve("cl/genesis.ssz"), genesisTime);
        patchMinGenesisTime(workDir.resolve("cl/config.yaml"), genesisTime);
        patchAmsterdamTime(workDir.resolve("el/genesis.json"), genesisTime, baseline);

        geth = new GenericContainer<>(DockerImageName.parse(GETH_IMAGE))
                .withNetwork(network)
                .withNetworkAliases("geth")
                .withExposedPorts(EL_RPC_PORT) // 8551 (engine) stays reachable on the network, unmapped to host
                .withCopyFileToContainer(
                        MountableFile.forHostPath(workDir.resolve("el/genesis.json")), "/el/genesis.json")
                .withCopyFileToContainer(MountableFile.forHostPath(workDir.resolve("jwt/jwtsecret")), "/jwt/jwtsecret")
                // The script is the third entrypoint element (NOT withCommand, which splits on spaces and would
                // mangle `sh -c <script>` into `sh -c geth` — booting geth on mainnet with no args).
                .withCreateContainerCmdModifier(
                        cmd -> cmd.withEntrypoint("sh", "-c", gethCommand()).withUser("root"))
                .waitingFor(Wait.forListeningPort().withStartupTimeout(STARTUP_TIMEOUT));
        geth.start();

        nimbus = new GenericContainer<>(DockerImageName.parse(NIMBUS_IMAGE))
                .withNetwork(network)
                .withNetworkAliases("beacon")
                .withExposedPorts(CL_REST_PORT)
                .withCopyFileToContainer(MountableFile.forHostPath(workDir.resolve("cl")), "/cl")
                .withCopyFileToContainer(MountableFile.forHostPath(workDir.resolve("jwt/jwtsecret")), "/jwt/jwtsecret")
                .withCopyFileToContainer(MountableFile.forHostPath(workDir.resolve("validators")), "/validators")
                // Script as the third entrypoint element — see the geth note above on why not withCommand.
                .withCreateContainerCmdModifier(
                        cmd -> cmd.withEntrypoint("sh", "-c", nimbusCommand()).withUser("root"))
                .waitingFor(Wait.forHttp("/eth/v1/node/version")
                        .forPort(CL_REST_PORT)
                        .forStatusCode(200)
                        .withStartupTimeout(STARTUP_TIMEOUT));
        nimbus.start();

        this.elRpcUrl = "http://" + geth.getHost() + ":" + geth.getMappedPort(EL_RPC_PORT);
        this.beaconApiUrl = "http://" + nimbus.getHost() + ":" + nimbus.getMappedPort(CL_REST_PORT);
        this.started = true;
    }

    private static String gethCommand() {
        // init the datadir from the committed genesis, then run a single, peerless dev node. The engine API
        // (8551, JWT-authed) is reached by nimbus over the Docker network; 8545 is the relay's JSON-RPC.
        return "geth init --datadir /eldata /el/genesis.json && exec geth"
                + " --datadir /eldata --networkid " + EL_CHAIN_ID
                + " --http --http.addr 0.0.0.0 --http.port " + EL_RPC_PORT
                + " --http.api eth,net,web3,engine --http.vhosts '*'"
                + " --authrpc.addr 0.0.0.0 --authrpc.port " + EL_ENGINE_PORT
                + " --authrpc.vhosts '*' --authrpc.jwtsecret /jwt/jwtsecret"
                // Contract-creation txs here carry a large gas limit; at the devnet's gas price their fee
                // exceeds geth's default 1-ETH --rpc.txfeecap. This is a throwaway test chain, so lift the cap.
                + " --rpc.txfeecap 0"
                + " --nodiscover --maxpeers 0 --syncmode full --verbosity 2";
    }

    private static String nimbusCommand() {
        // nimbus rejects group/other-readable keystores and secrets. withCopyFileToContainer does not reliably
        // preserve the restrictive host mode, so lock the tree down in-container (we run as root) before exec.
        // A solo node needs no peers: it builds, reveals and imports its own ePBS payloads locally; the
        // resulting "no peers on libp2p topic" lines are non-fatal gossip broadcasts, not block production.
        final String args = String.join(
                " ",
                "--network=/cl",
                "--data-dir=/data",
                "--el=http://geth:" + EL_ENGINE_PORT,
                "--jwt-secret=/jwt/jwtsecret",
                "--rest=true",
                "--rest-address=0.0.0.0",
                "--rest-port=" + CL_REST_PORT,
                "--light-client-data-serve=true",
                // Default import mode `only-new` backfills nothing: it accretes the best LightClientUpdate per
                // sync-committee period incrementally, so the served range trails the finalized head and a
                // multi-period catch-up pull (getUpdates over [remotePeriod+1 .. finalized-1]) comes back short.
                // `on-demand` computes the historic best-updates when the relay requests them (unlike `full`,
                // which does it at startup and risks this solo node — also the only validator — missing slots and
                // stalling finalization). This is what lets the multi-rotation catch-up test get a full range.
                "--light-client-data-import-mode=on-demand",
                "--validators-dir=/validators/keys",
                "--secrets-dir=/validators/secrets",
                "--suggested-fee-recipient=" + FEE_RECIPIENT,
                // Solo node: no peers to gossip to, and we must not stall two epochs on doppelganger checks.
                "--doppelganger-detection=false",
                "--subscribe-all-subnets=true",
                "--nat=none");
        return "chmod -R go-rwx /validators && exec nimbus_beacon_node " + args;
    }

    /** Stages the committed genesis into {@code workDir}; the three boot-time fields are patched later, at boot. */
    private void stageStaticFiles() throws IOException {
        copyResource("el/genesis.json", workDir.resolve("el/genesis.json"));
        copyResource("jwt/jwtsecret", workDir.resolve("jwt/jwtsecret"));
        copyResource("cl/config.yaml", workDir.resolve("cl/config.yaml"));
        copyResource("cl/genesis.ssz", workDir.resolve("cl/genesis.ssz"));
        // Devnet deposit contract is preloaded in EL genesis (block 0); nimbus reads these from the network dir.
        Files.writeString(workDir.resolve("cl/deposit_contract_block.txt"), "0");
        Files.writeString(workDir.resolve("cl/deploy_block.txt"), "0");
        extractZip("validators.zip", workDir.resolve("validators"));
    }

    /** The host-mapped execution-layer JSON-RPC URL (geth), e.g. {@code http://localhost:52891}. */
    public String elRpcUrl() {
        requireStarted();
        return elRpcUrl;
    }

    /** The host-mapped consensus-layer (beacon) REST URL (nimbus). */
    public String beaconApiUrl() {
        requireStarted();
        return beaconApiUrl;
    }

    public String enclaveName() {
        return label;
    }

    /**
     * {@code SLOTS_PER_EPOCH × EPOCHS_PER_SYNC_COMMITTEE_PERIOD} read once from {@code /eth/v1/config/spec}
     * and cached — the number of slots per sync-committee period (one trust-anchor rotation window).
     */
    public long slotsPerSyncCommitteePeriod() {
        long cached = slotsPerSyncCommitteePeriod;
        if (cached < 0) {
            final JsonNode spec = getJson("/eth/v1/config/spec").get("data");
            final long slotsPerEpoch =
                    Long.parseUnsignedLong(spec.get("SLOTS_PER_EPOCH").asText());
            final long epochsPerPeriod = Long.parseUnsignedLong(
                    spec.get("EPOCHS_PER_SYNC_COMMITTEE_PERIOD").asText());
            cached = slotsPerEpoch * epochsPerPeriod;
            slotsPerSyncCommitteePeriod = cached;
        }
        return cached;
    }

    /**
     * The sync-committee period of the latest finalized header (the current trust-anchor period), or
     * {@code -1} if the beacon node has no finalized light-client update yet.
     */
    public long currentFinalizedPeriod() {
        final JsonNode body = tryGetJson("/eth/v1/beacon/light_client/finality_update");
        if (body == null) {
            return -1L;
        }
        final JsonNode finalizedSlot =
                body.path("data").path("finalized_header").path("beacon").path("slot");
        if (finalizedSlot.isMissingNode() || finalizedSlot.asText().isEmpty()) {
            return -1L;
        }
        return Long.parseUnsignedLong(finalizedSlot.asText()) / slotsPerSyncCommitteePeriod();
    }

    /**
     * Blocks until the beacon node serves a finalized light-client update whose finalized header carries a
     * real (non-zero) execution block hash. That guarantees the chain has finalized a block <b>past</b> the
     * Fulu→Gloas transition (a Gloas light-client header commits to {@code execution_block_hash}, and it is
     * zero only right at the boundary) — i.e. the relay can resolve the finalized execution block.
     */
    public void awaitLightClientReady(final Duration timeout) {
        final long deadline = System.nanoTime() + timeout.toNanos();
        while (System.nanoTime() < deadline) {
            if (hasGloasFinalizedExecution()) {
                return;
            }
            sleep(Duration.ofSeconds(5));
        }
        throw new IllegalStateException(
                "timed out after " + timeout + " waiting for a Gloas finalized light-client update with a "
                        + "non-zero execution block hash on " + beaconApiUrl);
    }

    private boolean hasGloasFinalizedExecution() {
        final JsonNode body = tryGetJson("/eth/v1/beacon/light_client/finality_update");
        if (body == null) {
            return false;
        }
        final JsonNode hash = body.path("data").path("finalized_header").path("execution_block_hash");
        if (hash.isMissingNode() || hash.asText().isEmpty()) {
            return false;
        }
        return !hash.asText().matches("0x0+");
    }

    /**
     * Forces at least one trust-anchor rotation: blocks until the finalized sync-committee period advances
     * beyond the current one, then returns the new period. On the minimal preset this is a few minutes.
     *
     * @return the new (advanced) finalized period
     */
    public long awaitNextSyncCommitteePeriod(final Duration timeout) {
        final long start = currentFinalizedPeriod();
        return awaitPeriodAtLeast(Math.max(0L, start) + 1L, timeout);
    }

    private long awaitPeriodAtLeast(final long target, final Duration timeout) {
        final long deadline = System.nanoTime() + timeout.toNanos();
        long observed = currentFinalizedPeriod();
        while (observed < target) {
            if (System.nanoTime() > deadline) {
                throw new IllegalStateException("timed out after " + timeout + " waiting for finalized sync-committee "
                        + "period >= " + target + " (last observed " + observed + ") on " + beaconApiUrl);
            }
            sleep(Duration.ofSeconds(5));
            observed = currentFinalizedPeriod();
        }
        return observed;
    }

    @Override
    public void close() {
        if (!started && network == null) {
            return;
        }
        // Capture the consensus/execution container logs BEFORE stopping them, so a finalization stall or any
        // other devnet-side failure leaves the nimbus (missed slots / finalization) and geth (engine-API /
        // payload timing) logs on disk for diagnosis. Best-effort; never let it block teardown.
        dumpContainerLogs();
        started = false;
        stopQuietly(nimbus);
        stopQuietly(geth);
        if (network != null) {
            try {
                network.close();
            } catch (final Exception ignored) {
                // best-effort teardown
            }
            network = null;
        }
    }

    // -------------------------------------------------------------------------
    // staging helpers
    // -------------------------------------------------------------------------

    private static void copyResource(final String resource, final Path dest) throws IOException {
        Files.createDirectories(dest.getParent());
        try (InputStream in = openResource(resource)) {
            Files.copy(in, dest, REPLACE_EXISTING);
        }
    }

    private static void extractZip(final String resource, final Path destDir) throws IOException {
        Files.createDirectories(destDir);
        try (InputStream in = openResource(resource);
                ZipInputStream zis = new ZipInputStream(in)) {
            ZipEntry entry;
            while ((entry = zis.getNextEntry()) != null) {
                final Path out = destDir.resolve(entry.getName()).normalize();
                if (!out.startsWith(destDir)) {
                    throw new IOException("illegal zip entry escapes target dir: " + entry.getName());
                }
                if (entry.isDirectory()) {
                    Files.createDirectories(out);
                } else {
                    Files.createDirectories(out.getParent());
                    Files.copy(zis, out, REPLACE_EXISTING);
                }
                zis.closeEntry();
            }
        }
    }

    private static InputStream openResource(final String resource) throws IOException {
        final InputStream in = EthereumPosDevnet.class.getResourceAsStream(RESOURCE_ROOT + "/" + resource);
        if (in == null) {
            throw new IOException("missing devnet resource on classpath: " + RESOURCE_ROOT + "/" + resource);
        }
        return in;
    }

    /** Rewrites {@code BeaconState.genesis_time} — the first little-endian {@code uint64} of the SSZ state. */
    private static void patchGenesisTime(final Path genesisSsz, final long genesisTime) throws IOException {
        final byte[] state = Files.readAllBytes(genesisSsz);
        for (int i = 0; i < Long.BYTES; i++) {
            state[i] = (byte) (genesisTime >>> (8 * i));
        }
        Files.write(genesisSsz, state);
    }

    /** Reads {@code MIN_GENESIS_TIME} from the consensus {@code config.yaml} (the original genesis baseline). */
    private static long readMinGenesisTime(final Path configYaml) throws IOException {
        for (final String line : Files.readAllLines(configYaml)) {
            if (line.startsWith("MIN_GENESIS_TIME:")) {
                return Long.parseLong(
                        line.substring("MIN_GENESIS_TIME:".length()).trim());
            }
        }
        throw new IOException("MIN_GENESIS_TIME not found in " + configYaml);
    }

    /** Rewrites {@code MIN_GENESIS_TIME} in the consensus {@code config.yaml} to match the SSZ state. */
    private static void patchMinGenesisTime(final Path configYaml, final long genesisTime) throws IOException {
        final var lines = Files.readAllLines(configYaml);
        lines.replaceAll(line -> line.startsWith("MIN_GENESIS_TIME:") ? "MIN_GENESIS_TIME: " + genesisTime : line);
        Files.write(configYaml, lines);
    }

    /**
     * Rewrites the EL {@code config.amsterdamTime} so the Amsterdam (ePBS) EL fork activates at the same wall
     * clock as the CL Gloas transition: {@code genesisTime + (committedAmsterdamTime - baseline)}, where
     * {@code baseline} is the original beacon genesis timestamp both layers were generated against. EL blocks
     * from genesis up to that point stay Osaka (Fulu); later blocks are Amsterdam, matching CL Fulu→Gloas.
     */
    private static void patchAmsterdamTime(final Path elGenesisJson, final long genesisTime, final long baseline)
            throws IOException {
        final JsonNode root = MAPPER.readTree(elGenesisJson.toFile());
        final ObjectNode config = (ObjectNode) root.get("config");
        final long offset = config.get("amsterdamTime").asLong() - baseline;
        config.put("amsterdamTime", genesisTime + offset);
        MAPPER.writerWithDefaultPrettyPrinter().writeValue(elGenesisJson.toFile(), root);
    }

    // -------------------------------------------------------------------------
    // http + lifecycle helpers
    // -------------------------------------------------------------------------

    private void requireStarted() {
        if (!started) {
            throw new IllegalStateException("EthereumPosDevnet '" + label + "' is not started");
        }
    }

    /**
     * Writes the geth and nimbus container logs to {@code <workDir>/diagnostics/{geth,nimbus}.log} and echoes the
     * absolute paths to stderr. Testcontainers buffers each container's full stdout/stderr, so this captures the
     * whole run (not just a tail). Purely diagnostic and fully best-effort — any failure here is swallowed.
     */
    private void dumpContainerLogs() {
        try {
            final Path diagnostics = workDir.resolve("diagnostics");
            Files.createDirectories(diagnostics);
            writeContainerLog(geth, diagnostics.resolve("geth.log"));
            writeContainerLog(nimbus, diagnostics.resolve("nimbus.log"));
            System.err.println("[EthereumPosDevnet] container logs written to " + diagnostics.toAbsolutePath());
        } catch (final Exception e) {
            System.err.println("[EthereumPosDevnet] failed to capture container logs: " + e);
        }
    }

    private static void writeContainerLog(final GenericContainer<?> container, final Path dest) {
        if (container == null) {
            return;
        }
        try {
            Files.writeString(dest, container.getLogs());
        } catch (final Exception e) {
            System.err.println("[EthereumPosDevnet] failed to write " + dest + ": " + e);
        }
    }

    private static void stopQuietly(final GenericContainer<?> container) {
        if (container != null) {
            try {
                container.stop();
            } catch (final Exception ignored) {
                // best-effort teardown
            }
        }
    }

    private JsonNode getJson(final String path) {
        final JsonNode body = tryGetJson(path);
        if (body == null) {
            throw new IllegalStateException("beacon GET " + path + " did not return a 2xx JSON body");
        }
        return body;
    }

    private JsonNode tryGetJson(final String path) {
        try {
            final HttpResponse<String> response = http.send(
                    HttpRequest.newBuilder()
                            .uri(URI.create(beaconApiUrl + path))
                            .header("Accept", "application/json")
                            .timeout(Duration.ofSeconds(10))
                            .GET()
                            .build(),
                    HttpResponse.BodyHandlers.ofString());
            if (response.statusCode() < 200 || response.statusCode() >= 300) {
                return null;
            }
            return MAPPER.readTree(response.body());
        } catch (final IOException e) {
            return null;
        } catch (final InterruptedException e) {
            Thread.currentThread().interrupt();
            throw new IllegalStateException("interrupted calling beacon " + path, e);
        }
    }

    private static void sleep(final Duration d) {
        try {
            Thread.sleep(d.toMillis());
        } catch (final InterruptedException e) {
            Thread.currentThread().interrupt();
            throw new IllegalStateException("interrupted while waiting on the Ethereum devnet", e);
        }
    }
}
