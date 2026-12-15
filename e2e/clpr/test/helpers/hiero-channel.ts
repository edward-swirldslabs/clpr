/**
 * Hiero-side CLPR observations that JSON-RPC can't make.
 *
 * Hiero has no channel query, so `HieroChannelWatch` reads a channel's status, message ids, cached
 * peer manifest and peer trust anchor from the node's block stream: every write to CLPR_CHANNELS is a state change in the
 * block that made it. It reads the completed blocks (those with a `.mf` marker) with the protos of the build
 * under test: hiero1's from the Solo node pod, the same files the coverage report decodes
 * (shared/scripts/coverage/collect.sh).
 */
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { ethers } from "ethers";
import { kubectlOutput } from "#shared/k8s.js";
import { hieroDir } from "#shared/paths.js";
import { sleep } from "#shared/retry.js";
import { readBlockBytes } from "#shared/coverage/blocks.js";
import {
  HAPI_PROTO_SUBDIR,
  loadSchemaFromProtoDir,
  STATE_VALUE_TYPES,
  type Schema,
  T,
} from "#shared/coverage/proto-schema.js";
import { asBytes, asList, asMessage, asNumber, decodeMessage } from "#shared/coverage/wire-decode.js";

const BLOCK_DIR = "/opt/hgcapp/blockStreams";
const POD_EXEC = ["exec", "network-node1-0", "-c", "root-container", "-n", process.env.NAMESPACE ?? "default", "--"];
const BLOCK_RE = /(\d{36})\.blk(\.gz)?$/;
const MARKER_RE = /(\d{36})\.mf$/;

/** Where a node keeps its block stream, and the checkout whose protos decode it. */
export interface BlockSource {
  /** The checkout the node was built from. */
  repoDir: string;
  repo: string;
  /** Completed block number -> its block file. */
  completed(): Map<number, string>;
  /** Local copies of `files`, under the paths returned, until `release()`. */
  fetch(files: string[]): { local: string[]; release(): void };
}

/** hiero1: the node in the Solo pod. */
export const SOLO_NODE: BlockSource = {
  get repoDir() {
    return hieroDir();
  },
  repo: "hiero-consensus-node",
  completed: () => completedBlocks(kubectlOutput([...POD_EXEC, "find", BLOCK_DIR, "-type", "f"]).split("\n")),
  fetch(files) {
    const dir = copyFromPod(files);
    return { local: files.map((f) => path.join(dir, path.relative(BLOCK_DIR, f))), release: () => fs.rmSync(dir, { recursive: true, force: true }) };
  },
};

const schemas = new Map<string, Schema>();
function schemaOf(source: BlockSource): Schema {
  let schema = schemas.get(source.repoDir);
  if (!schema) schemas.set(source.repoDir, (schema = loadSchemaFromProtoDir(path.join(source.repoDir, HAPI_PROTO_SUBDIR), { repo: source.repo })));
  return schema;
}

/** One write of a channel to Hiero's CLPR_CHANNELS state. */
export interface HieroChannelWrite {
  block: number;
  status: string;
  nextMessageId: number;
  ackedMessageId: number;
  receivedMessageId: number;
  /** The version of the peer's endpoint manifest the channel has cached: 0 before it holds one. */
  peerManifestVersion: number;
  /** How many endpoints that cached copy lists. */
  peerManifestEndpoints: number;
  /** The peer trust anchor the channel holds, as hex: "0x" before it holds one. */
  trustAnchor: string;
  /** The id of the peer trust anchor the channel holds, as hex: "0x" before it holds one. */
  trustAnchorId: string;
}

/** Follows the CLPR_CHANNELS writes of the blocks Hiero completes after `start()`. */
export class HieroChannelWatch {
  private readonly writes = new Map<string, HieroChannelWrite[]>();

  private constructor(
    private readonly source: BlockSource,
    private cursor: number,
  ) {}

  /** A watch of the writes in the blocks `source` (default: hiero1) completes from now on. */
  static start(source: BlockSource = SOLO_NODE): HieroChannelWatch {
    const completed = [...source.completed().keys()];
    return new HieroChannelWatch(source, completed.length ? Math.max(...completed) : -1);
  }

  /** Every write seen so far for `channelId`, oldest first. */
  history(channelId: string): HieroChannelWrite[] {
    this.refresh();
    return this.writes.get(channelId.toLowerCase()) ?? [];
  }

  /** The first block whose writes this watch has not read yet: a write from now on is in it or a later one. */
  nextBlock(): number {
    this.refresh();
    return this.cursor + 1;
  }

  /** The statuses `channelId` has been written with, consecutive repeats collapsed. */
  statuses(channelId: string): string[] {
    return this.history(channelId)
      .map((w) => w.status)
      .filter((s, i, all) => s !== all[i - 1]);
  }

  async waitForStatus(channelId: string, status: string, timeoutMs: number): Promise<HieroChannelWrite> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const last = this.history(channelId).at(-1);
      if (last?.status === status) return last;
      if (Date.now() > deadline) {
        throw new Error(
          `Hiero channel ${channelId} did not reach ${status} within ${timeoutMs}ms ` +
            `(statuses seen: ${this.statuses(channelId).join(" → ") || "none"})`,
        );
      }
      await sleep(2_000);
    }
  }

  private refresh(): void {
    const fresh = [...this.source.completed()].filter(([n]) => n > this.cursor).sort(([a], [b]) => a - b);
    if (!fresh.length) return;
    const { local, release } = this.source.fetch(fresh.map(([, file]) => file));
    try {
      fresh.forEach(([number], i) => this.read(number, local[i]));
    } finally {
      release();
    }
    this.cursor = fresh.at(-1)![0];
  }

  private read(block: number, file: string): void {
    const s = schemaOf(this.source);
    const channelsId = s.enumValues(T.stateIdentifier).STATE_ID_CLPR_CHANNELS;
    const statusNames = s.enumNames("com.hedera.hapi.node.state.clpr.ClprChannelStatus");
    // State values stay raw bytes (as in the coverage report): only CLPR_CHANNELS values are decoded.
    const decoded = decodeMessage(s.type(T.block), readBlockBytes(file), { shallow: STATE_VALUE_TYPES });
    for (const item of asList(decoded.items)) {
      for (const raw of asList(asMessage(asMessage(item)?.state_changes)?.state_changes)) {
        const change = asMessage(raw);
        const value = asBytes(asMessage(change?.map_update)?.value);
        if (asNumber(change?.state_id) !== channelsId || !value) continue;
        const channel = asMessage(decodeMessage(s.type(T.mapChangeValue), value).clpr_channel_value);
        const id = asBytes(channel?.channel_id);
        if (!channel || !id) continue;
        const key = ethers.hexlify(id);
        const list = this.writes.get(key) ?? [];
        list.push({
          block,
          status: statusNames[asNumber(channel.status) ?? 0],
          nextMessageId: asNumber(channel.next_message_id) ?? 0,
          ackedMessageId: asNumber(channel.acked_message_id) ?? 0,
          receivedMessageId: asNumber(channel.received_message_id) ?? 0,
          peerManifestVersion: asNumber(channel.endpoint_manifest_version) ?? 0,
          peerManifestEndpoints: asList(asMessage(channel.endpoint_manifest)?.endpoints).length,
          trustAnchor: ethers.hexlify(asBytes(channel.trust_anchor) ?? new Uint8Array()),
          trustAnchorId: ethers.hexlify(asBytes(channel.trust_anchor_id) ?? new Uint8Array()),
        });
        this.writes.set(key, list);
      }
    }
  }
}

/** Completed block number -> its block file, among a node's block-stream `files`. */
function completedBlocks(files: string[]): Map<number, string> {
  const completed = new Set(files.map((f) => MARKER_RE.exec(f)?.[1]).filter(Boolean));
  const blocks = new Map<number, string>();
  for (const file of files) {
    const n = BLOCK_RE.exec(file)?.[1];
    if (n && completed.has(n)) blocks.set(Number(n), file);
  }
  return blocks;
}

/** Copy pod files under BLOCK_DIR to a fresh local dir, keeping their relative paths. */
function copyFromPod(files: string[]): string {
  const relative = files.map((f) => path.relative(BLOCK_DIR, f));
  const tar = spawnSync("kubectl", [...POD_EXEC, "tar", "cf", "-", "-C", BLOCK_DIR, ...relative], {
    maxBuffer: 1 << 30,
  });
  if (tar.status !== 0) throw new Error(`copying Hiero blocks from the pod failed: ${tar.stderr?.toString()}`);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hiero-blocks-"));
  const untar = spawnSync("tar", ["xf", "-", "-C", dir], { input: tar.stdout });
  if (untar.status !== 0) throw new Error(`unpacking Hiero blocks failed: ${untar.stderr?.toString()}`);
  return dir;
}
