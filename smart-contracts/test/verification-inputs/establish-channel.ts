#!/usr/bin/env npx tsx
/**
 * Minimal Besu setup so submitBundle can run: deploy HieroVerifier (trustAnchor.bin),
 * open a channel, register endpoint. Writes .channel.json.
 *
 * Prerequisites: forge build, ClprService deployed, Besu up (npm run e2e:up).
 */
import {privateKeyToAccount} from "viem/accounts";
import {parseEther, type Hex} from "viem";
import {makeClients} from "../e2e/lib/clients.js";
import type {DeployClients} from "../../script/deploy/client.js";
import {loadArtifact} from "../../script/deploy/artifacts.js";
import {deployHieroVerifierStack} from "../../script/deploy/deployWithHieroVerifier.js";
import {
    connectorRegistrationDigest,
    deriveChannelId,
    deriveConnectorId,
    uncompressedPubKey64
} from "../e2e/lib/ids.js";
import {wireConfig, registerEndpoint} from "../e2e/deploy/wire.js";
import {
    besuRpcA,
    besuRpcB,
    clprService,
    privateKey,
    trustAnchorHex,
    writeChannelRecord,
    type ChannelRecord
} from "./lib/config.js";
import {decodeChannelLeafFromProof} from "./lib/proof.js";
import {
    ChannelStatus,
    channelStatusLabel,
    readChannel
} from "./lib/channel.js";

const ZERO_BYTES32 = `0x${"00".repeat(32)}` as Hex;
const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000" as Hex;
/** Peer verifier the channel id commits to when the peer is not a chain this script wires. */
const PLACEHOLDER_PEER_VERIFIER = "0x00000000000000000000000000000000000fee01" as Hex;

async function readLocalChainId(rpcUrl: string, service: Hex): Promise<string> {
    const clients = makeClients({rpcUrl, chainId: 1337, privateKey: privateKey()});
    const artifact = loadArtifact("ClprService");
    const raw = (await clients.publicClient.readContract({
        address: service,
        abi: artifact.abi as never,
        functionName: "getLedgerConfiguration"
    })) as {chainId: string};
    return raw.chainId;
}

async function hasCode(rpcUrl: string, addr: Hex): Promise<boolean> {
    const clients = makeClients({rpcUrl, chainId: 1337, privateKey: privateKey()});
    const code = await clients.publicClient.getCode({address: addr});
    return !!code && code !== "0x";
}

async function hieroVerifierOnChain(
    clients: ReturnType<typeof makeClients>,
    verifierEnv?: Hex
): Promise<Hex> {
    if (verifierEnv) {
        console.log(`Using HieroVerifier=${verifierEnv}`);
        return verifierEnv;
    }
    const prev = process.env.HIERO_VERIFIER;
    delete process.env.HIERO_VERIFIER;
    try {
        const stack = await deployHieroVerifierStack(clients as DeployClients, trustAnchorHex());
        console.log(`Deployed HieroVerifier → ${stack.hieroVerifier} (ledgerId=trustAnchor.bin…)`);
        return stack.hieroVerifier;
    } finally {
        if (prev === undefined) delete process.env.HIERO_VERIFIER;
        else process.env.HIERO_VERIFIER = prev;
    }
}

/** Peer chain id and service address `verifyConfig` returns, which createChannel's channel-id check uses. */
async function readPeerConfig(
    clients: ReturnType<typeof makeClients>,
    verifier: Hex,
    configProof: Hex
): Promise<{peerChainId: string; peerServiceAddress: Hex}> {
    const artifact = loadArtifact("HieroVerifier");
    const [, peerChainId, peerServiceAddress] = (await clients.publicClient.readContract({
        address: verifier,
        abi: artifact.abi as never,
        functionName: "verifyConfig",
        args: [configProof, ZERO_BYTES32, "0x"]
    })) as [Hex, string, Hex];
    return {peerChainId, peerServiceAddress};
}

async function deriveChannelIdOnChain(
    clients: ReturnType<typeof makeClients>,
    service: Hex,
    a: {peerChainId: string; peerServiceAddress: Hex; verifier: Hex; peerVerifier: Hex; salt: Hex}
): Promise<Hex> {
    const artifact = loadArtifact("ClprService");
    return (await clients.publicClient.readContract({
        address: service,
        abi: artifact.abi as never,
        functionName: "deriveChannelId",
        args: [a.peerChainId, a.peerServiceAddress, a.verifier, a.peerVerifier, a.salt]
    })) as Hex;
}

async function openOnChain(
    clients: ReturnType<typeof makeClients>,
    service: Hex,
    args: {
        channelId: Hex;
        salt: Hex;
        verifier: Hex;
        peerVerifier: Hex;
        configProof: Hex;
    }
): Promise<void> {
    const artifact = loadArtifact("ClprService");
    const tx = await clients.walletClient.writeContract({
        address: service,
        abi: artifact.abi as never,
        functionName: "createChannel",
        args: [args.channelId, args.salt, args.verifier, args.peerVerifier, args.configProof, "0x"]
    });
    await clients.publicClient.waitForTransactionReceipt({hash: tx});
}

async function deleteChannelOnChain(
    clients: ReturnType<typeof makeClients>,
    service: Hex,
    channelId: Hex
): Promise<void> {
    const artifact = loadArtifact("ClprService");
    const tx = await clients.walletClient.writeContract({
        address: service,
        abi: artifact.abi as never,
        functionName: "deleteChannel",
        args: [channelId]
    });
    await clients.publicClient.waitForTransactionReceipt({hash: tx});
    console.log(`\nClosed stale channel ${channelId.slice(0, 18)}…`);
}

/** Increment a bytes32 salt by 1 so we can rotate past a stale/broken channel. */
function nextSalt(salt: Hex): Hex {
    const n = (BigInt(salt) + 1n) & ((1n << 256n) - 1n);
    return `0x${n.toString(16).padStart(64, "0")}` as Hex;
}

async function deployMockConnector(clients: ReturnType<typeof makeClients>): Promise<Hex> {
    const existing = process.env.MOCK_CONNECTOR as Hex | undefined;
    if (existing) {
        console.log(`Using MOCK_CONNECTOR=${existing}`);
        return existing;
    }
    const artifact = loadArtifact("MockClprConnector");
    const hash = await clients.walletClient.deployContract({
        abi: artifact.abi as never,
        bytecode: artifact.bytecode,
        args: []
    });
    const receipt = await clients.publicClient.waitForTransactionReceipt({hash});
    const addr = receipt.contractAddress;
    if (!addr) throw new Error("MockClprConnector deploy returned no address");
    console.log(`Deployed MockClprConnector → ${addr}`);
    return addr;
}

async function setupConnector(
    clients: ReturnType<typeof makeClients>,
    service: Hex,
    channelId: Hex,
    connectorContract: Hex,
    operator: ReturnType<typeof privateKeyToAccount>,
    operatorPubKey: Hex,
    salt: Hex
): Promise<Hex> {
    const artifact = loadArtifact("ClprService");

    const connectorId = deriveConnectorId({pubKey: operatorPubKey, salt});
    const hasConnector = (await clients.publicClient.readContract({
        address: service,
        abi: artifact.abi as never,
        functionName: "hasConnector",
        args: [channelId, connectorId]
    })) as boolean;

    if (hasConnector) {
        console.log(`\nConnector already registered (connectorId=${connectorId.slice(0, 18)}…). Skipping.`);
        return connectorId;
    }

    const stake = parseEther("0.1");
    const sig = await operator.signMessage({
        message: {
            raw: connectorRegistrationDigest({
                chainId: BigInt(await clients.publicClient.getChainId()),
                service,
                channelId,
                connectorId,
                connectorContract,
                admin: operator.address,
                stake
            })
        }
    });
    const createTx = await clients.walletClient.writeContract({
        address: service,
        abi: artifact.abi as never,
        functionName: "createConnector",
        args: [channelId, connectorId, operatorPubKey, salt, sig, connectorContract, operator.address],
        value: stake
    });
    await clients.publicClient.waitForTransactionReceipt({hash: createTx});
    console.log(`\nRegistered connector (connectorId=${connectorId.slice(0, 18)}…, contract=${connectorContract})`);
    return connectorId;
}

async function sendOutboundMessage(
    clients: ReturnType<typeof makeClients>,
    service: Hex,
    channelId: Hex,
    connectorId: Hex
): Promise<void> {
    const artifact = loadArtifact("ClprService");
    const conn = await readChannel(clients.publicClient, service, channelId);
    // nextMessageId starts at 1 on a fresh channel; we need > 1 so the ack check passes.
    if (conn && conn.nextMessageId > 1n) {
        console.log(`\nChannel already has nextMessageId=${conn.nextMessageId} — skipping sendMessage.`);
        return;
    }

    const tx = await clients.walletClient.writeContract({
        address: service,
        abi: artifact.abi as never,
        functionName: "sendMessage",
        args: [channelId, connectorId, "0x", "0xdeadbeef"] // payload: "hello"
    });
    await clients.publicClient.waitForTransactionReceipt({hash: tx});
    console.log(`\nSent outbound message to advance nextMessageId.`);
}

async function printChannel(clients: ReturnType<typeof makeClients>, service: Hex, channelId: Hex) {
    const conn = await readChannel(clients.publicClient, service, channelId);
    if (!conn) {
        console.warn(`\nChannel ${channelId} not found on chain after establish.`);
        return;
    }
    console.log("\n── Channel on chain ──");
    console.log(JSON.stringify({
        channelId: conn.channelId,
        status: conn.status,
        verifier: conn.verifier,
        trustAnchor: conn.trustAnchor,
        peerChainId: conn.chainId,
        ackedMessageId: conn.ackedMessageId.toString(),
        receivedMessageId: conn.receivedMessageId.toString(),
        nextMessageId: conn.nextMessageId.toString()
    }, null, 2));
}

async function main(): Promise<void> {
    const configProof = "0x" as Hex;
    const service = clprService();
    const pk = privateKey();
    const trustAnchor = trustAnchorHex();

    const rpcA = besuRpcA();
    const wireBoth = process.env.WIRE_BOTH_CHAINS === "1";
    const chainIdA = Number(await makeClients({rpcUrl: rpcA, chainId: 1337, privateKey: pk}).publicClient.getChainId());
    const clientsA = makeClients({rpcUrl: rpcA, chainId: chainIdA, privateKey: pk});
    let clientsB: ReturnType<typeof makeClients> | undefined;
    if (wireBoth) {
        const rpcB = besuRpcB();
        const chainIdB = Number(await makeClients({rpcUrl: rpcB, chainId: 1338, privateKey: pk}).publicClient.getChainId());
        clientsB = makeClients({rpcUrl: rpcB, chainId: chainIdB, privateKey: pk});
    }

    if (!(await hasCode(rpcA, service))) {
        throw new Error(`No contract at CLPR_SERVICE=${service} on besu-a (${rpcA})`);
    }

    const localChainIdA = await readLocalChainId(rpcA, service);
    console.log(`RPC (${rpcA}) local chainId=${localChainIdA}`);
    console.log(`trustAnchor.bin (${(trustAnchor.length - 2) / 2} bytes): ${trustAnchor}`);
    const proofLeaf = decodeChannelLeafFromProof();
    if (proofLeaf) {
        console.log(`stateProof.json channel leaf (Hedera):`, proofLeaf);
    }

    await wireConfig({clients: clientsA, addrs: {clprService: service}});

    const operatorKey = (process.env.OPERATOR_PRIVATE_KEY as Hex | undefined) ?? privateKey();
    const operator = privateKeyToAccount(operatorKey);
    const operatorPubKey = uncompressedPubKey64(operator.publicKey);

    const verifier = await hieroVerifierOnChain(clientsA, process.env.HIERO_VERIFIER as Hex | undefined);
    const {peerChainId, peerServiceAddress} = await readPeerConfig(clientsA, verifier, configProof);
    // With WIRE_BOTH_CHAINS the peer is besu-b, whose verifier both channel ids must commit to.
    const verifierB =
        wireBoth && clientsB && (await hasCode(besuRpcB(), service))
            ? await hieroVerifierOnChain(clientsB, process.env.HIERO_VERIFIER_B as Hex | undefined)
            : undefined;
    const peerVerifier = verifierB ?? (process.env.PEER_VERIFIER as Hex | undefined) ?? PLACEHOLDER_PEER_VERIFIER;

    // ── Find a usable salt (rotate past any stale/broken channels) ──────────
    // A broken channel is one whose peerThrottles.maxMessagePayloadBytes == 0;
    // this happens when the channel was established with an old HieroVerifier
    // whose verifyConfig returned zeroed throttles.  deleteChannel() marks the
    // slot CLOSING (unreusable), so we increment the salt until we find a slot
    // with no existing channel.
    let salt = (process.env.CHANNEL_SALT as Hex | undefined) ?? ZERO_BYTES32;
    let channelId: Hex;
    // eslint-disable-next-line no-constant-condition
    while (true) {
        const idFromTs = deriveChannelId({
            a: {chainId: localChainIdA, serviceAddress: service, verifier},
            b: {chainId: peerChainId, serviceAddress: peerServiceAddress, verifier: peerVerifier},
            salt
        });
        const idOnChain = await deriveChannelIdOnChain(clientsA, service, {
            peerChainId, peerServiceAddress, verifier, peerVerifier, salt
        });
        if (idFromTs !== idOnChain) {
            throw new Error(`channelId mismatch: TS ${idFromTs} vs on-chain ${idOnChain}`);
        }
        channelId = idOnChain;

        const existing = await readChannel(clientsA.publicClient, service, channelId);
        if (!existing || existing.verifier === ZERO_ADDRESS) {
            // Fresh slot — use this one
            break;
        }

        const throttleOk = (existing.peerThrottles?.maxMessagePayloadBytes ?? 0n) > 0n;
        // A channel is reusable only if it is ACTIVE, has valid throttles, AND has never
        // received a bundle yet (receivedMessageId === 0).  If receivedMessageId > 0 the
        // stateProof.bin fixture was already submitted against this slot and a second
        // submitBundle would revert with ClprReplayDetected.  Rotate to a fresh slot.
        const proofFresh = existing.receivedMessageId === 0n;
        if (throttleOk && existing.status === ChannelStatus.ACTIVE && proofFresh) {
            // Fully healthy channel, proof not yet submitted — reuse it
            break;
        }

        // Broken, used-up, or CLOSING channel — close it (noop if already CLOSING) and rotate salt
        if (existing.status === ChannelStatus.ACTIVE) {
            if (!throttleOk) {
                console.warn(
                    `\nChannel ${channelId.slice(0, 18)}… has zeroed peerThrottles ` +
                        `(established with stale verifier). Closing and rotating salt…`
                );
            } else {
                console.warn(
                    `\nChannel ${channelId.slice(0, 18)}… proof already submitted ` +
                        `(receivedMessageId=${existing.receivedMessageId}). Closing and rotating salt…`
                );
            }
            try {
                await deleteChannelOnChain(clientsA, service, channelId);
            } catch {
                // Already CLOSING or some other terminal state
            }
        } else {
            console.warn(
                `\nChannel ${channelId.slice(0, 18)}… status=${channelStatusLabel(existing.status)} — rotating salt…`
            );
        }
        salt = nextSalt(salt);
    }

    console.log(`\nBesu channelId=${channelId!}`);
    console.log(`operator=${operator.address} pubKey64=${operatorPubKey.slice(0, 18)}…`);
    if (salt !== ZERO_BYTES32) {
        console.log(`Using rotated salt=${salt} (original slot was stale)`);
    }

    const existing = await readChannel(clientsA.publicClient, service, channelId!);

    const channelEstablished =
        existing !== null &&
        existing.verifier !== ZERO_ADDRESS &&
        existing.verifier !== undefined &&
        (existing.peerThrottles?.maxMessagePayloadBytes ?? 0n) > 0n;

    if (channelEstablished) {
        console.log(
            `\nChannel already on-chain (status=${channelStatusLabel(existing!.status)}, ` +
                `verifier=${existing!.verifier}). Skipping createChannel.`
        );
        if (existing!.status !== ChannelStatus.ACTIVE) {
            console.warn(
                `Warning: proof path expects ACTIVE (1); reset Besu to re-establish.`
            );
        }
    } else {
        console.log(`\nNo channel on-chain yet — opening it.`);
        await openOnChain(clientsA, service, {channelId: channelId!, salt, verifier, peerVerifier, configProof});
    }

    const onChainVerifier = channelEstablished && existing ? existing.verifier : verifier;

    if (wireBoth && clientsB && verifierB) {
        const rpcB = besuRpcB();
        await readLocalChainId(rpcB, service);
        await wireConfig({clients: clientsB, addrs: {clprService: service}});
        const existingB = await readChannel(clientsB.publicClient, service, channelId);
        if (existingB && existingB.verifier !== ZERO_ADDRESS) {
            console.log(`\nChannel already on besu-b (${rpcB}) — skipped second chain wire.`);
        } else {
            const peerB = await readPeerConfig(clientsB, verifierB, configProof);
            const idFromB = await deriveChannelIdOnChain(clientsB, service, {
                ...peerB, verifier: verifierB, peerVerifier: verifier, salt
            });
            if (idFromB !== channelId) {
                throw new Error(
                    `channelId mismatch on besu-b: ${idFromB} vs ${channelId}. ` +
                        `Each chain's verifyConfig must return the other chain's chain id and service ` +
                        `address for both to derive the same channelId.`
                );
            }
            await openOnChain(clientsB, service, {channelId, salt, verifier: verifierB, peerVerifier: verifier, configProof});
            console.log(`\nAlso wired channel on besu-b (${rpcB})`);
        }
    } else if (wireBoth) {
        console.warn(`\nWIRE_BOTH_CHAINS=1 but no ClprService code on besu-b — skipped second chain`);
    }

    const existingEntry = (await clientsA.publicClient.readContract({
        address: service,
        abi: loadArtifact("ClprService").abi as never,
        functionName: "getEndpointEntry",
        args: [clientsA.account.address]
    })) as {status: number};
    if (existingEntry.status === 0) {
        // EndpointStatus.NONE — no entry yet; self-register as a PENDING endpoint.
        await registerEndpoint({
            clients: clientsA,
            clprService: service,
            bond: parseEther("0.1")
        });
        console.log(`\nRegistered endpoint ${clientsA.account.address}`);
    }

    // Deploy a connector + send one outbound message so conn.nextMessageId > 0.
    // submitBundle requires metadata.receivedMessageId < conn.nextMessageId (ack check).
    const mockConnector = await deployMockConnector(clientsA);
    const connectorId = await setupConnector(
        clientsA, service, channelId, mockConnector, operator, operatorPubKey, salt
    );
    await sendOutboundMessage(clientsA, service, channelId, connectorId);

    await printChannel(clientsA, service, channelId);

    const record: ChannelRecord = {
        channelId,
        operatorPrivateKey: operatorKey,
        operatorPubKey,
        operatorAddress: operator.address,
        salt,
        hieroVerifier: onChainVerifier,
        localChainId: localChainIdA,
        peerChainId,
        clprService: service,
        createdAt: new Date().toISOString()
    };
    writeChannelRecord(record);
    console.log(`\nWrote verification-inputs/.channel.json`);
}

main().catch((err) => {
    console.error(err);
    process.exit(1);
});
