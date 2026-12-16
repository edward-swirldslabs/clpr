/**
 * A network's CLPR core: deployed in stage 3 (`deploy-core <network>`), initialized in stage 4
 * (`init-core <network>`).
 *
 *   - EVM family: the clpr-smart-contracts deploy CLI's `all` mode deploys ClprService and its logic
 *     modules. Init applies the network's configuration, enables the service, and funds and
 *     registers each relay that serves the network on a selected pair, so the relay's submitBundle
 *     passes the endpoint check.
 *   - Hiero: the service is native, so there is nothing to deploy. Init pushes the local ledger
 *     configuration, which the relay's submitBundle throttle checks and the CLPR send precompile read.
 */

import { ethers } from "ethers";
import { getClprServiceAbi } from "#shared/abis.js";
import { recordGenerated } from "#shared/env.js";
import { waitTxWithNonceRetry } from "#shared/evm-signer.js";
import { resolveServiceClusterIP } from "#shared/k8s.js";
import { siblingDir } from "#shared/paths.js";
import { BESU2_CODE_CHECK_ATTEMPTS, BESU2_CODE_CHECK_INTERVAL_MS } from "#shared/timeouts.js";
import { ADMIN_PAYER, yahcli } from "#shared/yahcli.js";
import { HIERO_CAIP_CHAIN_ID, HIERO_HAPI_SERVICE, HIERO_LEDGER_CONFIG_FILE } from "#clpr/besu-hiero-config.js";
import { assertClprCoreLive, deployClprContracts } from "#clpr/deploy-clpr-core.js";
import { manifestUpdateEntry, seedEndpoint } from "#clpr/qbft-config-proof.js";
import {
  coreKeys,
  deployerKey,
  evmInitConfig,
  familyOf,
  openEvm,
  requireRecorded,
  type EvmEndpoint,
  type EvmInitConfig,
} from "./networks.js";
import { relaysOf, selectedPairs, type RelaySide } from "./pairs.js";

/** Where a CLPR relay's sync server listens, as its peers dial it: the ClusterIP of its gRPC Service. */
export interface RelayEndpoint {
  ip: string;
  port: number;
  /**
   * The endpoint's account id, as seedEndpoint takes it: absent for its default, `0x` for none. A peer that
   * parses the manifest with ClprEndpoint field 3 reserved refuses any entry carrying one.
   */
  accountId?: string;
}

/** The ClusterIP and port of `relay`'s gRPC Service. A Solidity endpoint is a numeric IP, never a DNS name. */
export function relayEndpointOf(relay: RelaySide): RelayEndpoint {
  const ip = resolveServiceClusterIP(relay.grpcHost, process.env.NAMESPACE ?? "default");
  return { ip, port: relay.grpcPort };
}

/** The keys `deploy-core <id>` records. */
export function deployCoreKeys(id: string): string[] {
  const family = familyOf(id);
  return family === "evm" ? Object.values(coreKeys(id)) : [];
}

/** The keys `init-core <id>` records when `networks` are selected. */
export function initCoreKeys(id: string, networks: readonly string[]): string[] {
  if (familyOf(id) === "hiero") return ["HIERO_CAIP_CHAIN_ID", "HIERO_HAPI_IP"];
  return relaysServing(id, networks).map((relay) => relay.signingKeyKey);
}

/** The relays that serve `id` on the selected pairs, one per signing key. */
export function relaysServing(id: string, networks: readonly string[]): RelaySide[] {
  const relays = selectedPairs(networks).flatMap((pair) => relaysOf(pair, id));
  return relays.filter((relay, i) => relays.findIndex((r) => r.signingKeyKey === relay.signingKeyKey) === i);
}

/** Fail fast, with diagnostics, when `id`'s recorded core has no code on chain. */
export async function assertCoreLive(evm: EvmEndpoint, clprService: string): Promise<void> {
  await assertClprCoreLive({
    provider: evm.provider,
    address: clprService,
    rpcUrl: evm.rpcUrl,
    deployerAddress: evm.wallet.address,
    label: evm.id,
    attempts: BESU2_CODE_CHECK_ATTEMPTS,
    intervalMs: BESU2_CODE_CHECK_INTERVAL_MS,
  });
}

/**
 * Every run deploys a fresh core, even over a live one: a core an earlier run left keeps that run's
 * channels and endpoint manifest, which the tests don't expect.
 */
export async function deployCore(id: string): Promise<void> {
  if (familyOf(id) === "hiero") {
    console.log(`${id}: its CLPR service is native; nothing to deploy.`);
    return;
  }
  const evm = await openEvm(id);
  const keys = coreKeys(id);
  console.log(`=== Step: Deploy ${id} CLPR core ===`);
  console.log(`Deployer:        ${evm.wallet.address}`);
  console.log(`${id} RPC:       ${evm.rpcUrl}  (${evm.caip})`);
  const addresses = deployClprContracts(
    {
      repoRoot: siblingDir("clpr-smart-contracts", "CLPR_SMART_CONTRACTS_DIR"),
      rpcUrl: evm.rpcUrl,
      privateKey: deployerKey(id),
      owner: evm.wallet.address,
      caip: evm.caip,
      label: id,
    },
    "all",
  );
  const clprService = addresses.CLPR_SERVICE;
  if (!clprService || !/^0x[0-9a-fA-F]{40}$/.test(clprService)) {
    throw new Error(`CLPR_SERVICE missing from ${id}'s core deployment output`);
  }
  await assertCoreLive(evm, clprService);
  console.log(`${id} ClprService: ${clprService}`);

  const values: Record<string, string> = { [keys.clprService]: clprService, [keys.caipChainId]: evm.caip };
  if (keys.rpcUrl) values[keys.rpcUrl] = evm.rpcUrl;
  if (keys.adminLogic) {
    if (!addresses.ADMIN_LOGIC) throw new Error(`ADMIN_LOGIC missing from ${id}'s core deployment output`);
    values[keys.adminLogic] = addresses.ADMIN_LOGIC;
  }
  recordGenerated(values);
}

/**
 * Apply `config` with initialize(), then setClprEnabled(true). A service another init flow already
 * initialized keeps its configuration: ClprAlreadyInitialized is skipped, and enabling is a plain
 * bool write, safe to repeat.
 */
export async function initializeAndEnable(
  signer: ethers.NonceManager,
  clpr: ethers.Contract,
  label: string,
  serviceAddress: string,
  config: EvmInitConfig,
): Promise<void> {
  try {
    // serviceAddress must be the contract's own address: it is embedded in the endpoint-manifest
    // commitment, and the peer's verifyBundle checks it against the connection's remote service.
    await waitTxWithNonceRetry(signer, `initialize ${label}`, async () =>
      clpr.initialize(serviceAddress, config.throttles, "0x", "0x", config.economics),
    );
  } catch (err) {
    // ethers names the revert, or, without the ABI to name it, shows the raw selector
    // (cast sig "ClprAlreadyInitialized()").
    const s = String(err);
    if (!/ClprAlreadyInitialized/.test(s) && !s.includes("0x473e625b")) throw err;
    console.log(`${label}: already initialized — skipping initialize`);
    // The reverted initialize advanced the NonceManager's cached nonce during populate. Left as is,
    // setClprEnabled would go out with a gap nonce the node queues and never mines.
    signer.reset();
  }
  await waitTxWithNonceRetry(signer, `setClprEnabled ${label}`, async () => clpr.setClprEnabled(true));
}

/**
 * Fund a relay's signing key for gas and register it as an endpoint at the address its peers dial,
 * so its submitBundle passes the endpoint check. The relay key itself calls registerEndpoint
 * (msg.sender). A key already registered is skipped. Returns the relay's address, which the owner
 * then admits (admitRelays).
 */
export async function fundAndRegisterRelay(
  relayPk: string,
  funder: ethers.NonceManager,
  clpr: ethers.Contract,
  provider: ethers.JsonRpcProvider,
  label: string,
  endpoint: RelayEndpoint,
): Promise<string> {
  const relayWallet = new ethers.Wallet(relayPk, provider);
  await waitTxWithNonceRetry(funder, `fund relay signer ${label}`, async () =>
    // Each submitBundle reserves maxFee * gasLimit up front and spends about 0.01 ETH; 100 ETH keeps the
    // relay from running dry mid-run, which strands its next transaction.
    funder.sendTransaction({ to: relayWallet.address, value: ethers.parseEther("100") }),
  );
  const relaySigner = new ethers.NonceManager(relayWallet);
  const relayClpr = clpr.connect(relaySigner) as ethers.Contract;
  try {
    // A PENDING self-registration (bond = msg.value >= minEndpointBond), until the owner admits it.
    await waitTxWithNonceRetry(relaySigner, `registerEndpoint ${label}`, async () =>
      relayClpr.registerEndpoint(seedEndpoint(endpoint.ip, endpoint.port, endpoint.accountId), { value: 0n }),
    );
    console.log(`Relay endpoint ${relayWallet.address} registered on ${label}.`);
  } catch (err) {
    // Named, or the raw selector of ClprEndpointAlreadyRegistered().
    const s = String(err);
    if (!/ClprEndpointAlreadyRegistered/.test(s) && !s.includes("0x726296e9")) throw err;
    console.log(`Relay endpoint ${relayWallet.address} already registered on ${label} — skipping.`);
  }
  return relayWallet.address;
}

/**
 * The owner admits the relays that registered, in one batch, so each entry goes PENDING to LIVE and
 * the manifest lists every relay that serves the network. It runs before any channel opens: a
 * channel's manifest proof commits to the manifest as it stands.
 */
export async function admitRelays(
  signer: ethers.NonceManager,
  clpr: ethers.Contract,
  label: string,
  relays: readonly { address: string; endpoint: RelayEndpoint }[],
): Promise<void> {
  if (relays.length === 0) return;
  const adds = relays.map((r) => manifestUpdateEntry(r.address, r.endpoint.ip, r.endpoint.port, r.endpoint.accountId));
  try {
    await waitTxWithNonceRetry(signer, `updateEndpointManifest ${label}`, async () => clpr.updateEndpointManifest(adds, []));
    console.log(`Admitted ${relays.length} relay endpoint(s) on ${label}.`);
  } catch (err) {
    if (!/Already/.test(String(err))) throw err;
    console.log(`Relay endpoints already admitted on ${label} — skipping.`);
  }
}

export async function initCore(id: string, networks: readonly string[]): Promise<void> {
  if (familyOf(id) === "hiero") {
    await initHiero(id);
    return;
  }
  const evm = await openEvm(id);
  const clprService = requireRecorded(coreKeys(id).clprService, `deploy-core ${id}`);
  await assertCoreLive(evm, clprService);
  const clpr = new ethers.Contract(clprService, getClprServiceAbi(), evm.txSigner);

  console.log(`=== Step: Initialize ${id} CLPR service ===`);
  console.log(`Deployer:      ${evm.wallet.address}`);
  console.log(`ClprService:   ${clprService}`);
  await initializeAndEnable(evm.txSigner, clpr, id, clprService, evmInitConfig(id));

  // A relay's key is provisioned by the components stage, so the running relay pod and the endpoint
  // registered here match. Run standalone, a fresh key stands in.
  const recorded: Record<string, string> = {};
  const registered: { address: string; endpoint: RelayEndpoint }[] = [];
  for (const relay of relaysServing(id, networks)) {
    console.log(`\n=== Step: Fund + register relay ${relay.release} on ${id} ===`);
    const relayPk = process.env[relay.signingKeyKey] ?? ethers.Wallet.createRandom().privateKey;
    const endpoint = relayEndpointOf(relay);
    const address = await fundAndRegisterRelay(relayPk, evm.txSigner, clpr, evm.provider, `${id} (${relay.release})`, endpoint);
    registered.push({ address, endpoint });
    recorded[relay.signingKeyKey] = relayPk;
  }
  await admitRelays(evm.txSigner, clpr, id, registered);
  if (Object.keys(recorded).length > 0) recordGenerated(recorded);
}

async function initHiero(id: string): Promise<void> {
  // The relay pod can't reach the host's 127.0.0.1, and the EVM side validates the seed endpoint as
  // an IP address, so peers get the HAPI proxy Service's ClusterIP. kubectl gets an explicit
  // namespace: Solo may have changed the current context's default.
  const namespace = process.env.HIERO_NAMESPACE ?? process.env.NAMESPACE ?? "default";
  const hapiIp = resolveServiceClusterIP(HIERO_HAPI_SERVICE, namespace, {
    overrideIp: process.env.HIERO_HAPI_IP,
    overrideHint: "HIERO_HAPI_IP",
  });
  console.log(`${id} ${HIERO_HAPI_SERVICE} ClusterIP: ${hapiIp}`);
  recordGenerated({ HIERO_CAIP_CHAIN_ID, HIERO_HAPI_IP: hapiIp });

  // update-ledger-configuration is admin-only: the handler needs a system payer (treasury 0.0.2), and keeps the genesis chain id whatever
  // the file says.
  console.log(`\n=== Step: Configure ${id} HAPI ledger ===`);
  yahcli("update-ledger-configuration", ["clpr", "update-ledger-configuration", "--config-file", HIERO_LEDGER_CONFIG_FILE], {
    payer: ADMIN_PAYER,
  });
}
