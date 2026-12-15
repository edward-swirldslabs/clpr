import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { ethers } from "ethers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/** What the stubbed node answers a query with: the JSON written to --out and the bytes to --proof-path. */
interface Answer {
  json: unknown;
  proof: Uint8Array;
}

// Each query takes the next answer of its own queue, and the last one again once the queue is down to it.
const node = vi.hoisted(() => ({
  calls: [] as { label: string; args: string[]; options: Record<string, unknown> }[],
  config: [] as Answer[],
  manifest: [] as Answer[],
}));

vi.mock("#shared/yahcli.js", () => ({
  ADMIN_PAYER: "2",
  yahcli: (label: string, args: string[], options: Record<string, unknown> = {}) => {
    node.calls.push({ label, args, options });
    const queue = { "get-ledger-configuration": node.config, "get-endpoint-manifest": node.manifest }[args[1]];
    if (queue) {
      const answer = queue.length > 1 ? queue.shift()! : queue[0];
      fs.writeFileSync(args[args.indexOf("--out") + 1], JSON.stringify(answer.json));
      fs.writeFileSync(args[args.indexOf("--proof-path") + 1], answer.proof);
    }
    return {};
  },
}));
vi.mock(import("#shared/timeouts.js"), async (original) => ({
  ...(await original()),
  LEDGER_CONFIG_PROOF_TIMEOUT_MS: 1_000,
  LEDGER_CONFIG_PROOF_INTERVAL_MS: 1,
}));

import { SHARED_FIXTURES_DIR } from "#shared/paths.js";
import { frameHieroProofForV2 } from "#shared/hiero-v2-proof.js";
import {
  HIERO_CLPR_SERVICE_ADDRESS,
  fetchFramedHieroProofs,
  fetchHieroLedgerConfigProof,
  fetchHieroManifestProof,
  queryHieroLedgerConfigProof,
} from "./hiero-proofs.js";

// A proof a Hiero node emitted, which the v2 framing turns into the bytes its verifier accepted.
const NATIVE = Uint8Array.from(
  Buffer.from(fs.readFileSync(path.join(SHARED_FIXTURES_DIR, "hiero-v2-proof", "hub-native-proof.hex"), "utf8").trim(), "hex"),
);
const SERVICE_B64 = ethers.encodeBase64(HIERO_CLPR_SERVICE_ADDRESS);
const EMPTY = new Uint8Array();

const config = (json: unknown = { configuration: { initial_trust_anchor_id: "AQID" } }, proof = NATIVE): Answer => ({ json, proof });
const manifest = (json: unknown = { manifest: { version: "2", service_address: SERVICE_B64, endpoints: [{}] } }, proof = NATIVE): Answer => ({
  json,
  proof,
});

let dir: string;
let refresh: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "hiero-proofs-spec-"));
  refresh = path.join(dir, "config.json");
  fs.writeFileSync(refresh, "{}");
  node.calls.length = 0;
  node.config.length = 0;
  node.manifest.length = 0;
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const commands = (): string[] => node.calls.map((c) => c.args[1]);

describe("queryHieroLedgerConfigProof", () => {
  it("re-submits the configuration before the query, as the admin payer, through the configuration's yahcli", () => {
    node.config.push(config());
    const source = { network: "local", payer: "1001", configLauncher: "/hub/yahcli", refreshConfigPath: refresh, adminPayer: "3" };
    expect(queryHieroLedgerConfigProof(source, "cfg", path.join(dir, "cfg.bin"))).toBe(path.join(dir, "cfg.bin"));
    expect(node.calls.map((c) => [c.args[1], c.options.payer, c.options.launcher])).toEqual([
      ["update-ledger-configuration", "3", "/hub/yahcli"],
      ["get-ledger-configuration", "1001", "/hub/yahcli"],
    ]);
  });

  it("refuses an empty proof: the ledger has no signed snapshot yet", () => {
    node.config.push(config(undefined, EMPTY));
    expect(() => queryHieroLedgerConfigProof({ network: "localhost" }, "cfg", path.join(dir, "cfg.bin"))).toThrow(/empty proof/);
  });

  it("refuses a configuration without a trust anchor id: TSS has no ledger id yet", () => {
    node.config.push(config({ configuration: {} }));
    expect(() => queryHieroLedgerConfigProof({ network: "localhost" }, "cfg", path.join(dir, "cfg.bin"))).toThrow(/initial_trust_anchor_id/);
  });
});

describe("fetchHieroLedgerConfigProof", () => {
  it("queries again, refreshing before each query, until the node returns a signed snapshot", () => {
    node.config.push(config(undefined, EMPTY), config());
    const outPath = path.join(dir, "cfg.bin");
    expect(fetchHieroLedgerConfigProof({ network: "localhost", refreshConfigPath: refresh }, "cfg", outPath)).toBe(outPath);
    expect(commands()).toEqual([
      "update-ledger-configuration",
      "get-ledger-configuration",
      "update-ledger-configuration",
      "get-ledger-configuration",
    ]);
  });
});

describe("fetchHieroManifestProof", () => {
  it.each([
    ["an empty proof", manifest(undefined, EMPTY), /empty proof/],
    ["a manifest at version 0", manifest({ manifest: { service_address: SERVICE_B64 } }), /version 0/],
    ["another service address", manifest({ manifest: { version: "2", service_address: ethers.encodeBase64("0x" + "11".repeat(20)) } }), /names service 0x1111/],
  ])("refuses %s, which a peer's verifier rejects", (_what, answer, error) => {
    node.manifest.push(answer);
    expect(() => fetchHieroManifestProof({ network: "localhost" }, "man", path.join(dir, "man.bin"))).toThrow(error);
  });

  it("queries through the manifest's yahcli", () => {
    node.manifest.push(manifest());
    fetchHieroManifestProof({ network: "local", payer: "1001", manifestLauncher: "/hub/yahcli" }, "man", path.join(dir, "man.bin"));
    expect(node.calls.map((c) => [c.args[1], c.options.network, c.options.payer, c.options.launcher])).toEqual([
      ["get-endpoint-manifest", "local", "1001", "/hub/yahcli"],
    ]);
  });
});

describe("fetchFramedHieroProofs", () => {
  const framed = (): string => ethers.hexlify(frameHieroProofForV2(NATIVE));

  it("returns both proofs framed for the v2 verifier, the configuration's taken first", () => {
    node.config.push(config());
    node.manifest.push(manifest());
    expect(fetchFramedHieroProofs({ network: "localhost" }, "pair")).toEqual({ configProof: framed(), manifestProof: framed() });
    expect(node.calls.map((c) => c.label)).toEqual(["pair-config", "pair-manifest"]);
  });

  it("takes the pair again when the manifest fails its checks", () => {
    node.config.push(config());
    node.manifest.push(manifest({ manifest: { service_address: SERVICE_B64 } }), manifest());
    expect(fetchFramedHieroProofs({ network: "localhost" }, "pair").manifestProof).toBe(framed());
    expect(node.calls.map((c) => c.label)).toEqual(["pair-config", "pair-manifest", "pair-config", "pair-manifest"]);
  });
});
