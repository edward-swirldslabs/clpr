/**
 * The Hiero e2e network boots from a pinned TSS genesis state injected into the node, so block 0
 * carries no LedgerIdPublication transaction. Consumers that verify TSS block proofs (the block
 * node, the mirror node importer) normally learn the ledger id from that transaction, so they have
 * to be seeded with the same data from the genesis fixture instead.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import * as zlib from "node:zlib";
import { SHARED_FIXTURES_DIR } from "#shared/paths.js";

const GENESIS_FIXTURE_BASENAME = path.join(SHARED_FIXTURES_DIR, "hiero-single-node-tss", "genesis-network.json");

/**
 * The subset of the genesis-network.json fields needed to bootstrap TSS verification. From TSS 3.23.0
 * the library embeds the WRAPS verification parameters, so the genesis carries no verification key.
 */
export interface GenesisTss {
  ledgerId: string;
  nodeTssMetadata: { schnorrPublicKey: string; tssWeight: string }[];
}

/** Block node `tss-bootstrap-roster.json`: a PBJ JSON-encoded `TssData` (base64 bytes, string int64). */
export interface BlockNodeTssBootstrap {
  ledgerId: string;
  currentRoster: { rosterEntries: { nodeId: string; weight: string; schnorrPublicKey: string }[] };
  validFromBlock: string;
}

/**
 * The committed fixture (gzipped), or a HIERO_GENESIS_TSS_FILE override; an uncompressed file is
 * accepted too.
 */
export function resolveGenesisTssFile(overridePath = process.env.HIERO_GENESIS_TSS_FILE): string {
  const base = overridePath ?? GENESIS_FIXTURE_BASENAME;
  for (const candidate of [base, `${base}.gz`]) {
    if (fs.existsSync(candidate)) return candidate;
  }
  throw new Error(`Hiero TSS genesis not found: ${base}[.gz] (set HIERO_GENESIS_TSS_FILE)`);
}

export function readGenesisTss(genesisFile: string): GenesisTss {
  const content = fs.readFileSync(genesisFile);
  const json = (genesisFile.endsWith(".gz") ? zlib.gunzipSync(content) : content).toString("utf8");
  const genesis = JSON.parse(json) as Partial<GenesisTss>;
  if (
    !genesis.ledgerId ||
    !genesis.nodeTssMetadata?.length ||
    genesis.nodeTssMetadata.some((node) => !node.schnorrPublicKey || !node.tssWeight)
  ) {
    throw new Error(`${genesisFile} lacks the TSS fields (ledgerId, nodeTssMetadata)`);
  }
  return genesis as GenesisTss;
}

/** Roster node ids are the positions in `nodeTssMetadata`, which follows the genesis roster order. */
export function toBlockNodeTssBootstrap(genesis: GenesisTss): BlockNodeTssBootstrap {
  return {
    ledgerId: genesis.ledgerId,
    currentRoster: {
      rosterEntries: genesis.nodeTssMetadata.map((node, nodeId) => ({
        nodeId: String(nodeId),
        weight: node.tssWeight,
        schnorrPublicKey: node.schnorrPublicKey,
      })),
    },
    validFromBlock: "0",
  };
}

function varint(value: bigint): Buffer {
  const bytes: number[] = [];
  let remaining = value;
  do {
    const low7Bits = Number(remaining & 0x7fn);
    remaining >>= 7n;
    bytes.push(remaining > 0n ? low7Bits | 0x80 : low7Bits);
  } while (remaining > 0n);
  return Buffer.from(bytes);
}

const WIRE_TYPE_VARINT = 0;
const WIRE_TYPE_LENGTH_DELIMITED = 2;

const varintField = (fieldNumber: number, value: bigint): Buffer =>
  Buffer.concat([varint(BigInt((fieldNumber << 3) | WIRE_TYPE_VARINT)), varint(value)]);

const bytesField = (fieldNumber: number, bytes: Buffer): Buffer =>
  Buffer.concat([varint(BigInt((fieldNumber << 3) | WIRE_TYPE_LENGTH_DELIMITED)), varint(BigInt(bytes.length)), bytes]);

/**
 * The serialized `LedgerIdPublicationTransactionBody` (hapi services/auxiliary/tss/ledger_id_publication.proto)
 * that the mirror node importer reads from `hiero.mirror.importer.block.initialLedgerIdPublication`.
 * Field 2 (`history_proof_verification_key`) is reserved from TSS 3.23.0, so it is never written.
 */
export function toLedgerIdPublicationProto(genesis: GenesisTss): Buffer {
  const nodeContributions = genesis.nodeTssMetadata.map((node, nodeId) =>
    bytesField(
      3,
      Buffer.concat([
        varintField(1, BigInt(nodeId)),
        varintField(2, BigInt(node.tssWeight)),
        bytesField(3, Buffer.from(node.schnorrPublicKey, "base64")),
      ]),
    ),
  );
  return Buffer.concat([bytesField(1, Buffer.from(genesis.ledgerId, "base64")), ...nodeContributions]);
}
