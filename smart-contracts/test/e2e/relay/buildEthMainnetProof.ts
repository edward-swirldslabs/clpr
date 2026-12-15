import {type Hex, keccak256, encodeAbiParameters} from "viem";
import {type Input} from "@ethereumjs/rlp";
import {createHash} from "node:crypto";
import {pbBytes} from "../lib/proto.js";
import {rlpEncode, hexToBuf} from "../lib/rlp.js";
import {type BlsCommittee, aggregateSign, firstNParticipants} from "./bls.js";
import {
    beaconBlockHeaderRoot,
    computeSyncCommitteeDomain,
    computeSigningRoot,
    syncCommitteeRootFromCompressed
} from "./signingRoot.js";

/// Relay-side builder for `EthMainnetVerifier.verifyBundle` payloads.
///
/// Mirrors `EthMainnetCodec`'s `EthBundlePayload` byte-for-byte:
///   [ rotations, delivery ]
///   rotation = [ attestedHeader, syncAggregate, nonSignerProofs, finalizedHeader, finalityBranch,
///                nextCommittee [pubkeysRoot(32), aggregate(128)], nextCommitteeBranch ]
///   delivery = [ attestedHeader, signatureSlot, syncAggregate, nonSignerProofs,
///                finalizedExecution [beacon, executionBlockHashBranch (11), executionHeaderRlp], finalityBranch,
///                accountProof, storageProofs, bundleContent, manifestStorageProof, manifestPreimage ]
/// and the flat 428-byte window trust anchor:
///   gvr(32) ‖ forkVersion(4) ‖ channelId(32) ‖ codeHash(32) ‖ period(8)
///     ‖ [aggregate(128) ‖ pubkeysRoot(32)] × 2         (current for `period`, next for `period + 1`),
/// where `pubkeysRoot` is the SSZ root of the committee's 512 compressed keys.
///
/// The beacon side is synthetic but internally consistent and really signed: each attested header's
/// `state_root` is the root of one partial Gloas BeaconState holding `finalized_checkpoint.root`
/// (gindex 735) and `next_sync_committee` (gindex 2946), and the committee aggregate-signs it with
/// @noble/curves. The execution side is REAL: the finalized body commits (at gindex 2856, the bid's
/// `parent_block_hash`) to the live chain's block hash, the delivery carries that block's RLP header,
/// and the account + channel-storage proofs come from `eth_getProof` against that block. Only the 11
/// `execution_branch` siblings are synthetic.

export interface StorageProofEntry {
    key: string;
    value: string;
    proof: string[];
}

export interface EthGetProofResult {
    codeHash: string;
    accountProof: string[];
    storageProof: StorageProofEntry[];
}

export interface EthBundleProof {
    proofBytes: Hex;
    trustAnchor: Hex;
    channelId: Hex;
    codeHash: Hex;
}

// ── CLPR storage layout (matches ClprEvmBundleVerifier) ────────────────────
const CHANNELS_SLOT = 11n;
const MESSAGE_QUEUES_SLOT = 1n;
const MESSAGE_RUNNING_HASH_OFFSET = 1n;
const PROVEN_STRUCT_OFFSETS = [1n, 2n, 4n, 5n, 15n];

// ── Verifier constants ─────────────────────────────────────────────────────
const SYNC_COMMITTEE_SIZE = 512;
// Depth of the committee Merkle tree (mirrors ClprCommitteeMerkle.sol's DEPTH = log2(COMMITTEE_SIZE)).
const COMMITTEE_MERKLE_DEPTH = Math.log2(SYNC_COMMITTEE_SIZE);
// Gloas gindices (mirror ClprBeaconSpec.sol).
const GINDEX_FINALIZED_ROOT = 735n;
const GINDEX_NEXT_SYNC_COMMITTEE = 2946n;
const GINDEX_EXECUTION_BLOCK_HASH = 2856n;
const FORK_VERSION: Hex = "0x07000000"; // Gloas mainnet
const GVR = ("0x" + "11".repeat(32)) as Hex; // arbitrary genesis validators root
const HEADER_PROPOSER_INDEX = 1n;
/// How far a finalized header sits behind its attested header (two epochs, as on mainnet).
const FINALITY_LAG = 64n;

/// Beacon slots per sync-committee period — mirrors `ClprBeaconSpec.SLOTS_PER_SYNC_COMMITTEE_PERIOD`.
export const SLOTS_PER_SYNC_COMMITTEE_PERIOD = 8192n;

function mask256(n: bigint): bigint {
    return n & ((1n << 256n) - 1n);
}

function slotHex(n: bigint): Hex {
    return ("0x" + mask256(n).toString(16).padStart(64, "0")) as Hex;
}

function deriveChannelSlots(channelId: Hex): Hex[] {
    const cBase = BigInt(keccak256(encodeAbiParameters(
        [{type: "bytes32"}, {type: "uint256"}], [channelId, CHANNELS_SLOT]
    )));
    return PROVEN_STRUCT_OFFSETS.map((off) => slotHex(cBase + off));
}

function deriveMessageRunningHashSlot(channelId: Hex, messageId: bigint): Hex {
    const outer = BigInt(keccak256(encodeAbiParameters(
        [{type: "bytes32"}, {type: "uint256"}], [channelId, MESSAGE_QUEUES_SLOT]
    )));
    const inner = BigInt(keccak256(encodeAbiParameters(
        [{type: "uint256"}, {type: "uint256"}], [messageId, outer]
    )));
    return slotHex(inner + MESSAGE_RUNNING_HASH_OFFSET);
}

function sha256(...parts: Buffer[]): Buffer {
    const h = createHash("sha256");
    for (const p of parts) h.update(p);
    return h.digest();
}

function tag(s: string): Buffer {
    return sha256(Buffer.from(s));
}

/// Fold a leaf up to its SSZ Merkle root using the same rule as ClprBeaconSsz.verifyProof:
/// at each level, the gindex LSB selects whether the sibling is on the left.
function foldSszBranch(leaf: Buffer, branch: Buffer[], gindex: bigint): Buffer {
    let computed = leaf;
    let idx = gindex;
    for (const sib of branch) {
        computed = (idx & 1n) === 1n ? sha256(sib, computed) : sha256(computed, sib);
        idx >>= 1n;
    }
    return computed;
}

/// Minimal big-endian RLP integer encoding: zero is the empty string, otherwise no leading zero byte.
function bigintToMinimalBuf(v: bigint): Buffer {
    if (v === 0n) return Buffer.alloc(0);
    let hex = v.toString(16);
    if (hex.length % 2 === 1) hex = "0" + hex;
    return Buffer.from(hex, "hex");
}

// ── Committee Merkle commitment (mirrors ClprCommitteeMerkle.sol byte-for-byte) ──
// The SSZ `hash_tree_root` of `SyncCommittee.pubkeys`:
// leaf_i = sha256(compressed48(key_i) ‖ 16 zero bytes); parent = sha256(left ‖ right); depth 9.

/// All 10 levels of the tree, leaves (512) up to the root (1), over the 48-byte compressed keys.
export function committeeMerkleLevels(compressedKeys: Buffer[]): Buffer[][] {
    if (compressedKeys.length !== SYNC_COMMITTEE_SIZE) throw new Error("committee must have exactly 512 keys");
    const levels: Buffer[][] = [
        compressedKeys.map((k) => {
            if (k.length !== 48) throw new Error("committee key must be 48 bytes compressed");
            return sha256(k, Buffer.alloc(16));
        })
    ];
    while (levels[levels.length - 1].length > 1) {
        const prev = levels[levels.length - 1];
        const next: Buffer[] = [];
        for (let i = 0; i < prev.length; i += 2) next.push(sha256(prev[i], prev[i + 1]));
        levels.push(next);
    }
    return levels;
}

export function committeeMerkleRoot(compressedKeys: Buffer[]): Buffer {
    return committeeMerkleLevels(compressedKeys)[COMMITTEE_MERKLE_DEPTH][0];
}

/// 288-byte inclusion proof (9 bottom-up siblings) for the key at `index`.
export function committeeMerkleProof(levels: Buffer[][], index: number): Buffer {
    const sibs: Buffer[] = [];
    let idx = index;
    for (let level = 0; level < COMMITTEE_MERKLE_DEPTH; level++) {
        sibs.push(levels[level][idx ^ 1]);
        idx >>= 1;
    }
    return Buffer.concat(sibs);
}

/// `nonSignerProofs`: one `key(128) ‖ proof(288)` entry per clear participation bit, ascending order,
/// each proving the key against `committee`'s Merkle root. The entry carries the uncompressed key;
/// the contract compresses it to recompute the leaf.
function nonSignerProofEntries(committee: BlsCommittee, participants: boolean[]): Buffer[] {
    const levels = committeeMerkleLevels(committee.compressedPubkeys);
    const entries: Buffer[] = [];
    for (let i = 0; i < SYNC_COMMITTEE_SIZE; i++) {
        if (!participants[i]) entries.push(Buffer.concat([committee.pubkeys[i], committeeMerkleProof(levels, i)]));
    }
    return entries;
}

type AnchorCommittee = Pick<BlsCommittee, "compressedPubkeys" | "aggregate">;

/// Encode the flat 428-byte window trust anchor: `current` trusted for `period`, `next` for `period + 1`.
export function encodeEthTrustAnchor(
    channelId: Hex,
    codeHash: Hex,
    current: AnchorCommittee,
    next: AnchorCommittee,
    period: bigint
): Hex {
    for (const c of [current, next]) {
        if (c.compressedPubkeys.length !== SYNC_COMMITTEE_SIZE) throw new Error("trust anchor: expected 512 pubkeys");
    }
    const periodBytes = Buffer.alloc(8);
    periodBytes.writeBigUInt64BE(period);
    const anchor = Buffer.concat([
        hexToBuf(GVR),
        hexToBuf(FORK_VERSION),
        hexToBuf(channelId),
        hexToBuf(codeHash),
        periodBytes,
        current.aggregate,
        committeeMerkleRoot(current.compressedPubkeys),
        next.aggregate,
        committeeMerkleRoot(next.compressedPubkeys)
    ]);
    return ("0x" + anchor.toString("hex")) as Hex;
}

// ── Beacon side ──────────────────────────────────────────────────────────────

interface BeaconHeader {
    slot: bigint;
    proposerIndex: bigint;
    parentRoot: Buffer;
    stateRoot: Buffer;
    bodyRoot: Buffer;
}

function headerRoot(h: BeaconHeader): Buffer {
    return beaconBlockHeaderRoot(h.slot, h.proposerIndex, h.parentRoot, h.stateRoot, h.bodyRoot);
}

function headerItem(h: BeaconHeader): Input {
    return [bigintToMinimalBuf(h.slot), bigintToMinimalBuf(h.proposerIndex), h.parentRoot, h.stateRoot, h.bodyRoot];
}

function floorLog2(n: bigint): number {
    let depth = 0;
    while (n > 1n) {
        n >>= 1n;
        depth++;
    }
    return depth;
}

/// A partial SSZ tree holding `leaves[i]` at `gindices[i]`; every node whose subtree holds no leaf is
/// `tag("<label>:<gindex>")`. Mirrors `EthCommitteeFixtures._sparseTree`.
function sparseTree(gindices: bigint[], leaves: Buffer[], label: string): {root: Buffer; branches: Buffer[][]} {
    const node = (g: bigint): Buffer => {
        const depth = floorLog2(g);
        let hasLeafBelow = false;
        for (let i = 0; i < gindices.length; i++) {
            if (gindices[i] === g) return leaves[i];
            const leafDepth = floorLog2(gindices[i]);
            if (leafDepth > depth && gindices[i] >> BigInt(leafDepth - depth) === g) hasLeafBelow = true;
        }
        return hasLeafBelow ? sha256(node(2n * g), node(2n * g + 1n)) : tag(`${label}:${g}`);
    };
    const branches = gindices.map((g) => {
        const branch: Buffer[] = [];
        for (let d = 0; d < floorLog2(g); d++) branch.push(node((g >> BigInt(d)) ^ 1n));
        return branch;
    });
    return {root: node(1n), branches};
}

/// Partial BeaconState with `finalizedRoot` at gindex 735 and `nextCommitteeLeaf` at gindex 2946, built
/// as ONE tree: the two branches share their top siblings and each carries the other's subtree.
function stateTree(finalizedRoot: Buffer, nextCommitteeLeaf: Buffer): {
    stateRoot: Buffer;
    finalityBranch: Buffer[];
    nextCommitteeBranch: Buffer[];
} {
    const {root, branches} = sparseTree(
        [GINDEX_FINALIZED_ROOT, GINDEX_NEXT_SYNC_COMMITTEE], [finalizedRoot, nextCommitteeLeaf], "state"
    );
    return {stateRoot: root, finalityBranch: branches[0], nextCommitteeBranch: branches[1]};
}

interface SignedFinality {
    attestedHeader: Input;
    /// The slot after the attested one, as a beacon node's `signature_slot` normally is.
    signatureSlot: Buffer;
    syncAggregate: Input;
    nonSignerProofs: Input;
    finalityBranch: Buffer[];
    nextCommitteeBranch: Buffer[];
}

/// An attested header at `attestedSlot` whose state names `finalized` (and `nextCommitteeLeaf`), signed by
/// `participants` of `signer`. Non-signer entries are proven against `signer`'s committee root.
function signFinality(
    attestedSlot: bigint,
    finalized: BeaconHeader,
    nextCommitteeLeaf: Buffer,
    signer: BlsCommittee,
    participants: boolean[],
    signWith: BlsCommittee = signer
): SignedFinality {
    const tree = stateTree(headerRoot(finalized), nextCommitteeLeaf);
    const attested: BeaconHeader = {
        slot: attestedSlot,
        proposerIndex: HEADER_PROPOSER_INDEX,
        parentRoot: tag("attested-parent"),
        stateRoot: tree.stateRoot,
        bodyRoot: tag("attested-body")
    };
    const domain = computeSyncCommitteeDomain(hexToBuf(FORK_VERSION), hexToBuf(GVR));
    const {bits, signature} = aggregateSign(signWith, participants, computeSigningRoot(headerRoot(attested), domain));
    return {
        attestedHeader: headerItem(attested),
        signatureSlot: bigintToMinimalBuf(attestedSlot + 1n),
        syncAggregate: [bits, signature],
        nonSignerProofs: nonSignerProofEntries(signer, participants),
        finalityBranch: tree.finalityBranch,
        nextCommitteeBranch: tree.nextCommitteeBranch
    };
}

interface RpcBlock {
    hash: string;
    parentHash: string;
    sha3Uncles: string;
    miner: string;
    stateRoot: string;
    transactionsRoot: string;
    receiptsRoot: string;
    logsBloom: string;
    difficulty: string;
    number: string;
    gasLimit: string;
    gasUsed: string;
    timestamp: string;
    extraData: string;
    mixHash: string;
    nonce: string;
    baseFeePerGas?: string;
    withdrawalsRoot?: string;
    blobGasUsed?: string;
    excessBlobGas?: string;
    parentBeaconBlockRoot?: string;
    requestsHash?: string;
    blockAccessListHash?: string;
    slotNumber?: string;
}

/// Optional header fields in the order execution forks appended them (London → Amsterdam).
const OPTIONAL_HEADER_FIELDS = [
    ["baseFeePerGas", "uint"],
    ["withdrawalsRoot", "bytes"],
    ["blobGasUsed", "uint"],
    ["excessBlobGas", "uint"],
    ["parentBeaconBlockRoot", "bytes"],
    ["requestsHash", "bytes"],
    ["blockAccessListHash", "bytes"],
    ["slotNumber", "uint"]
] as const;

/// The RLP execution header of `block`, checked against its hash: the verifier proves
/// `keccak256(header)` against the finalized body, then reads `stateRoot` (item 3) from it.
function executionHeaderRlp(block: RpcBlock): Buffer {
    const uint = (h: string) => bigintToMinimalBuf(BigInt(h));
    const fields: Buffer[] = [
        hexToBuf(block.parentHash),
        hexToBuf(block.sha3Uncles),
        hexToBuf(block.miner),
        hexToBuf(block.stateRoot),
        hexToBuf(block.transactionsRoot),
        hexToBuf(block.receiptsRoot),
        hexToBuf(block.logsBloom),
        uint(block.difficulty),
        uint(block.number),
        uint(block.gasLimit),
        uint(block.gasUsed),
        uint(block.timestamp),
        hexToBuf(block.extraData),
        hexToBuf(block.mixHash),
        hexToBuf(block.nonce)
    ];
    for (const [name, kind] of OPTIONAL_HEADER_FIELDS) {
        const value = block[name];
        if (value === undefined) break;
        fields.push(kind === "uint" ? uint(value) : hexToBuf(value));
    }
    const rlp = rlpEncode(fields);
    if (keccak256(rlp) !== block.hash.toLowerCase()) {
        throw new Error(`execution header RLP does not hash to block ${block.hash}: unknown header fields?`);
    }
    return rlp;
}

/// A rotation attested in `period`, signed by `signer` (the window's `next`), installing `next`. Its
/// finalized header sits at the period's first slot, in the same period as the attested header.
function rotationItem(
    period: bigint,
    signer: BlsCommittee,
    next: BlsCommittee,
    participants: boolean[],
    wrongPubkeysRoot: boolean
): Input {
    const finalized: BeaconHeader = {
        slot: period * SLOTS_PER_SYNC_COMMITTEE_PERIOD,
        proposerIndex: HEADER_PROPOSER_INDEX,
        parentRoot: tag("rotation-finalized-parent"),
        stateRoot: tag("rotation-finalized-state"),
        bodyRoot: tag("rotation-finalized-body")
    };
    const nextLeaf = syncCommitteeRootFromCompressed(next.compressedPubkeys, next.compressedAggregate);
    const s = signFinality(period * SLOTS_PER_SYNC_COMMITTEE_PERIOD + FINALITY_LAG + 17n, finalized, nextLeaf, signer, participants);
    // The attested state proves `next`'s real root; a different shipped root must fail that proof.
    const pubkeysRoot = wrongPubkeysRoot ? tag("wrong-pubkeys-root") : committeeMerkleRoot(next.compressedPubkeys);
    return [
        s.attestedHeader,
        s.syncAggregate,
        s.nonSignerProofs,
        headerItem(finalized),
        s.finalityBranch,
        [pubkeysRoot, next.aggregate],
        s.nextCommitteeBranch
    ];
}

function bundleContentProto(payloads: Hex[]): Buffer {
    // ClprBundleContent: repeated field 2 (LEN) = message payloads.
    return Buffer.concat(payloads.map((p) => pbBytes(2, hexToBuf(p))));
}

let _rpcId = 0;
async function rpcCall<T>(rpcUrl: string, method: string, params: unknown[]): Promise<T> {
    const res = await fetch(rpcUrl, {
        method: "POST",
        headers: {"Content-Type": "application/json"},
        body: JSON.stringify({jsonrpc: "2.0", method, params, id: ++_rpcId})
    });
    const json = (await res.json()) as {result?: T; error?: {message: string}};
    if (json.error) throw new Error(`RPC ${method}: ${json.error.message}`);
    return json.result as T;
}

export interface EthRotationSpec {
    /// The committee the rotation installs. It is signed by the window's `next` at that point: the
    /// anchor's `next` for the first rotation, the previous rotation's `next` after that.
    next: BlsCommittee;
    /// Ship a `pubkeysRoot` other than the one the attested state proves (for negative tests).
    wrongPubkeysRoot?: boolean;
}

/// Build a verifyBundle payload for the given channel against the chain's current head.
export async function buildEthMainnetProof(opts: {
    rpcUrl: string;
    serviceAddr: Hex;
    channelId: Hex;
    payloads: Hex[];
    lastMessageId?: bigint;
    /// The trust anchor's window: `current` trusted for `period`, `next` for `period + 1`.
    window: {current: BlsCommittee; next: BlsCommittee; period: bigint};
    /// Rotations, in order. Rotation `i` is attested in `window.period + 1 + i`.
    rotations?: EthRotationSpec[];
    /// The delivery's signer — the window member for the delivery's period after all rotations — and
    /// which members sign.
    bls: {
        committee: BlsCommittee;
        participants: boolean[];
        /// Sign with a different committee than `committee` — yields a well-formed but invalid
        /// signature (for negative tests).
        signWith?: BlsCommittee;
    };
    /// Slot of the delivery's attested header; its finalized header sits FINALITY_LAG slots earlier.
    /// Defaults to slot 100 of the window's period.
    headerSlot?: bigint;
    /// Override the delivery's finalized slot (for negative tests).
    finalizedSlot?: bigint;
    /// Send `[rotations]` without a delivery item (a catch-up bundle). Needs at least one rotation.
    omitDelivery?: boolean;
}): Promise<EthBundleProof> {
    const {rpcUrl, serviceAddr, channelId, payloads, window} = opts;
    const headerSlot = opts.headerSlot ?? window.period * SLOTS_PER_SYNC_COMMITTEE_PERIOD + 100n;
    const rotations = opts.rotations ?? [];

    // ── Execution side: the live chain's state at the head block. ──
    const blockTag = await rpcCall<string>(rpcUrl, "eth_blockNumber", []);
    const block = await rpcCall<RpcBlock>(rpcUrl, "eth_getBlockByNumber", [blockTag, false]);
    const channelSlots = deriveChannelSlots(channelId);
    const storageKeys: Hex[] = opts.lastMessageId !== undefined
        ? [...channelSlots, deriveMessageRunningHashSlot(channelId, opts.lastMessageId)]
        : [...channelSlots];
    const proof = await rpcCall<EthGetProofResult>(rpcUrl, "eth_getProof", [
        serviceAddr.toLowerCase(),
        storageKeys,
        blockTag
    ]);
    if (proof.storageProof.length !== storageKeys.length) {
        throw new Error(`eth_getProof returned ${proof.storageProof.length} entries (expected ${storageKeys.length})`);
    }
    // Re-order by requested key so each entry's slot matches what the verifier re-derives.
    const byKey = new Map(proof.storageProof.map((sp) => [BigInt(sp.key), sp]));
    const storageProofs = storageKeys.map((k) => {
        const sp = byKey.get(BigInt(k));
        if (!sp) throw new Error(`eth_getProof response missing storage key ${k}`);
        return [hexToBuf(k), sp.proof.map((n) => hexToBuf(n))];
    });
    const accountProof = proof.accountProof.map((n) => hexToBuf(n));

    // ── Finalized block: its body commits to the live block hash at gindex 2856 (the bid's
    //    `parent_block_hash`), the leaf the verifier recomputes as keccak256(executionHeader). ──
    const executionHeader = executionHeaderRlp(block);
    const executionBranch: Buffer[] = [];
    for (let i = 0; i < floorLog2(GINDEX_EXECUTION_BLOCK_HASH); i++) executionBranch.push(tag(`body-branch-${i}`));
    const bodyRoot = foldSszBranch(hexToBuf(block.hash), executionBranch, GINDEX_EXECUTION_BLOCK_HASH);
    const finalized: BeaconHeader = {
        slot: opts.finalizedSlot ?? headerSlot - FINALITY_LAG,
        proposerIndex: HEADER_PROPOSER_INDEX,
        parentRoot: tag("finalized-parent"),
        stateRoot: tag("finalized-state"),
        bodyRoot
    };
    const signed = signFinality(
        headerSlot, finalized, tag("no-rotation"), opts.bls.committee, opts.bls.participants, opts.bls.signWith
    );

    const delivery: Input = [
        signed.attestedHeader,
        signed.signatureSlot,
        signed.syncAggregate,
        signed.nonSignerProofs,
        [headerItem(finalized), executionBranch, executionHeader],
        signed.finalityBranch,
        accountProof,
        storageProofs,
        bundleContentProto(payloads),
        [], // manifestStorageProof: absent
        Buffer.alloc(0) // manifestPreimage: absent
    ];
    const full = firstNParticipants(SYNC_COMMITTEE_SIZE, SYNC_COMMITTEE_SIZE);
    let signer = window.next;
    const rotationItems = rotations.map((r, i) => {
        const item = rotationItem(window.period + 1n + BigInt(i), signer, r.next, full, r.wrongPubkeysRoot ?? false);
        signer = r.next;
        return item;
    });
    if (opts.omitDelivery && rotationItems.length === 0) {
        throw new Error("omitDelivery needs at least one rotation");
    }
    const payload = rlpEncode(opts.omitDelivery ? [rotationItems] : [rotationItems, delivery]);

    return {
        proofBytes: ("0x" + payload.toString("hex")) as Hex,
        trustAnchor: encodeEthTrustAnchor(channelId, proof.codeHash as Hex, window.current, window.next, window.period),
        channelId,
        codeHash: proof.codeHash as Hex
    };
}
