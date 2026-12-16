/**
 * `connect <a> <b>`: create the pair's channels (pairs.ts) on both sides, and a connector on each, then
 * fund the connectors. A Solidity side creates with createChannel, a Hiero
 * side with create-channel, each with the proofs of the other that its verifier supplies (verifiers.ts).
 *
 * Every run mints fresh salts, so the channel ids never collide with a previous run's state. The
 * relays are wired onto the channels separately (shared/scripts/connections/wire-relays.lib.sh).
 */

import { ethers } from "ethers";
import { getClprServiceAbi } from "#shared/abis.js";
import { longZeroAddress } from "#shared/chains/hiero.js";
import {
  deriveConnectorId,
  uncompressedPubKey64,
} from "#shared/clpr-ids.js";
import { recordGenerated } from "#shared/env.js";
import { hieroBootstrapAnchorKey } from "#shared/hiero-v2-proof.js";
import { waitTx, waitTxWithNonceRetry, withNonceRetry } from "#shared/evm-signer.js";
import { clprSupportsEndpointManifest, createChannelDialect } from "#shared/yahcli.js";
import { HIERO_CAIP_CHAIN_ID } from "#clpr/besu-hiero-config.js";
import { createConnector } from "#clpr/evm/create-connector.js";
import { createChannel, createChannelArgs, evmChannelId, serviceChannelId, type EvmChannelSide } from "#clpr/evm/create-channel.js";
import { withRetry } from "#clpr/qbft-config-proof.js";
import { createHieroChannel, createHieroConnector, fundHieroConnector } from "./hiero-channel.js";
import { assertCoreLive } from "./core.js";
import { createChannelGasLimit } from "./gas-limits.js";
import { coreKeys, deployerKey, familyOf, openEvm, requireRecorded, type EvmEndpoint } from "./networks.js";
import { pairOf, type Channel, type Pair } from "./pairs.js";
import { hieroVerifier, solidityVerifier } from "./verifiers.js";

/** The keys `connect <a> <b>` records. */
export function connectKeys(a: string, b: string): string[] {
  const pair = pairOf(a, b);
  return [
    ...(pair.operatorKey ? [pair.operatorKey] : []),
    ...(pair.peerServiceKey ? [pair.peerServiceKey] : []),
    ...pair.channels.flatMap((c) => [c.idKey, c.connectorIdKey, ...(c.salt?.key ? [c.salt.key] : [])]),
  ];
}

/** The key of the connector `id`'s side of `channel` uses: the channel's own, else the side's. */
function connectorKeyOf(pair: Pair, channel: Channel, id: string): string {
  const key = channel.sides?.[id]?.connectorKey ?? pair.sides[id].connectorKey;
  if (!key) throw new Error(`${channel.name}: no connector on ${id} (clpr/lib/wiring/pairs.ts)`);
  return key;
}

/** What `deploy-peer-verifier <on> <peer>` recorded of `on`'s verifier, by the deploy's names. */
export function deployedVerifier(pair: Pair, on: string, peer: string): Record<string, string> {
  return Object.fromEntries(
    Object.entries(pair.sides[on].verifierKeys ?? {}).map(([name, key]) => [name, requireRecorded(key, `deploy-peer-verifier ${on} ${peer}`)]),
  );
}

function saltFor(channel: Channel): string {
  const salt = (channel.salt && process.env[channel.salt.overrideEnv]) || ethers.hexlify(ethers.randomBytes(32));
  if (!ethers.isHexString(salt, 32)) throw new Error(`${channel.salt?.overrideEnv} must be a 32-byte hex string`);
  return salt;
}

export async function connect(a: string, b: string): Promise<void> {
  const pair = pairOf(a, b);
  const families = [familyOf(a), familyOf(b)];
  if (families[0] === "evm" && families[1] === "evm") return connectEvmEvm(pair, a, b);
  if (families[0] === "evm" && families[1] === "hiero") return connectEvmHiero(pair, a, b);
  if (families[0] === "hiero" && families[1] === "evm") return connectEvmHiero(pair, b, a);
  throw new Error(`${a}↔${b}: nothing connects ${families.join("↔")} endpoints yet`);
}

async function connectEvmHiero(pair: Pair, evmId: string, hieroId: string): Promise<void> {
  const evmSide = pair.sides[evmId];
  const hieroSide = pair.sides[hieroId];
  if (!evmSide.relay) throw new Error(`${evmId}↔${hieroId}: no relay serves ${evmId} (clpr/lib/wiring/pairs.ts)`);
  const relay = evmSide.relay;

  if (pair.channels.some((c) => c.sides)) throw new Error(`${evmId}↔${hieroId}: an EVM↔Hiero channel has nothing of its own`);

  const evm = await openEvm(evmId);
  const clprServiceAddress = requireRecorded(coreKeys(evmId).clprService, `deploy-core ${evmId}`);
  const deployed = deployedVerifier(pair, evmId, hieroId);
  const evmConnector = requireRecorded(connectorKeyOf(pair, pair.channels[0], evmId), `deploy-peer-verifier ${evmId} ${hieroId}`);
  const hieroConnectorKey = connectorKeyOf(pair, pair.channels[0], hieroId);
  const hieroConnector = requireRecorded(hieroConnectorKey, `deploy-peer-verifier ${hieroId} ${evmId}`);
  if (!/^\d+\.\d+\.\d+$/.test(hieroConnector)) {
    throw new Error(`${hieroConnectorKey} must be a Hedera contract id, got ${hieroConnector}`);
  }
  // Fail fast on a stale address before the proof builder starts querying the chain.
  await assertCoreLive(evm, clprServiceAddress);

  const operatorPk = deployerKey(evmId);
  const operatorPubKey64 = uncompressedPubKey64(operatorPk);
  const clprService = new ethers.Contract(clprServiceAddress, getClprServiceAbi(), evm.txSigner);
  // The chain id ClprService was deployed with, which its own derivations use; it may differ from the RPC's.
  const localChainIdOnChain: string = (await clprService.getLedgerConfiguration.staticCall()).chainId;

  console.log(`Deployer address:    ${evm.wallet.address}`);
  console.log(`${evmId} chain ID (RPC): ${evm.caip}`);
  console.log(`${evmId} chain ID (cfg): ${localChainIdOnChain}`);
  console.log(`${hieroId} chain ID:     ${HIERO_CAIP_CHAIN_ID}`);
  console.log(`Operator pubKey:     ${operatorPubKey64}`);
  if (pair.operatorKey) recordGenerated({ [pair.operatorKey]: operatorPubKey64 });

  const evmVerifier = await solidityVerifier(evmId, hieroId).peerProofs(evm, hieroId, deployed);
  if (!evmVerifier.verifier) throw new Error(`${evmId} for ${hieroId}: the verifier names no contract for the channels`);
  const channelSide: EvmChannelSide = {
    label: evmId,
    clpr: clprService,
    verifier: evmVerifier.verifier,
    configProof: evmVerifier.configProof,
    manifestProof: evmVerifier.manifestProof,
  };
  const onHiero = hieroVerifier(hieroId, evmId);
  // The channel id commits to Hiero's verifier as well. Hiero names it as the system contract
  // create-channel takes (--verifier-contract), a ContractID, and derives the id over that contract's
  // long-zero address, as it does over its own service address (0.0.366 = 0x…016e).
  const hieroVerifierAddress = longZeroAddress(onHiero.systemContract);
  // Fail before the Besu side sends anything if this yahcli can't open a channel in one transaction.
  createChannelDialect();

  const wireChannel = async (channel: Channel, salt: string, logPrefix: string): Promise<void> => {
    const connectionId = await serviceChannelId(channelSide, hieroVerifierAddress, salt);
    const connectorId = deriveConnectorId({ pubKey64: operatorPubKey64, salt });
    console.log(`[${channel.name}] Connection ID: ${connectionId}`);
    console.log(`[${channel.name}] Connector ID:  ${connectorId}`);

    console.log(`\n=== Step: Wire ${evmId}↔${hieroId} ${channel.name} channel (${evmId} side) ===`);
    await waitTx(
      withNonceRetry(evm.txSigner, `createChannel ${evmId}`, async () => {
        const args = createChannelArgs(channelSide, { id: connectionId, salt, peerVerifier: hieroVerifierAddress });
        // The peer verifier checks two hinTS signatures here (config and manifest proof), and what that costs
        // depends on the proof and the chain, so the limit follows the node's estimate (see gas-limits.ts).
        const estimate = await clprService.createChannel.estimateGas(...args);
        return clprService.createChannel(...args, { gasLimit: createChannelGasLimit(estimate) });
      }),
    );
    if (evmVerifier.expectedHieroAnchor) {
      const expected = evmVerifier.expectedHieroAnchor.toLowerCase();
      const stored = await clprService.getChannel.staticCall(connectionId);
      // The anchor starts with keccak256(hintsVk); a caching HieroVerifier keeps its own words after it.
      const storedKeyHash = ethers.dataSlice(stored.trustAnchor, 0, 32).toLowerCase();
      if (storedKeyHash !== expected || stored.trustAnchorId.toLowerCase() !== `0x01${expected.slice(2)}`) {
        throw new Error(`${evmId} compact bootstrap anchor mismatch: raw=${stored.trustAnchor}, id=${stored.trustAnchorId}, expected=${expected}`);
      }
      recordGenerated({ [hieroBootstrapAnchorKey(connectionId)]: expected });
      console.log(`[${channel.name}] compact bootstrap: trustAnchor=${stored.trustAnchor}, trustAnchorId=${stored.trustAnchorId}`);
    }
    if (pair.peerServiceKey) {
      try {
        const peerService = String((await clprService.getChannel.staticCall(connectionId)).peerServiceAddress);
        console.log(`${evmId}↔${hieroId} peerServiceAddress: ${peerService} (${ethers.getBytes(peerService).length} bytes)`);
        recordGenerated({ [pair.peerServiceKey]: peerService });
      } catch (e) {
        console.log(`${evmId}↔${hieroId} peerServiceAddress: <getChannel read failed: ${(e as Error).message}>`);
      }
    }

    await waitTx(
      withNonceRetry(evm.txSigner, `createConnector ${evmId}`, async () =>
        createConnector({
          clpr: clprService,
          operator: evm.wallet,
          pubKey64: operatorPubKey64,
          salt,
          channelId: connectionId,
          connectorId,
          connectorContract: evmConnector,
          admin: evm.wallet.address,
          stake: pair.connectorStake,
        }),
      ),
    );
    if (!(await clprService.hasConnector.staticCall(connectionId, connectorId))) {
      throw new Error(`${evmId}: connector ${connectorId} missing after createConnector`);
    }
    console.log(`${evmId}: channel and connector are active.`);

    console.log(`\n=== Step: Wire ${evmId}↔${hieroId} ${channel.name} channel (${hieroId} side) ===`);
    // create-channel takes the peer's endpoint-manifest proof, which lists the relays that serve it.
    const { configProof, manifestProof } = await onHiero.peerProofs(evm, {
      clprService: clprServiceAddress,
      chainId: localChainIdOnChain || evm.caip,
      relay,
      withManifest: clprSupportsEndpointManifest(),
    });
    console.log(`${hieroId} config proof of ${evmId}: ${configProof.slice(0, 60)}… (${configProof.length} chars)`);
    await createHieroChannel({
      logPrefix,
      channelId: connectionId,
      salt,
      peerVerifier: channelSide.verifier,
      verifierContract: onHiero.systemContract,
      configProof,
      manifestProof,
    });
    // The same key and salt as the EVM side, so the Hiero connector has the same id.
    await createHieroConnector({ logPrefix, channelId: connectionId, operatorKey: operatorPk, salt, connectorContract: hieroConnector });

    recordGenerated({
      [channel.idKey]: connectionId,
      [channel.connectorIdKey]: connectorId,
      ...(channel.salt?.key ? { [channel.salt.key]: salt } : {}),
    });
  };

  const logPrefix = pair.logPrefix ?? "";
  for (const [i, channel] of pair.channels.entries()) {
    console.log(`\n=== ${evmId}↔${hieroId} channel ${channel.name} ===`);
    // The main channel's yahcli logs keep the pair's plain names.
    await wireChannel(channel, saltFor(channel), i === 0 ? logPrefix : `${logPrefix}${channel.name}-`);
  }

  console.log(`\n=== Step: Fund ${evmId}↔${hieroId} connectors ===`);
  await waitTx(
    withNonceRetry(evm.txSigner, `fund connector ${evmId}`, async () =>
      evm.txSigner.sendTransaction({ to: evmConnector, value: ethers.parseEther("1") }),
    ),
  );
  fundHieroConnector(logPrefix, hieroId, hieroConnector);

  console.log(`\n=== ${evmId}↔${hieroId} channels and connectors ready ===`);
}

async function connectEvmEvm(pair: Pair, a: string, b: string): Promise<void> {
  const [evmA, evmB] = await Promise.all([openEvm(a), openEvm(b)]);
  const serviceA = requireRecorded(coreKeys(a).clprService, `deploy-core ${a}`);
  const serviceB = requireRecorded(coreKeys(b).clprService, `deploy-core ${b}`);
  await Promise.all([assertCoreLive(evmA, serviceA), assertCoreLive(evmB, serviceB)]);

  // One operator owns the connectors on both sides: its key derives their id and signs both
  // registrations. Each side's own deployer sends that side's transactions.
  const operator = evmA.wallet;
  const operatorPubKey64 = uncompressedPubKey64(deployerKey(a));

  console.log(`=== Step: Wire ${a}↔${b} channels ===`);
  console.log(`Operator:        ${operator.address}`);
  console.log(`${a}: ${evmA.caip} @ ${evmA.rpcUrl}  ClprService ${serviceA}`);
  console.log(`${b}: ${evmB.caip} @ ${evmB.rpcUrl}  ClprService ${serviceB}`);

  interface Side {
    id: string;
    evm: EvmEndpoint;
    service: string;
    clpr: ethers.Contract;
    /** What its createChannel takes: its verifier of the peer, and the peer's proofs. */
    opening: EvmChannelSide;
  }
  const open = async (id: string, evm: EvmEndpoint, service: string, peer: string): Promise<Side> => {
    const proofs = await solidityVerifier(id, peer).peerProofs(evm, peer, deployedVerifier(pair, id, peer));
    if (!proofs.verifier) throw new Error(`${id} for ${peer}: the verifier names no contract for the channels`);
    const clpr = new ethers.Contract(service, getClprServiceAbi(), evm.txSigner);
    const opening = { label: id, clpr, verifier: proofs.verifier, configProof: proofs.configProof, manifestProof: proofs.manifestProof };
    return { id, evm, service, clpr, opening };
  };
  // Each side's proofs of the other are built once and serve every channel.
  const [sideA, sideB] = await Promise.all([open(a, evmA, serviceA, b), open(b, evmB, serviceB, a)]);
  const peerOf = (side: Side): Side => (side === sideA ? sideB : sideA);

  // The channels touch disjoint verifiers and connectors, so they are wired concurrently; each
  // side's NonceManager gives every in-flight transaction its own nonce.
  const wireChannel = async (channel: Channel): Promise<Record<string, string>> => {
    const log = (msg: string): void => console.log(`[${channel.name}] ${msg}`);
    const salt = saltFor(channel);
    const connectionId = await evmChannelId(sideA.opening, sideB.opening, salt);
    const connectorId = deriveConnectorId({ pubKey64: operatorPubKey64, salt });
    log(`salt ${salt}`);
    log(`Connection ID: ${connectionId}`);
    log(`Connector ID:  ${connectorId}`);

    const connectors = new Map(
      [sideA, sideB].map((side) => [side, requireRecorded(connectorKeyOf(pair, channel, side.id), `deploy-peer-verifier ${side.id} ${peerOf(side).id}`)]),
    );

    // 1. The channel on both sides, each naming the other's verifier and passing the other's proofs.
    await Promise.all(
      [sideA, sideB].map((side) =>
        waitTxWithNonceRetry(side.evm.txSigner, `${channel.name} createChannel ${side.id}`, async () =>
          createChannel(side.opening, { id: connectionId, salt, peerVerifier: peerOf(side).opening.verifier }),
        ),
      ),
    );
    log("createChannel done on both sides.");
    for (const side of [sideA, sideB]) {
      const manifest = await withRetry(`${channel.name} getPeerEndpointManifest ${side.id}`, () =>
        side.clpr.getPeerEndpointManifest.staticCall(connectionId),
      );
      const version = manifest.version as bigint;
      if (version < 1n) {
        throw new Error(`${channel.name}: ${side.id} peer endpoint-manifest version is ${version} after createChannel; expected >= 1`);
      }
      log(`${side.id} peer endpoint-manifest version: ${version}`);
    }

    // 2. The connector on each side; its signature binds the side's chain and ClprService.
    for (const side of [sideA, sideB]) {
      await waitTxWithNonceRetry(side.evm.txSigner, `${channel.name} createConnector ${side.id}`, async () =>
        createConnector({
          clpr: side.clpr,
          operator,
          pubKey64: operatorPubKey64,
          salt,
          channelId: connectionId,
          connectorId,
          connectorContract: connectors.get(side)!,
          admin: side.evm.wallet.address,
          stake: pair.connectorStake,
        }),
      );
    }
    log("createConnector done on both sides.");

    // 3. Fund the connectors: payForExecution covers inbound gas from their balance.
    for (const side of [sideA, sideB]) {
      await waitTxWithNonceRetry(side.evm.txSigner, `${channel.name} fund connector ${side.id}`, async () =>
        side.evm.txSigner.sendTransaction({ to: connectors.get(side), value: ethers.parseEther("1") }),
      );
    }
    log("Funded both connectors with 1 ETH each.");

    return {
      [channel.idKey]: connectionId,
      [channel.connectorIdKey]: connectorId,
      ...(channel.salt?.key ? { [channel.salt.key]: salt } : {}),
    };
  };

  const recorded = Object.assign({}, ...(await Promise.all(pair.channels.map(wireChannel))));
  console.log(`\n=== Step: Persist ${a}↔${b} channels ===`);
  recordGenerated(recorded);
  for (const channel of pair.channels) console.log(`  [${channel.name}] channel ${recorded[channel.idKey]}`);
}
