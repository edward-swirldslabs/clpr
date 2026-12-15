/**
 * beacon-api.ts
 *
 * Minimal client for the beacon-node REST endpoints the Ethereum deploy and connection stages, and the
 * sync-committee tests, read: spec, genesis, fork, finality checkpoints, headers and the light-client bootstrap,
 * update and finality update. Responses are parsed into Buffers and bigints.
 * The eth1 -> besu1 bundles' light-client data is read by the relay, not here.
 */

import type { BeaconBlockHeader, BeaconPreset } from "#clpr/eth/beacon.js";

const DEFAULT_TIMEOUT_MS = 15_000;

export interface SyncCommittee {
  /** Compressed G1 keys, 48 bytes each, committee order. */
  pubkeys: Buffer[];
  aggregatePubkey: Buffer;
}

export interface BeaconGenesis {
  genesisTime: bigint;
  genesisValidatorsRoot: Buffer;
  genesisForkVersion: Buffer;
}

export interface BeaconFork {
  previousVersion: Buffer;
  currentVersion: Buffer;
  epoch: bigint;
}

/** A canonical beacon block header with its root. */
export interface HeaderWithRoot {
  root: Buffer;
  header: BeaconBlockHeader;
}

export interface FinalityCheckpoints {
  currentJustified: { epoch: bigint; root: Buffer };
  finalized: { epoch: bigint; root: Buffer };
}

/** A light-client bootstrap: a block's header and the `current_sync_committee` of its state, with its branch. */
export interface LightClientBootstrap {
  header: BeaconBlockHeader;
  current: SyncCommittee;
  /** Bottom-up siblings to `header.stateRoot` (gindex 2945). */
  currentBranch: Buffer[];
}

/** The newest sync aggregate a light-client finality update carries, and the slot it was signed in. */
export interface LatestSyncAggregate {
  /** `Bitvector[SYNC_COMMITTEE_SIZE]`, LSB first. */
  participationBits: Buffer;
  signatureSlot: bigint;
}

/**
 * A light-client finality update (Gloas): an attested header, the finalized header its state names, the execution
 * block the finalized one commits to, and the aggregate that signed the attested header.
 */
export interface FinalityUpdate {
  attestedHeader: BeaconBlockHeader;
  finalizedHeader: BeaconBlockHeader;
  /** Bottom-up siblings of the finalized header's root to `attestedHeader.stateRoot` (gindex 735). */
  finalityBranch: Buffer[];
  /** The execution block hash `finalizedHeader.bodyRoot` commits to. */
  executionBlockHash: Buffer;
  /** Bottom-up siblings of `executionBlockHash` to `finalizedHeader.bodyRoot` (gindex 2856). */
  executionBranch: Buffer[];
  /** `Bitvector[SYNC_COMMITTEE_SIZE]`, LSB first. */
  participationBits: Buffer;
  /** Compressed G2 signature, 96 bytes. */
  signature: Buffer;
  signatureSlot: bigint;
}

/** A light-client update: an attested header, its state's `next_sync_committee`, and the aggregate that signed it. */
export interface LightClientUpdate {
  attestedHeader: BeaconBlockHeader;
  next: SyncCommittee;
  /** Bottom-up siblings to `attestedHeader.stateRoot` (gindex 2946). */
  nextBranch: Buffer[];
  /** `Bitvector[SYNC_COMMITTEE_SIZE]`, LSB first. */
  participationBits: Buffer;
  /** Compressed G2 signature, 96 bytes. */
  signature: Buffer;
  signatureSlot: bigint;
}

// ── JSON parsing ────────────────────────────────────────────────────────────

type Json = Record<string, unknown>;

function field(o: unknown, key: string, ctx: string): unknown {
  if (typeof o !== "object" || o === null || !(key in o)) throw new Error(`beacon API ${ctx}: missing "${key}"`);
  return (o as Json)[key];
}

function hex(o: unknown, key: string, ctx: string, length?: number): Buffer {
  const v = field(o, key, ctx);
  if (typeof v !== "string" || !/^0x([0-9a-fA-F]{2})*$/.test(v)) throw new Error(`beacon API ${ctx}: "${key}" is not hex`);
  const b = Buffer.from(v.slice(2), "hex");
  if (length !== undefined && b.length !== length) {
    throw new Error(`beacon API ${ctx}: "${key}" is ${b.length} bytes, expected ${length}`);
  }
  return b;
}

function uint(o: unknown, key: string, ctx: string): bigint {
  const v = field(o, key, ctx);
  if (typeof v !== "string" || !/^[0-9]+$/.test(v)) throw new Error(`beacon API ${ctx}: "${key}" is not a decimal string`);
  return BigInt(v);
}

function parseBeaconHeader(o: unknown, ctx: string): BeaconBlockHeader {
  return {
    slot: uint(o, "slot", ctx),
    proposerIndex: uint(o, "proposer_index", ctx),
    parentRoot: hex(o, "parent_root", ctx, 32),
    stateRoot: hex(o, "state_root", ctx, 32),
    bodyRoot: hex(o, "body_root", ctx, 32),
  };
}

function hexList(o: unknown, key: string, ctx: string, length?: number): Buffer[] {
  const v = field(o, key, ctx);
  if (!Array.isArray(v)) throw new Error(`beacon API ${ctx}: "${key}" is not a list`);
  return v.map((_, i) => hex({ [key]: v[i] }, key, `${ctx}[${i}]`, length));
}

function parseSyncCommittee(o: unknown, ctx: string): SyncCommittee {
  return { pubkeys: hexList(o, "pubkeys", ctx, 48), aggregatePubkey: hex(o, "aggregate_pubkey", ctx, 48) };
}

/** The beacon header of a light-client header, which wraps it in `beacon` from Capella on. */
function lightClientHeader(o: unknown, ctx: string): BeaconBlockHeader {
  return parseBeaconHeader(field(o, "beacon", ctx), `${ctx}.beacon`);
}

// ── HTTP client ─────────────────────────────────────────────────────────────

/**
 * Read-only client for one beacon node's REST API (`baseUrl`, e.g. `http://localhost:5052`). Every method
 * makes one HTTP GET bounded by `timeoutMs`, and throws on a transport error, a non-2xx status or a malformed
 * response.
 */
export class BeaconApi {
  constructor(
    private readonly baseUrl: string,
    private readonly timeoutMs = DEFAULT_TIMEOUT_MS,
  ) {}

  /** GET `path`; throws on transport failure, timeout or a non-2xx status (with the body's start). */
  private async get(path: string): Promise<unknown> {
    const url = `${this.baseUrl.replace(/\/$/, "")}${path}`;
    const res = await fetch(url, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(this.timeoutMs) });
    if (!res.ok) {
      const body = (await res.text()).slice(0, 300);
      throw new Error(`beacon API GET ${path}: HTTP ${res.status} ${body}`);
    }
    return res.json();
  }

  /** The preset values the node was built with (`/eth/v1/config/spec`). */
  async preset(): Promise<BeaconPreset> {
    const d = field(await this.get("/eth/v1/config/spec"), "data", "spec");
    return {
      slotsPerEpoch: uint(d, "SLOTS_PER_EPOCH", "spec"),
      epochsPerSyncCommitteePeriod: uint(d, "EPOCHS_PER_SYNC_COMMITTEE_PERIOD", "spec"),
      syncCommitteeSize: Number(uint(d, "SYNC_COMMITTEE_SIZE", "spec")),
    };
  }

  async genesis(): Promise<BeaconGenesis> {
    const d = field(await this.get("/eth/v1/beacon/genesis"), "data", "genesis");
    return {
      genesisTime: uint(d, "genesis_time", "genesis"),
      genesisValidatorsRoot: hex(d, "genesis_validators_root", "genesis", 32),
      genesisForkVersion: hex(d, "genesis_fork_version", "genesis", 4),
    };
  }

  async fork(stateId = "head"): Promise<BeaconFork> {
    const d = field(await this.get(`/eth/v1/beacon/states/${stateId}/fork`), "data", "fork");
    return {
      previousVersion: hex(d, "previous_version", "fork", 4),
      currentVersion: hex(d, "current_version", "fork", 4),
      epoch: uint(d, "epoch", "fork"),
    };
  }

  async finalityCheckpoints(stateId = "head"): Promise<FinalityCheckpoints> {
    const d = field(await this.get(`/eth/v1/beacon/states/${stateId}/finality_checkpoints`), "data", "finality_checkpoints");
    const checkpoint = (key: string) => {
      const c = field(d, key, "finality_checkpoints");
      return { epoch: uint(c, "epoch", key), root: hex(c, "root", key, 32) };
    };
    return { currentJustified: checkpoint("current_justified"), finalized: checkpoint("finalized") };
  }

  /** The canonical header at `blockId` (`head`, `finalized`, a slot or a root). */
  async header(blockId: string): Promise<HeaderWithRoot> {
    const d = field(await this.get(`/eth/v1/beacon/headers/${blockId}`), "data", "header");
    const signed = field(d, "header", "header");
    return { root: hex(d, "root", "header", 32), header: parseBeaconHeader(field(signed, "message", "header"), "header.message") };
  }

  /** The bootstrap at the block root `blockRoot` (a node serves it only at finalized checkpoint roots). */
  async lightClientBootstrap(blockRoot: Buffer): Promise<LightClientBootstrap> {
    const d = field(await this.get(`/eth/v1/beacon/light_client/bootstrap/0x${blockRoot.toString("hex")}`), "data", "bootstrap");
    return {
      header: lightClientHeader(field(d, "header", "bootstrap"), "bootstrap.header"),
      current: parseSyncCommittee(field(d, "current_sync_committee", "bootstrap"), "bootstrap.current_sync_committee"),
      currentBranch: hexList(d, "current_sync_committee_branch", "bootstrap", 32),
    };
  }

  /** The sync aggregate of the node's latest finality update: the newest one a relay can prove a header with. */
  async latestSyncAggregate(): Promise<LatestSyncAggregate> {
    const d = field(await this.get("/eth/v1/beacon/light_client/finality_update"), "data", "finality_update");
    return {
      participationBits: hex(field(d, "sync_aggregate", "finality_update"), "sync_committee_bits", "finality_update.sync_aggregate"),
      signatureSlot: uint(d, "signature_slot", "finality_update"),
    };
  }

  /** The node's latest finality update, with the execution block its finalized header commits to. */
  async finalityUpdate(): Promise<FinalityUpdate> {
    const d = field(await this.get("/eth/v1/beacon/light_client/finality_update"), "data", "finality_update");
    const finalized = field(d, "finalized_header", "finality_update");
    const agg = field(d, "sync_aggregate", "finality_update");
    return {
      attestedHeader: lightClientHeader(field(d, "attested_header", "finality_update"), "finality_update.attested_header"),
      finalizedHeader: lightClientHeader(finalized, "finality_update.finalized_header"),
      finalityBranch: hexList(d, "finality_branch", "finality_update", 32),
      executionBlockHash: hex(finalized, "execution_block_hash", "finality_update.finalized_header", 32),
      executionBranch: hexList(finalized, "execution_branch", "finality_update.finalized_header", 32),
      participationBits: hex(agg, "sync_committee_bits", "finality_update.sync_aggregate"),
      signature: hex(agg, "sync_committee_signature", "finality_update.sync_aggregate", 96),
      signatureSlot: uint(d, "signature_slot", "finality_update"),
    };
  }

  /** The node's best update for sync-committee `period`: its attested header sits in that period. */
  async lightClientUpdate(period: bigint): Promise<LightClientUpdate> {
    const list = await this.get(`/eth/v1/beacon/light_client/updates?start_period=${period}&count=1`);
    if (!Array.isArray(list) || list.length === 0) throw new Error(`beacon API: no light-client update for period ${period}`);
    const d = field(list[0], "data", "update");
    const agg = field(d, "sync_aggregate", "update");
    return {
      attestedHeader: lightClientHeader(field(d, "attested_header", "update"), "update.attested_header"),
      next: parseSyncCommittee(field(d, "next_sync_committee", "update"), "update.next_sync_committee"),
      nextBranch: hexList(d, "next_sync_committee_branch", "update", 32),
      participationBits: hex(agg, "sync_committee_bits", "update.sync_aggregate"),
      signature: hex(agg, "sync_committee_signature", "update.sync_aggregate", 96),
      signatureSlot: uint(d, "signature_slot", "update"),
    };
  }
}
