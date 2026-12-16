/**
 * Capture the EVM side of a run for the coverage report, while the
 * port-forwards are still up:
 *
 *   <out>/evm-<network>/source.json    { id, kind: "evm-chain", status, chainId, head, rpc }
 *   <out>/evm-<network>/txs.jsonl.gz   every transaction with its receipt status and logs;
 *                                      mined failures carry the revert data from
 *                                      replaying the call at the parent block
 *   <out>/evm-<network>/contracts.json address -> contract ids, by deployed code
 *   <out>/abis.json                    the contract surface (shared/lib/coverage/abi-index.ts)
 *
 * EVM chains are scanned block by block. Hiero networks are not:
 * their EVM calls come from the node's block stream, which collect.sh has
 * already fetched into <out>/<network>/, and only the code of the addresses
 * those calls (and generated.json) name is looked up through the JSON-RPC relay.
 *
 * Never uses debug_traceTransaction: it drives the dev Besu out of memory.
 *
 *   npx tsx shared/scripts/coverage/collect-evm.ts --out <dir> --networks besu1,hiero1 --product clpr
 */
import * as fs from "fs";
import * as path from "path";
import * as zlib from "zlib";
import { AbiIndex, type ContractAbi, readFoundryOut } from "#shared/coverage/abi-index.js";
import { listBlockFiles, readUnits } from "#shared/coverage/blocks.js";
import { hieroEvmCalls } from "#shared/coverage/evm.js";
import { readSchemaSnapshot, STATE_VALUE_TYPES } from "#shared/coverage/proto-schema.js";
import { getNetworkDef } from "#shared/scenarios/networks.js";
import { PROJECT_DIR, type Product, resolveStateFile } from "#shared/paths.js";
import { getValues } from "#shared/state.js";

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

/** Foundry repos whose `out/` holds contracts the e2e deploys. */
const FOUNDRY_REPOS: Array<{ repo: string; dirEnv: string }> = [
  { repo: "clpr-smart-contracts", dirEnv: "CLPR_SMART_CONTRACTS_DIR" },
];

const BATCH = 100;

interface RpcError {
  code: number;
  message: string;
  data?: unknown;
}

class Rpc {
  private id = 0;
  constructor(readonly url: string) {}

  async batch(calls: Array<[string, unknown[]]>): Promise<Array<{ result?: unknown; error?: RpcError }>> {
    if (!calls.length) return [];
    const body = calls.map(([method, params]) => ({ jsonrpc: "2.0", id: ++this.id, method, params }));
    const first = body[0].id;
    const res = await fetch(this.url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    if (!res.ok) throw new Error(`${this.url}: HTTP ${res.status}`);
    const json = (await res.json()) as Array<{ id: number; result?: unknown; error?: RpcError }>;
    const out: Array<{ result?: unknown; error?: RpcError }> = new Array(calls.length);
    for (const r of Array.isArray(json) ? json : [json]) out[r.id - first] = { result: r.result, error: r.error };
    return out;
  }

  async call(method: string, params: unknown[] = []): Promise<unknown> {
    const [r] = await this.batch([[method, params]]);
    if (r?.error) throw new Error(`${method}: ${r.error.message}`);
    return r?.result;
  }
}

const hex = (n: number) => `0x${n.toString(16)}`;

/** Revert data from a JSON-RPC error, wherever the client puts it. */
function revertData(err: RpcError | undefined): string | undefined {
  if (!err) return undefined;
  const d = err.data;
  if (typeof d === "string" && /^0x[0-9a-f]*$/i.test(d)) return d;
  if (d && typeof d === "object" && typeof (d as { data?: unknown }).data === "string") return (d as { data: string }).data;
  const m = err.message?.match(/0x[0-9a-fA-F]{8,}/);
  return m?.[0];
}

interface TxRecord {
  block: number;
  time: number;
  hash: string;
  from: string;
  to: string | null;
  input: string;
  value: string;
  status: number;
  contractAddress?: string;
  logs: Array<{ address: string; topics: string[]; data: string }>;
  revertData?: string;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type RpcBlock = { number: string; timestamp: string; transactions: any[] };
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type RpcReceipt = any;

async function scanChain(rpc: Rpc, head: number, log: (m: string) => void): Promise<TxRecord[]> {
  const blocks: RpcBlock[] = [];
  for (let start = 0; start <= head; start += BATCH) {
    const calls: Array<[string, unknown[]]> = [];
    for (let n = start; n <= Math.min(head, start + BATCH - 1); n++) calls.push(["eth_getBlockByNumber", [hex(n), true]]);
    for (const r of await rpc.batch(calls)) {
      const b = r.result as RpcBlock | null;
      if (b && b.transactions?.length) blocks.push(b);
    }
  }
  log(`  ${blocks.length} of ${head + 1} blocks carry transactions`);

  // Receipts: eth_getBlockReceipts where supported, else one call per transaction.
  const receipts = new Map<string, RpcReceipt>();
  let perBlock = true;
  for (let i = 0; i < blocks.length && perBlock; i += BATCH) {
    const slice = blocks.slice(i, i + BATCH);
    const res = await rpc.batch(slice.map((b) => ["eth_getBlockReceipts", [b.number]]));
    for (const r of res) {
      if (r.error) {
        perBlock = false;
        break;
      }
      for (const rc of (r.result as RpcReceipt[]) ?? []) receipts.set(rc.transactionHash, rc);
    }
  }
  if (!perBlock) {
    log("  eth_getBlockReceipts unsupported; fetching receipts per transaction");
    const hashes = blocks.flatMap((b) => b.transactions.map((t) => t.hash as string));
    for (let i = 0; i < hashes.length; i += BATCH) {
      const res = await rpc.batch(hashes.slice(i, i + BATCH).map((h) => ["eth_getTransactionReceipt", [h]]));
      for (const r of res) if (r.result) receipts.set((r.result as RpcReceipt).transactionHash, r.result);
    }
  }

  const txs: TxRecord[] = [];
  for (const b of blocks) {
    for (const t of b.transactions) {
      const rc = receipts.get(t.hash);
      txs.push({
        block: Number(b.number),
        time: Number(b.timestamp),
        hash: t.hash,
        from: t.from,
        to: t.to ?? null,
        input: t.input ?? t.data ?? "0x",
        value: t.value ?? "0x0",
        status: rc ? Number(rc.status) : -1,
        contractAddress: rc?.contractAddress ?? undefined,
        logs: (rc?.logs ?? []).map((l: RpcReceipt) => ({ address: l.address, topics: l.topics, data: l.data })),
      });
    }
  }

  // Mined failures: replay at the parent block for the revert data (approximate when
  // earlier transactions in the same block changed the state it depends on).
  const failed = txs.filter((t) => t.status === 0 && t.to);
  for (let i = 0; i < failed.length; i += BATCH) {
    const slice = failed.slice(i, i + BATCH);
    const res = await rpc.batch(
      slice.map((t) => ["eth_call", [{ from: t.from, to: t.to, data: t.input, value: t.value }, hex(Math.max(0, t.block - 1))]]),
    );
    res.forEach((r, j) => {
      const data = revertData(r.error);
      if (data) slice[j].revertData = data;
    });
  }
  return txs;
}

/** Address-like values recorded by setup, plus the long-zero form of Hiero contract ids. */
function generatedAddresses(product: Product): string[] {
  const values = getValues(resolveStateFile(product));
  const out = new Set<string>();
  for (const [key, v] of Object.entries(values)) {
    if (typeof v !== "string") continue;
    if (/^0x[0-9a-fA-F]{40}$/.test(v)) out.add(v.toLowerCase());
    const id = key.endsWith("_CONTRACT_ID") ? v.match(/^(\d+)\.(\d+)\.(\d+)$/) : null;
    if (id) {
      const [, shard, realm, num] = id.map(Number);
      out.add(`0x${shard.toString(16).padStart(8, "0")}${realm.toString(16).padStart(16, "0")}${num.toString(16).padStart(16, "0")}`);
    }
  }
  return [...out];
}

/**
 * Targets of the tests' own eth_call / eth_estimateGas, by network (client-calls.jsonl, which
 * sits in <out>). View-only contracts are never in a transaction or a log, so without this
 * their code is never looked up and the calls made to them are lost.
 */
function clientCallTargets(out: string): Map<string, string[]> {
  const file = path.join(out, "client-calls.jsonl");
  const byNetwork = new Map<string, Set<string>>();
  if (!fs.existsSync(file)) return new Map();
  for (const line of fs.readFileSync(file, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      const r = JSON.parse(line) as { network?: string; to?: string };
      if (r.network && r.to) (byNetwork.get(r.network) ?? byNetwork.set(r.network, new Set()).get(r.network)!).add(r.to.toLowerCase());
    } catch {
      // torn line
    }
  }
  return new Map([...byNetwork].map(([n, s]) => [n, [...s]]));
}

/** Addresses the EVM calls in a Hiero node's collected blocks went to. */
function hieroAddresses(sourceDir: string): string[] {
  const schemaFile = path.join(sourceDir, "schema.json");
  if (!fs.existsSync(schemaFile)) return [];
  const stream = readUnits(readSchemaSnapshot(schemaFile), listBlockFiles(path.join(sourceDir, "blocks")), {
    shallow: STATE_VALUE_TYPES,
  });
  return [...new Set(hieroEvmCalls(stream).flatMap((c) => (c.to ? [c.to] : [])))];
}

async function identify(rpc: Rpc, index: AbiIndex, addresses: string[]): Promise<Record<string, string[]>> {
  const out: Record<string, string[]> = {};
  for (let i = 0; i < addresses.length; i += BATCH) {
    const slice = addresses.slice(i, i + BATCH);
    const res = await rpc.batch(slice.map((a) => ["eth_getCode", [a, "latest"]]));
    res.forEach((r, j) => {
      const code = typeof r.result === "string" ? r.result : "";
      if (code.length <= 2) return;
      const ids = index.identify(code);
      out[slice[j].toLowerCase()] = ids.length ? ids : ["(unknown code)"];
    });
  }
  return out;
}

function writeSource(dir: string, source: Record<string, unknown>): void {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "source.json"), JSON.stringify({ kind: "evm-chain", ...source }, null, 1));
}

async function main(): Promise<void> {
  const out = arg("out");
  const product = arg("product") as Product | undefined;
  const networks = (arg("networks") ?? "").split(",").filter(Boolean);
  if (!out || !product) {
    console.error("usage: collect-evm.ts --out <dir> --product clpr --networks <id,...>");
    process.exit(2);
  }
  const log = (m: string) => console.log(`[coverage] ${m}`);

  // The contract surface: every Foundry build in this run, plus the products' own fixture contracts.
  const contracts: ContractAbi[] = [];
  const templates: ReturnType<typeof readFoundryOut>["templates"] = [];
  for (const { repo, dirEnv } of FOUNDRY_REPOS) {
    const dir = process.env[dirEnv];
    if (!dir) continue;
    const r = readFoundryOut(path.join(dir, "out"), repo);
    contracts.push(...r.contracts);
    templates.push(...r.templates);
  }
  for (const p of ["clpr"]) {
    const r = readFoundryOut(path.join(PROJECT_DIR, p, "test/fixtures/contracts/out"), `clpr-e2e/${p}`, "fixture");
    contracts.push(...r.contracts);
    templates.push(...r.templates);
  }
  const index = new AbiIndex(contracts, templates);
  log(`contract index: ${contracts.length} contracts from ${new Set(contracts.map((c) => c.repo)).size} builds`);

  const known = generatedAddresses(product);
  const clientTargets = clientCallTargets(out);
  const identified = new Set<string>();
  for (const id of networks) {
    const def = getNetworkDef(id);
    if (!def.rpc) {
      log(`${id}: no JSON-RPC, skipped`);
      continue;
    }
    const dir = path.join(out, `evm-${id}`);
    fs.rmSync(dir, { recursive: true, force: true });
    const url = process.env[def.rpc.urlEnv] ?? def.rpc.default;
    const rpc = new Rpc(url);
    try {
      const chainId = Number(await rpc.call("eth_chainId"));
      const head = Number(await rpc.call("eth_blockNumber"));
      const viewed = clientTargets.get(id) ?? [];
      let addresses = [...new Set([...known, ...viewed])];
      if (def.type === "hiero") {
        addresses = [...new Set([...addresses, ...hieroAddresses(path.join(out, id))])];
      } else {
        log(`${id}: scanning ${head + 1} blocks at ${url}`);
        const txs = await scanChain(rpc, head, log);
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, "txs.jsonl.gz"), zlib.gzipSync(txs.map((t) => JSON.stringify(t)).join("\n")));
        const touched = new Set<string>([...known, ...viewed]);
        for (const t of txs) {
          if (t.to) touched.add(t.to.toLowerCase());
          if (t.contractAddress) touched.add(t.contractAddress.toLowerCase());
          for (const l of t.logs) touched.add(l.address.toLowerCase());
        }
        addresses = [...touched];
        log(`${id}: ${txs.length} transactions, ${txs.filter((t) => t.status === 0).length} failed`);
      }
      const ids = await identify(rpc, index, addresses);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "contracts.json"), JSON.stringify(ids, null, 1));
      for (const list of Object.values(ids)) list.forEach((c) => identified.add(c));
      writeSource(dir, { id, status: "ok", chainId, head, rpc: url, scanned: def.type !== "hiero" });
      log(`${id}: identified ${Object.values(ids).filter((l) => l[0] !== "(unknown code)").length} of ${Object.keys(ids).length} contract addresses`);
    } catch (e) {
      if (def.type === "hiero") {
        // A Hiero node without a JSON-RPC relay: its EVM calls still come
        // from its block stream, only the contracts behind them can't be identified by code.
        writeSource(dir, {
          id,
          status: "ok",
          rpc: url,
          scanned: false,
          reason: `no JSON-RPC relay reachable at ${url}; contracts not identified (${(e as Error).message})`,
        });
        log(`${id}: no JSON-RPC relay at ${url}; skipping contract identification`);
      } else {
        writeSource(dir, { id, status: "missing", reason: `${url}: ${(e as Error).message}` });
        log(`${id}: ${(e as Error).message}`);
      }
    }
  }

  // The surface: product sources and fixtures, plus any test/lib contract actually deployed.
  const surface = contracts.filter((c) => c.scope === "src" || c.scope === "fixture" || identified.has(c.id));
  fs.writeFileSync(path.join(out, "abis.json"), JSON.stringify({ contracts: surface }));
}

main().catch((e) => {
  console.error(`collect-evm: ${(e as Error).message}`);
  process.exit(1);
});
