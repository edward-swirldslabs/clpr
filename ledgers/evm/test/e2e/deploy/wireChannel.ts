import {randomBytes} from "node:crypto";
import {keccak256, parseEther, toHex, zeroAddress, type Hex} from "viem";
import {loadArtifact} from "../../../script/deploy/artifacts.js";
import type {ChainClients} from "../lib/clients.js";
import type {BackendKind} from "../backend/Backend.js";
import {deriveChannelId, type ChannelSide} from "../lib/ids.js";
import {rlpList, rlpBytes, hexToBuf, bigintToTrimmedBuf} from "../lib/rlp.js";
import {rpcCall, encodeTrustAnchor, headerValidators} from "../lib/qbft.js";
import type {DeployedAddresses, QbftDeployedAddresses} from "./deploy.js";
import {wireConfig, registerEndpoint} from "./wire.js";
import {DEFAULT_PEER_THROTTLES, ZERO_BYTES32} from "./constants.js";

export {ZERO_BYTES32};
export {zeroAddress, parseEther};

// ── Result types ──────────────────────────────────────────────────────────

export interface WiredChannel {
    channelId: Hex;
    salt: Hex;
}

/// Default salt. The channel ID depends only on the two sides and the salt, so every call that
/// passes no `salt` opens a fresh channel, even between the same two services.
function freshSalt(): Hex {
    return toHex(randomBytes(32));
}

/// Peer verifier a single-chain QBFT channel commits to: there is no peer chain to deploy one on.
export const PLACEHOLDER_PEER_VERIFIER: Hex = "0x00000000000000000000000000000000000fee01";

export interface QbftWiredChannel extends WiredChannel {
    configProof: Hex;
    trustAnchor: Hex;
}

// ── wireChannel overloads ──────────────────────────────────────────────

type StubWireOpts = {
    chainA: ChainClients;
    chainB: ChainClients;
    caipA: string;
    caipB: string;
    addrsA: DeployedAddresses;
    addrsB: DeployedAddresses;
    salt?: Hex;
};

type CrossWireOpts = StubWireOpts & {
    peerKindA: BackendKind;
    peerKindB: BackendKind;
};

/// QBFT mode opts. When chainB/addrsB/caipB are omitted the channel is
/// wired on chain A only (single-chain tests).
type QbftWireOpts = {
    chainA: ChainClients;
    caipA: string;
    addrsA: QbftDeployedAddresses;
    chainB?: ChainClients;
    caipB?: string;
    addrsB?: QbftDeployedAddresses;
    peerChainId?: string;
    peerClients?: ChainClients;
    peerServiceAddr?: Hex;
    /// The peer's verifier for chain A; defaults to chain B's QBFT verifier, else a placeholder.
    peerVerifier?: Hex;
    salt?: Hex;
};

export function wireChannel(opts: CrossWireOpts): Promise<WiredChannel>;
export function wireChannel(opts: StubWireOpts): Promise<WiredChannel>;
export function wireChannel(opts: QbftWireOpts): Promise<QbftWiredChannel>;
export async function wireChannel(
    opts: StubWireOpts | CrossWireOpts | QbftWireOpts
): Promise<WiredChannel | QbftWiredChannel> {
    if ("peerKindA" in opts) return wireCrossVerifier(opts);
    if ("qbftVerifier" in opts.addrsA) return wireChannelQbft(opts as QbftWireOpts);
    return wireChannelStub(opts as StubWireOpts);
}

// ── Cross-verifier (Besu ↔ Solo) ─────────────────────────────────────────

async function wireCrossVerifier(opts: CrossWireOpts): Promise<WiredChannel> {
    const {chainA, chainB, caipA, caipB, addrsA, addrsB, peerKindA, peerKindB} = opts;
    const salt = opts.salt ?? freshSalt();
    const sideA: ChannelSide = {chainId: caipA, serviceAddress: addrsA.clprService, verifier: addrsA.verifier};
    const sideB: ChannelSide = {chainId: caipB, serviceAddress: addrsB.clprService, verifier: addrsB.verifier};
    const channelId = deriveChannelId({a: sideA, b: sideB, salt});

    // A Solo peer's side runs the E2E stub verifier: a TSS v2 `HieroVerifier.verifyConfig` needs a hinTS-signed
    // config proof, and the Solo backend serves no state proofs (block node v0.33 lacks ProofService.getStateProof).
    let configProofA: Hex = "0x";
    if (peerKindA === "solo") {
        await configureE2EVerifier({clients: chainA, verifierAddr: addrsA.verifier, peer: sideB});
    } else if (peerKindA === "besu") {
        const {configProof} = await buildQbftConfigProof({
            clients: chainB,
            peerChainId: caipB,
            serviceAddr: addrsB.clprService,
        });
        configProofA = configProof;
    }
    await openOn(chainA, sideA, sideB, {channelId, salt, configProof: configProofA});

    let configProofB: Hex = "0x";
    if (peerKindB === "solo") {
        await configureE2EVerifier({clients: chainB, verifierAddr: addrsB.verifier, peer: sideA});
    } else if (peerKindB === "besu") {
        const {configProof} = await buildQbftConfigProof({
            clients: chainA,
            peerChainId: caipA,
            serviceAddr: addrsA.clprService,
        });
        configProofB = configProof;
    }
    await openOn(chainB, sideB, sideA, {channelId, salt, configProof: configProofB});

    return {channelId, salt};
}

// ── Stub implementation ───────────────────────────────────────────────────

async function wireChannelStub(opts: StubWireOpts): Promise<WiredChannel> {
    const {chainA, chainB, caipA, caipB, addrsA, addrsB} = opts;
    const salt = opts.salt ?? freshSalt();
    const sideA: ChannelSide = {chainId: caipA, serviceAddress: addrsA.clprService, verifier: addrsA.verifier};
    const sideB: ChannelSide = {chainId: caipB, serviceAddress: addrsB.clprService, verifier: addrsB.verifier};
    const channelId = deriveChannelId({a: sideA, b: sideB, salt});

    await configureE2EVerifier({clients: chainA, verifierAddr: addrsA.verifier, peer: sideB});
    await configureE2EVerifier({clients: chainB, verifierAddr: addrsB.verifier, peer: sideA});

    await openOn(chainA, sideA, sideB, {channelId, salt, configProof: "0x"});
    await openOn(chainB, sideB, sideA, {channelId, salt, configProof: "0x"});

    return {channelId, salt};
}

// ── QBFT implementation ───────────────────────────────────────────────────

async function wireChannelQbft(opts: QbftWireOpts): Promise<QbftWiredChannel> {
    const {chainA, caipA, addrsA} = opts;
    const salt = opts.salt ?? freshSalt();

    const isTwoSided = opts.chainB !== undefined && opts.addrsB !== undefined && opts.caipB !== undefined;
    const caipB = opts.caipB ?? opts.peerChainId ?? "hiero:localnet";

    const sideA: ChannelSide = {chainId: caipA, serviceAddress: addrsA.clprService, verifier: addrsA.qbftVerifier};
    const sideB: ChannelSide = {
        chainId: caipB,
        serviceAddress: opts.peerServiceAddr ?? (isTwoSided ? opts.addrsB!.clprService : addrsA.clprService),
        verifier: opts.peerVerifier ?? (isTwoSided ? opts.addrsB!.qbftVerifier : PLACEHOLDER_PEER_VERIFIER)
    };
    const channelId = deriveChannelId({a: sideA, b: sideB, salt});

    const {configProof, trustAnchor} = await wireQbftOneSide({
        clients: chainA,
        addrs: addrsA,
        local: sideA,
        peer: sideB,
        proofClients: opts.peerClients ?? (isTwoSided ? opts.chainB! : chainA),
        channelId,
        salt
    });

    if (isTwoSided) {
        await wireQbftOneSide({
            clients: opts.chainB!,
            addrs: opts.addrsB!,
            local: sideB,
            peer: sideA,
            proofClients: chainA,
            channelId,
            salt
        });
    }

    return {channelId, salt, configProof, trustAnchor};
}

async function wireQbftOneSide(opts: {
    clients: ChainClients;
    addrs: QbftDeployedAddresses;
    local: ChannelSide;
    peer: ChannelSide;
    proofClients: ChainClients;
    channelId: Hex;
    salt: Hex;
}): Promise<{configProof: Hex; trustAnchor: Hex}> {
    const {clients, addrs, channelId, salt} = opts;

    await wireConfig({clients, addrs: {...addrs, verifier: addrs.qbftVerifier}});

    await registerEndpoint({clients, clprService: addrs.clprService, bond: parseEther("0.1")});

    const {configProof, trustAnchor} = await buildQbftConfigProof({
        clients: opts.proofClients,
        peerChainId: opts.peer.chainId,
        serviceAddr: opts.peer.serviceAddress,
    });

    await openOn(clients, opts.local, opts.peer, {channelId, salt, configProof});
    return {configProof, trustAnchor};
}

// ── buildQbftConfigProof ──────────────────────────────────────────────────

async function buildQbftConfigProof(opts: {
    clients: ChainClients;
    peerChainId: string;
    serviceAddr: Hex;
}): Promise<{configProof: Hex; trustAnchor: Hex}> {
    const {clients, peerChainId, serviceAddr} = opts;

    const bytecode = await clients.publicClient.getCode({address: serviceAddr});
    if (!bytecode || bytecode === "0x") throw new Error(`ClprService at ${serviceAddr} has no code`);
    const codeHash = keccak256(bytecode) as Hex;

    const rpcUrl = clients.chain.rpcUrls.default.http[0];
    if (!rpcUrl) throw new Error("ChainClients.chain.rpcUrls.default.http[0] is missing");

    const blockTag = await rpcCall<string>(rpcUrl, "eth_blockNumber");
    const rawHeaderHex = await rpcCall<string>(rpcUrl, "debug_getRawHeader", [blockTag]);
    const headerRlp = hexToBuf(rawHeaderHex);
    const blockNumber = BigInt(parseInt(blockTag, 16));

    // The initial set is the header's own validator list (extraData.validators).
    const validators = headerValidators(headerRlp);
    const trustAnchor = encodeTrustAnchor(validators, codeHash, blockNumber);

    // Descriptor: RLP([mode = 0, codeHash]).
    const descriptorRlp = rlpList([
        rlpBytes(Buffer.alloc(0)), // mode 0 as an RLP scalar
        rlpBytes(hexToBuf(codeHash))
    ]);

    // RLP([serviceAddr, chainId, peerConfigNanos, throttles, descriptor, blockHeader])
    const configProofBuf = rlpList([
        rlpBytes(hexToBuf(serviceAddr)),
        rlpBytes(Buffer.from(peerChainId)),
        rlpBytes(Buffer.alloc(0)),
        rlpList([
            rlpBytes(bigintToTrimmedBuf(DEFAULT_PEER_THROTTLES.maxMessagesPerBundle)),
            rlpBytes(bigintToTrimmedBuf(DEFAULT_PEER_THROTTLES.maxMessagePayloadBytes)),
            rlpBytes(bigintToTrimmedBuf(DEFAULT_PEER_THROTTLES.maxGasPerMessage)),
            rlpBytes(bigintToTrimmedBuf(DEFAULT_PEER_THROTTLES.maxQueueDepth)),
            rlpBytes(bigintToTrimmedBuf(DEFAULT_PEER_THROTTLES.maxSyncBytes))
        ]),
        rlpBytes(descriptorRlp),
        headerRlp
    ]);

    return {configProof: ("0x" + configProofBuf.toString("hex")) as Hex, trustAnchor};
}

// ── Stub helpers ──────────────────────────────────────────────────────────

/// The verifier reports `peer`'s chain id and service address from verifyConfig, so both chains
/// derive the same channel id.
async function configureE2EVerifier(opts: {clients: ChainClients; verifierAddr: Hex; peer: ChannelSide}): Promise<void> {
    const verifier = loadArtifact("E2EVerifier");
    const tx = await opts.clients.walletClient.writeContract({
        address: opts.verifierAddr, abi: verifier.abi as never,
        functionName: "configure",
        args: [
            opts.peer.chainId, opts.peer.serviceAddress, 0n,
            {
                maxMessagesPerBundle: DEFAULT_PEER_THROTTLES.maxMessagesPerBundle,
                maxMessagePayloadBytes: DEFAULT_PEER_THROTTLES.maxMessagePayloadBytes,
                maxGasPerMessage: DEFAULT_PEER_THROTTLES.maxGasPerMessage,
                maxQueueDepth: DEFAULT_PEER_THROTTLES.maxQueueDepth,
                maxSyncBytes: DEFAULT_PEER_THROTTLES.maxSyncBytes,
                maxLocalEndpoints: DEFAULT_PEER_THROTTLES.maxLocalEndpoints,
                maxPeerEndpoints: DEFAULT_PEER_THROTTLES.maxPeerEndpoints
            },
            "0x" as Hex, "0x" as Hex, []
        ]
    });
    await opts.clients.publicClient.waitForTransactionReceipt({hash: tx});
}

/// Opens the channel on `local`'s chain, after checking the on-chain derivation agrees with ids.ts.
async function openOn(
    clients: ChainClients,
    local: ChannelSide,
    peer: ChannelSide,
    a: {channelId: Hex; salt: Hex; configProof: Hex}
): Promise<void> {
    const service = loadArtifact("ClprService");
    const onChainId = await clients.publicClient.readContract({
        address: local.serviceAddress, abi: service.abi as never,
        functionName: "deriveChannelId",
        args: [peer.chainId, peer.serviceAddress, local.verifier, peer.verifier, a.salt]
    }) as Hex;
    if (onChainId !== a.channelId) {
        throw new Error(
            `channelId mismatch on chain ${clients.chain.id}: ids.ts ${a.channelId}, ClprService ${onChainId}. ` +
                `Cross-platform byte-equivalence is broken — check ids.ts vs ChannelLogic._deriveChannelId.`
        );
    }
    const tx = await clients.walletClient.writeContract({
        address: local.serviceAddress, abi: service.abi as never,
        functionName: "createChannel",
        args: [a.channelId, a.salt, local.verifier, peer.verifier, a.configProof, "0x"],
        gas: 3_000_000n
    });
    await expectSuccess(clients, tx, "createChannel");
}

/// A fixed `gas` skips estimation, so a revert only shows in the receipt; fail here instead of at a later call.
async function expectSuccess(clients: ChainClients, hash: Hex, what: string): Promise<void> {
    const receipt = await clients.publicClient.waitForTransactionReceipt({hash});
    if (receipt.status !== "success") {
        throw new Error(`${what} reverted on chain ${clients.chain.id} (tx ${hash})`);
    }
}
