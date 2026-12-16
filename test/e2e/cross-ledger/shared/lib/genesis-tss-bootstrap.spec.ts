import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as zlib from "node:zlib";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  readGenesisTss,
  resolveGenesisTssFile,
  toBlockNodeTssBootstrap,
  toLedgerIdPublicationProto,
  type GenesisTss,
} from "./genesis-tss-bootstrap.js";
import { SHARED_FIXTURES_DIR } from "./paths.js";

const b64 = (...bytes: number[]): string => Buffer.from(bytes).toString("base64");

const twoNodeGenesis: GenesisTss = {
  ledgerId: b64(1, 2, 3),
  nodeTssMetadata: [
    { schnorrPublicKey: b64(9), tssWeight: "7" },
    { schnorrPublicKey: b64(10), tssWeight: "300" },
  ],
};

describe("toBlockNodeTssBootstrap", () => {
  it("maps the genesis TSS data to the block node TssData JSON, numbering roster nodes by position", () => {
    expect(toBlockNodeTssBootstrap(twoNodeGenesis)).toEqual({
      ledgerId: b64(1, 2, 3),
      currentRoster: {
        rosterEntries: [
          { nodeId: "0", weight: "7", schnorrPublicKey: b64(9) },
          { nodeId: "1", weight: "300", schnorrPublicKey: b64(10) },
        ],
      },
      validFromBlock: "0",
    });
  });
});

describe("toLedgerIdPublicationProto", () => {
  it("encodes ledger id and node contributions as protobuf, with no field 2", () => {
    const expected =
      "0a03010203" + // ledger_id = 1
      "1a07" + "0800" + "1007" + "1a0109" + // node_contributions = 3 { node_id 0, weight 7, history_proof_key }
      "1a08" + "0801" + "10ac02" + "1a010a"; // node 1, weight 300 (two-byte varint)
    expect(toLedgerIdPublicationProto(twoNodeGenesis).toString("hex")).toBe(expected);
  });

  it("uses a multi-byte length prefix for fields longer than 127 bytes", () => {
    const longLedgerId = Buffer.alloc(200, 0xab);
    const proto = toLedgerIdPublicationProto({ ...twoNodeGenesis, ledgerId: longLedgerId.toString("base64") });
    expect(proto.subarray(0, 3).toString("hex")).toBe("0ac801");
    expect(proto.subarray(3, 203).equals(longLedgerId)).toBe(true);
  });
});

describe("genesis file loading", () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "genesis-tss-"));
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it("falls back to the gzipped file next to the requested path", () => {
    const base = path.join(tempDir, "genesis-network.json");
    fs.writeFileSync(`${base}.gz`, zlib.gzipSync(JSON.stringify(twoNodeGenesis)));
    expect(resolveGenesisTssFile(base)).toBe(`${base}.gz`);
  });

  it("prefers the uncompressed file when both exist", () => {
    const base = path.join(tempDir, "genesis-network.json");
    fs.writeFileSync(base, JSON.stringify(twoNodeGenesis));
    fs.writeFileSync(`${base}.gz`, zlib.gzipSync(JSON.stringify(twoNodeGenesis)));
    expect(resolveGenesisTssFile(base)).toBe(base);
  });

  it("fails loudly when neither file exists", () => {
    expect(() => resolveGenesisTssFile(path.join(tempDir, "missing.json"))).toThrow(/genesis not found/);
  });

  it("reads plain and gzipped genesis files", () => {
    const plain = path.join(tempDir, "plain.json");
    const gzipped = path.join(tempDir, "gzipped.json.gz");
    fs.writeFileSync(plain, JSON.stringify(twoNodeGenesis));
    fs.writeFileSync(gzipped, zlib.gzipSync(JSON.stringify(twoNodeGenesis)));
    expect(readGenesisTss(plain)).toEqual(twoNodeGenesis);
    expect(readGenesisTss(gzipped)).toEqual(twoNodeGenesis);
  });

  it("rejects a genesis without the TSS fields instead of producing a partial bootstrap", () => {
    const withoutTss = path.join(tempDir, "no-tss.json");
    fs.writeFileSync(withoutTss, JSON.stringify({ nodeMetadata: [] }));
    expect(() => readGenesisTss(withoutTss)).toThrow(/lacks the TSS fields/);
  });
});

describe("committed fixture", () => {
  const fixtureDir = path.join(SHARED_FIXTURES_DIR, "hiero-single-node-tss");
  const fixtureFile = path.join(fixtureDir, "genesis-network.json.gz");
  const gossipPublicKey = crypto
    .createPublicKey(fs.readFileSync(path.join(fixtureDir, "keys", "s-public-node1.pem")))
    .export({ type: "spki", format: "der" });

  it("is the default genesis", () => {
    expect(resolveGenesisTssFile(undefined)).toBe(fixtureFile);
  });

  it("is a shard 0 / realm 0 single node on TSS 3.23.0, signed by the committed gossip key", () => {
    const genesis = JSON.parse(zlib.gunzipSync(fs.readFileSync(fixtureFile)).toString("utf8"));
    const tss = readGenesisTss(fixtureFile);
    // TSS 3.23.0: a 64-byte ledger id, and no historyProofVerificationKey.
    expect(Buffer.from(tss.ledgerId, "base64")).toHaveLength(64);
    expect(genesis.tssMetadata?.historyProofVerificationKey).toBeUndefined();
    expect(genesis.nodeMetadata).toHaveLength(1);
    const { node, rosterEntry } = genesis.nodeMetadata[0];
    expect(node.accountId).toEqual({ accountNum: "3" });
    const certificate = new crypto.X509Certificate(Buffer.from(rosterEntry.gossipCaCertificate, "base64"));
    expect(certificate.subject).toBe("CN=s-node1");
    expect(certificate.publicKey.export({ type: "spki", format: "der" }).equals(gossipPublicKey)).toBe(true);
  });
});
