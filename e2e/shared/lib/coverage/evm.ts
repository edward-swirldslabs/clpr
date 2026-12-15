/**
 * EVM contract coverage: which functions were called, which events were
 * emitted and which custom errors were raised, per contract, against the ABI
 * of every contract the run's Foundry builds produced.
 *
 * Sources:
 *   - Besu / Ethereum: the chain scan from collect-evm.ts (mined transactions,
 *     receipt logs, revert data replayed at the parent block);
 *   - Hiero: EthereumTransaction and child contractCall units from the node's
 *     block stream (the bundle dispatches included);
 *   - client-calls.jsonl, when present: eth_call / eth_estimateGas the tests
 *     made, which is the only place view functions and pre-flight reverts show.
 *
 * Calls are credited to the contract the address was identified as by code.
 * A selector that contract doesn't declare is credited to the contract in the
 * same repo that does (ClprService delegatecalls into its logic modules).
 * The CLPR system contracts built into a Hiero node (HIERO_SYSTEM_CONTRACTS) are
 * native Java, with no bytecode to identify: calls to their addresses on a Hiero
 * network are credited to the named system contract. Hiero's own system contracts
 * (HTS and the rest) are out of scope and not reported. Calls to any other address
 * with no identity (code from an unbuilt repo) are not credited to any
 * contract: they are listed per network as `<address> <signature>`, the
 * signature looked up across all ABIs.
 */
import * as fs from "fs";
import * as path from "path";
import * as zlib from "zlib";
import { ethers } from "ethers";
import type { Attributor } from "./attribute.js";
import { HIERO_CLPR_SEND_MESSAGE_ABI } from "../abis.js";
import { abiItems, type AbiIndexFile, type ContractAbi } from "./abi-index.js";
import type { TxUnit, UnitStream } from "./blocks.js";
import { type Schema, T } from "./proto-schema.js";
import { addHit, type Hits } from "./model.js";
import { asBytes, asList, asMessage, asNumber, decodeMessage, type Decoded } from "./wire-decode.js";

export interface EvmContractCoverage {
  /** Where the contract was seen, by network id (counted in `byOrigin` of every hit too). */
  networks: string[];
  addresses: string[];
  /** Creations observed in this run. */
  deployed: number;
  /** signature -> hits; `byOrigin` is keyed by network id. `reverted` counts mined failures. */
  functions: Record<string, Hits & { reverted?: number }>;
  events: Record<string, Hits>;
  errors: Record<string, Hits>;
  /** Calls answered from client records only (eth_call / eth_estimateGas), per signature. */
  simulated?: Record<string, { ok: number; reverted: number }>;
}

export interface EvmNetworkSummary {
  scanned: boolean;
  transactions: number;
  failed: number;
  creations: number;
  /** Calls whose selector no indexed contract declares. */
  unknownSelectors: Record<string, number>;
  /** Calls and events at addresses whose code matched no artifact: `<address> <signature>` -> count. */
  unidentified: Record<string, number>;
  /** Hiero: calls made from inside a contract, read from the node's traces (not counted in `transactions`). */
  internalCalls?: number;
  /** Hiero: logs read from the node's traces. */
  tracedLogs?: number;
}

export interface EvmCoverage {
  surface: ContractAbi[];
  contracts: Record<string, EvmContractCoverage>;
  networks: Record<string, EvmNetworkSummary>;
}

const BUILTIN_ERRORS: Record<string, string> = {
  "0x08c379a0": "Error(string)",
  "0x4e487b71": "Panic(uint256)",
};

interface Resolved {
  /** Absent when the target has no identity: the signature is only a lookup. */
  contract?: string;
  sig: string;
}

class Resolver {
  private readonly byId = new Map<string, ContractAbi>();
  private readonly fns = new Map<string, ContractAbi[]>();
  private readonly evs = new Map<string, ContractAbi[]>();
  private readonly errs = new Map<string, ContractAbi[]>();

  /** `deployed`: contracts identified on some network in this run. */
  constructor(
    surface: ContractAbi[],
    private readonly deployed: ReadonlySet<string> = new Set(),
  ) {
    for (const c of surface) {
      this.byId.set(c.id, c);
      for (const f of c.functions) (this.fns.get(f.id) ?? this.fns.set(f.id, []).get(f.id)!).push(c);
      for (const e of c.events) (this.evs.get(e.id) ?? this.evs.set(e.id, []).get(e.id)!).push(c);
      for (const r of c.errors) (this.errs.get(r.id) ?? this.errs.set(r.id, []).get(r.id)!).push(c);
    }
  }

  private pick(
    kind: "functions" | "events" | "errors",
    id: string,
    targets: string[],
  ): Resolved | undefined {
    const pool = (kind === "functions" ? this.fns : kind === "events" ? this.evs : this.errs).get(id) ?? [];
    const sigOf = (c: ContractAbi) => c[kind].find((x) => x.id === id)!.sig;
    // 1. the identified contract itself; 2. a contract from the same repo (a delegatecall module),
    // preferring what this run deployed, then anything with code (never an interface).
    for (const t of targets) {
      const c = pool.find((p) => p.id === t);
      if (c) return { contract: c.id, sig: sigOf(c) };
    }
    const rank = (p: ContractAbi) => (this.deployed.has(p.id) ? 0 : p.deployable ? 1 : 2);
    const ranked = [...pool].sort((a, b) => rank(a) - rank(b));
    const repos = new Set(targets.map((t) => this.byId.get(t)?.repo).filter(Boolean));
    const sameRepo = ranked.find((p) => repos.has(p.repo));
    if (sameRepo) return { contract: sameRepo.id, sig: sigOf(sameRepo) };
    return ranked[0] ? { sig: sigOf(ranked[0]) } : undefined;
  }

  fn(selector: string, targets: string[]) {
    return this.pick("functions", selector.toLowerCase(), targets);
  }
  event(topic: string, targets: string[]) {
    return this.pick("events", topic.toLowerCase(), targets);
  }
  error(selector: string, targets: string[]) {
    return this.pick("errors", selector.toLowerCase(), targets);
  }
}

interface TxRecord {
  block: number;
  time: number;
  to: string | null;
  input: string;
  status: number;
  contractAddress?: string;
  logs: Array<{ address: string; topics: string[]; data: string }>;
  revertData?: string;
}

interface ClientCall {
  network: string;
  method: string;
  to?: string;
  selector?: string;
  ok: boolean;
  revert?: string;
  ms: number;
}

function readJsonl<X>(file: string, gz = false): X[] {
  if (!fs.existsSync(file)) return [];
  const raw = fs.readFileSync(file);
  const text = gz ? zlib.gunzipSync(raw).toString("utf8") : raw.toString("utf8");
  const out: X[] = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line) as X);
    } catch {
      // torn line
    }
  }
  return out;
}

function longZero(id: { shard: number; realm: number; num: number }): string {
  return `0x${id.shard.toString(16).padStart(8, "0")}${id.realm.toString(16).padStart(16, "0")}${id.num.toString(16).padStart(16, "0")}`;
}

/** A Hiero child whose parent was rolled back reports REVERTED_SUCCESS: the call itself worked. */
const HIERO_OK = new Set(["SUCCESS", "REVERTED_SUCCESS"]);

export interface HieroEvmCall {
  /** Lower-case EVM address; null for a creation. */
  to: string | null;
  input: string;
  reverted: boolean;
  ms: number;
  /** Revert data from the call's trace (`revert_reason`), when it reverted with some. */
  revert?: string;
  /** 0 for the transaction's own call; deeper for calls made from inside a contract (from a trace). */
  depth: number;
}

export interface HieroEvmLog {
  address: string;
  topics: string[];
  data: string;
  ms: number;
}

/** EVM address of a ContractID: its EVM alias when it has one, else the long-zero form. */
function contractAddress(cid: ReturnType<typeof asMessage>): string | undefined {
  if (!cid) return undefined;
  const evm = asBytes(cid.evm_address);
  if (evm && evm.length === 20) return ethers.hexlify(evm);
  return longZero({ shard: asNumber(cid.shardNum) ?? 0, realm: asNumber(cid.realmNum) ?? 0, num: asNumber(cid.contractNum) ?? 0 });
}

/** The EvmTraceData of a unit's trace items (the node writes one per traced transaction). */
function evmTraces(u: TxUnit): Decoded[] {
  return (u.traces ?? []).flatMap((t) => {
    const e = asMessage(t.evm_trace_data);
    return e ? [e] : [];
  });
}

const CREATE_ACTION = 2;

/**
 * EVM calls in a Hiero node's block stream. A transaction the node traced
 * (`trace_data.evm_trace_data.contract_actions`) gives every call it made, at
 * every depth: the send-message wrapper's call into the CLPR system contract,
 * an app's token transfers, each with its revert data. An untraced one gives
 * only its own call, from the EthereumTransaction / contractCall body.
 */
export function hieroEvmCalls(stream: UnitStream): HieroEvmCall[] {
  const out: HieroEvmCall[] = [];
  for (const u of stream.units) {
    const ms = u.time?.ms;
    if (ms === undefined) continue;
    const reverted = !HIERO_OK.has(u.status ?? "");
    const actions = evmTraces(u).flatMap((e) => asList(e.contract_actions).flatMap((a) => (asMessage(a) ? [asMessage(a)!] : [])));
    if (actions.length && (u.arm === "ethereumTransaction" || u.arm === "contractCall" || u.arm === "contractCreateInstance")) {
      for (const a of actions) {
        const depth = asNumber(a.call_depth) ?? 0;
        if (asNumber(a.call_type) === CREATE_ACTION) {
          out.push({ to: null, input: "0x", reverted, ms, depth });
          continue;
        }
        const target = asBytes(a.targeted_address);
        const to = contractAddress(asMessage(a.recipient_contract)) ?? (target && target.length === 20 ? ethers.hexlify(target) : undefined);
        if (!to) continue; // a plain value transfer to an account
        const revert = asBytes(a.revert_reason);
        out.push({
          to: to.toLowerCase(),
          input: ethers.hexlify(asBytes(a.input) ?? new Uint8Array()),
          reverted: !!revert || "error" in a || (depth === 0 && reverted),
          revert: revert && revert.length >= 4 ? ethers.hexlify(revert) : undefined,
          ms,
          depth,
        });
      }
      continue;
    }
    if (u.arm === "ethereumTransaction") {
      const raw = asBytes(asMessage(u.body?.ethereumTransaction)?.ethereum_data);
      if (!raw) continue;
      try {
        const tx = ethers.Transaction.from(ethers.hexlify(raw));
        out.push({ to: tx.to ? tx.to.toLowerCase() : null, input: tx.data, reverted, ms, depth: 0 });
      } catch {
        // Not a decodable signed transaction (e.g. call data held in a file).
      }
    } else if (u.arm === "contractCall") {
      const call = asMessage(u.body?.contractCall);
      const to = contractAddress(asMessage(call?.contractID));
      const params = asBytes(call?.functionParameters);
      if (!to || !params) continue;
      out.push({ to: to.toLowerCase(), input: ethers.hexlify(params), reverted, ms, depth: 0 });
    }
  }
  return out;
}

/** EVM logs from the node's traces (`evm_trace_data.logs`). */
export function hieroEvmLogs(stream: UnitStream): HieroEvmLog[] {
  const out: HieroEvmLog[] = [];
  for (const u of stream.units) {
    const ms = u.time?.ms;
    if (ms === undefined) continue;
    for (const e of evmTraces(u)) {
      for (const raw of asList(e.logs)) {
        const log = asMessage(raw);
        const address = contractAddress(asMessage(log?.contract_id));
        if (!log || !address) continue;
        out.push({
          address: address.toLowerCase(),
          // EvmTransactionLog stores topics with minimal bytes (no leading zeros): left-pad to 32.
          topics: asList(log.topics).flatMap((t) => (asBytes(t) ? [ethers.zeroPadValue(asBytes(t)!, 32)] : [])),
          data: ethers.hexlify(asBytes(log.data) ?? new Uint8Array()),
          ms,
        });
      }
    }
  }
  return out;
}

/**
 * The CLPR system contracts built into a Hiero node (hedera-smart-contract-service-impl):
 * Java, with no bytecode and no account record, so `eth_getCode` returns nothing for them.
 * `abi` names the artifacts (by contract name) their functions are taken from; the CLPR
 * system contract's `sendMessage` has no artifact and is added by hand. This applies only
 * to a Hiero network with EVM traffic.
 */
export const HIERO_SYSTEM_CONTRACTS: ReadonlyArray<{ num: number; name: string; abi: string[]; extra?: string[] }> = [
  { num: 0x16e, name: "CLPR system contract (Hiero TSS verifier)", abi: ["IClprVerifier"], extra: HIERO_CLPR_SEND_MESSAGE_ABI },
  { num: 0x16f, name: "Besu QBFT verifier", abi: ["IClprVerifier"] },
  { num: 0x171, name: "Ethereum sync-committee verifier", abi: ["IClprVerifier"] },
];

/**
 * Hiero's own system contracts (HTS at 0x167 and 0x16c, exchange rate, PRNG, account and
 * schedule services): out of scope, so calls to them are neither credited nor listed as
 * unidentified.
 */
const HIERO_NATIVE_SYSTEM_CONTRACTS: ReadonlySet<number> = new Set([0x167, 0x168, 0x169, 0x16a, 0x16b, 0x16c]);

const SYSTEM_PREFIX = "hiero-system:";

function systemAddress(num: number): string {
  return `0x${num.toString(16).padStart(40, "0")}`;
}

/** Surface entries for the system contracts, their functions borrowed from the named artifacts. */
function systemContractSurface(surface: readonly ContractAbi[]): ContractAbi[] {
  return HIERO_SYSTEM_CONTRACTS.map((sc) => {
    const from = sc.abi.map((n) => surface.find((c) => c.name === n)).filter((c): c is ContractAbi => !!c);
    const extra = sc.extra ? abiItems(sc.extra.map((f) => JSON.parse(ethers.Fragment.from(f).format("json")))) : undefined;
    const merge = <K extends "functions" | "events" | "errors">(k: K) => {
      const seen = new Map<string, ContractAbi[K][number]>();
      for (const c of [...from, ...(extra ? [extra as Pick<ContractAbi, K>] : [])]) for (const x of c[k]) seen.set(x.id, x);
      return [...seen.values()] as ContractAbi[K];
    };
    const address = systemAddress(sc.num);
    return {
      id: `${SYSTEM_PREFIX}${address}`,
      name: sc.name,
      // One repo label per system contract, so the same-repo fallback never crosses between them.
      repo: `hiero (system contract 0x${sc.num.toString(16)})`,
      source: `0x${sc.num.toString(16)}`,
      scope: "system",
      deployable: true,
      functions: merge("functions"),
      events: merge("events"),
      errors: merge("errors"),
    };
  });
}

/**
 * Long-zero address -> EVM alias of every contract account the stream updated.
 * A contract deployed by an EthereumTransaction is called (and identified by
 * code) at its CREATE address, while traces and child calls name it by
 * contract number; the ACCOUNTS state changes record both.
 */
export function contractAliases(schema: Schema, stream: UnitStream): Map<string, string> {
  const out = new Map<string, string>();
  const accounts = schema.enumValues(T.stateIdentifier).STATE_ID_ACCOUNTS;
  if (accounts === undefined || !schema.hasType(T.mapChangeValue)) return out;
  const valueType = schema.type(T.mapChangeValue);
  for (const u of stream.units) {
    for (const sc of u.stateChanges) {
      for (const raw of asList(sc.state_changes)) {
        const change = asMessage(raw);
        if (!change || asNumber(change.state_id) !== accounts) continue;
        const value = asMessage(change.map_update)?.value;
        let decoded: Decoded | undefined;
        try {
          decoded = value instanceof Uint8Array ? decodeMessage(valueType, value) : asMessage(value);
        } catch {
          continue;
        }
        const account = asMessage(decoded?.account_value);
        const alias = asBytes(account?.alias);
        const id = asMessage(account?.account_id);
        if (!account?.smart_contract || !alias || alias.length !== 20 || !id) continue;
        const num = asNumber(id.accountNum);
        if (num === undefined) continue;
        out.set(longZero({ shard: asNumber(id.shardNum) ?? 0, realm: asNumber(id.realmNum) ?? 0, num }), ethers.hexlify(alias));
      }
    }
  }
  return out;
}

export interface EvmInputs {
  inputsDir: string;
  /** Hiero sources' unit streams, by network id, for EthereumTransaction / contractCall units. */
  hiero: Record<string, UnitStream>;
  /** Hiero networks' long-zero -> alias maps (contractAliases), to match traces to identified code. */
  aliases?: Record<string, Map<string, string>>;
}

export function analyzeEvm(inputs: EvmInputs, attributor: Attributor): EvmCoverage | undefined {
  const abisFile = path.join(inputs.inputsDir, "abis.json");
  if (!fs.existsSync(abisFile)) return undefined;
  const surface = (JSON.parse(fs.readFileSync(abisFile, "utf8")) as AbiIndexFile).contracts;
  const networkDirs = fs
    .readdirSync(inputs.inputsDir, { withFileTypes: true })
    .filter((d) => d.isDirectory() && d.name.startsWith("evm-"))
    .map((d) => d.name);
  const identities = new Map<string, Record<string, string[]>>();
  const deployed = new Set<string>();
  for (const dirName of networkDirs) {
    const file = path.join(inputs.inputsDir, dirName, "contracts.json");
    const ids: Record<string, string[]> = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : {};
    identities.set(dirName.slice(4), ids);
    for (const list of Object.values(ids)) list.forEach((c) => deployed.add(c));
  }
  // Hiero networks whose node has EVM traffic: system contracts apply there.
  const evmHiero = new Set(Object.entries(inputs.hiero).filter(([, st]) => hieroEvmCalls(st).length).map(([n]) => n));
  const system = evmHiero.size ? systemContractSurface(surface) : [];
  surface.push(...system);
  const systemByAddress = new Map(system.map((c) => [c.id.slice(SYSTEM_PREFIX.length), c.id]));
  const outOfScope = new Set([...HIERO_NATIVE_SYSTEM_CONTRACTS].map(systemAddress));
  /** A call or log at one of Hiero's own system contracts on a Hiero network: not reported. */
  const ignored = (network: string, address: string | null | undefined) =>
    !!address && evmHiero.has(network) && outOfScope.has(address.toLowerCase());
  const resolver = new Resolver(surface, deployed);
  const cov: EvmCoverage = { surface, contracts: {}, networks: {} };
  /** Contract ids at `address` on `network`: its code identity, else a system contract on a Hiero network. */
  const targetsFor = (network: string, address: string | null | undefined): string[] => {
    if (!address) return [];
    const a = address.toLowerCase();
    const known = identities.get(network) ?? {};
    const alias = inputs.aliases?.[network]?.get(a);
    const ids = (known[a] ?? (alias ? known[alias] : undefined) ?? []).filter((x) => !x.startsWith("("));
    if (ids.length) return ids;
    const sys = evmHiero.has(network) ? systemByAddress.get(a) : undefined;
    return sys ? [sys] : [];
  };

  const contract = (id: string) =>
    (cov.contracts[id] ??= { networks: [], addresses: [], deployed: 0, functions: {}, events: {}, errors: {} });
  const touch = (id: string, network: string, address?: string) => {
    const c = contract(id);
    if (!c.networks.includes(network)) c.networks.push(network);
    if (address && !c.addresses.includes(address)) c.addresses.push(address);
    return c;
  };

  for (const dirName of networkDirs) {
    const dir = path.join(inputs.inputsDir, dirName);
    const network = dirName.slice(4);
    const targetsOf = (address: string | null | undefined) => targetsFor(network, address);
    const summary: EvmNetworkSummary = {
      scanned: fs.existsSync(path.join(dir, "txs.jsonl.gz")),
      transactions: 0,
      failed: 0,
      creations: 0,
      unknownSelectors: {},
      unidentified: {},
    };
    cov.networks[network] = summary;

    const creditCall = (to: string | null | undefined, input: string, reverted: boolean, ms: number, revert?: string) => {
      if (!input || input.length < 10 || ignored(network, to)) return;
      const { phase, suite } = attributor.attribute(ms);
      const targets = targetsOf(to);
      const sys = targets.find((t) => t.startsWith(SYSTEM_PREFIX));
      // A system contract's functions may be missing from the borrowed ABI: credit it anyway.
      const r = resolver.fn(input.slice(0, 10), targets) ?? (sys ? { sig: input.slice(0, 10).toLowerCase() } : undefined);
      if (!r) {
        summary.unknownSelectors[input.slice(0, 10)] = (summary.unknownSelectors[input.slice(0, 10)] ?? 0) + 1;
        return;
      }
      const owner = r.contract ?? sys;
      if (!owner) {
        const key = `${to ?? "(create)"} ${r.sig}`;
        summary.unidentified[key] = (summary.unidentified[key] ?? 0) + 1;
        return;
      }
      const c = touch(owner, network, to?.toLowerCase());
      const h = (c.functions[r.sig] ??= { total: 0 });
      addHit(h, phase, suite, network);
      if (reverted) h.reverted = (h.reverted ?? 0) + 1;
      if (revert && revert.length >= 10) {
        const sel = revert.slice(0, 10).toLowerCase();
        const builtin = BUILTIN_ERRORS[sel];
        const e = builtin ? { contract: owner, sig: builtin } : resolver.error(sel, targets.length ? targets : [owner]);
        if (e?.contract) addHit((touch(e.contract, network).errors[e.sig] ??= { total: 0 }), phase, suite, network);
      }
    };

    // EVM chain scan (Besu, Ethereum).
    for (const t of readJsonl<TxRecord>(path.join(dir, "txs.jsonl.gz"), true)) {
      summary.transactions++;
      const ms = t.time * 1000;
      if (t.status === 0) summary.failed++;
      if (!t.to) {
        summary.creations++;
        for (const id of targetsOf(t.contractAddress)) touch(id, network, t.contractAddress!.toLowerCase()).deployed++;
      } else {
        creditCall(t.to, t.input, t.status === 0, ms, t.revertData);
      }
      const { phase, suite } = attributor.attribute(ms);
      for (const log of t.logs) {
        const topic = log.topics[0];
        if (!topic) continue;
        const ev = resolver.event(topic, targetsOf(log.address));
        if (ev?.contract) {
          addHit((touch(ev.contract, network, log.address.toLowerCase()).events[ev.sig] ??= { total: 0 }), phase, suite, network);
        } else if (ev) {
          const key = `${log.address.toLowerCase()} ${ev.sig}`;
          summary.unidentified[key] = (summary.unidentified[key] ?? 0) + 1;
        }
      }
    }

    // Hiero: EVM calls and logs are in the node's block stream (with traces, at every call depth).
    const stream = inputs.hiero[network];
    for (const call of stream ? hieroEvmCalls(stream) : []) {
      if (call.depth === 0) {
        summary.transactions++;
        if (call.reverted) summary.failed++;
      } else {
        summary.internalCalls = (summary.internalCalls ?? 0) + 1;
      }
      if (!call.to) summary.creations++;
      else creditCall(call.to, call.input, call.reverted, call.ms, call.revert);
    }
    for (const log of stream ? hieroEvmLogs(stream) : []) {
      const topic = log.topics[0];
      if (!topic || ignored(network, log.address)) continue;
      summary.tracedLogs = (summary.tracedLogs ?? 0) + 1;
      const { phase, suite } = attributor.attribute(log.ms);
      const ev = resolver.event(topic, targetsOf(log.address));
      if (ev?.contract) {
        addHit((touch(ev.contract, network, log.address).events[ev.sig] ??= { total: 0 }), phase, suite, network);
      } else if (ev) {
        const key = `${log.address} ${ev.sig}`;
        summary.unidentified[key] = (summary.unidentified[key] ?? 0) + 1;
      }
    }
  }

  // Client-side records: view calls and pre-flight reverts that never reach a block.
  for (const call of readJsonl<ClientCall>(path.join(inputs.inputsDir, "client-calls.jsonl"))) {
    if (!call.selector || call.method === "eth_sendRawTransaction" || ignored(call.network, call.to)) continue;
    const targets = targetsFor(call.network, call.to);
    const sys = targets.find((t) => t.startsWith(SYSTEM_PREFIX));
    const found = resolver.fn(call.selector, targets) ?? (sys ? { sig: call.selector } : undefined);
    const r = found && !found.contract && sys ? { ...found, contract: sys } : found;
    const summary = cov.networks[call.network];
    if (!r?.contract) {
      // Same bookkeeping as a chain call: never dropped, only not credited to a guessed contract.
      if (summary) {
        const key = r ? `${call.to ?? "(create)"} ${r.sig}` : call.selector;
        const into = r ? summary.unidentified : summary.unknownSelectors;
        into[key] = (into[key] ?? 0) + 1;
      }
      continue;
    }
    const c = touch(r.contract, call.network, call.to?.toLowerCase());
    const s = ((c.simulated ??= {})[r.sig] ??= { ok: 0, reverted: 0 });
    if (call.ok) s.ok++;
    else s.reverted++;
    if (!call.ok && call.revert && call.revert.length >= 10) {
      const sel = call.revert.slice(0, 10).toLowerCase();
      const builtin = BUILTIN_ERRORS[sel];
      const e = builtin ? { contract: r.contract, sig: builtin } : resolver.error(sel, targets.length ? targets : [r.contract]);
      const { phase, suite } = attributor.attribute(call.ms);
      if (e?.contract) addHit((touch(e.contract, call.network).errors[e.sig] ??= { total: 0 }), phase, suite, call.network);
    }
  }
  // A system contract called with a selector its borrowed ABI lacks: add it, so the totals count it.
  for (const sc of system) {
    const c = cov.contracts[sc.id];
    if (!c) continue;
    const known = new Set(sc.functions.map((f) => f.sig));
    for (const sig of new Set([...Object.keys(c.functions), ...Object.keys(c.simulated ?? {})])) {
      if (!known.has(sig)) sc.functions.push({ sig, id: /^0x[0-9a-f]{8}$/.test(sig) ? sig : ethers.id(sig).slice(0, 10) });
    }
  }
  return cov;
}
