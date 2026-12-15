/**
 * The EVM contract surface: every contract a sibling repo's Foundry build
 * produced, with its functions, events and custom errors keyed by selector /
 * topic, plus what's needed to recognise its deployed code on chain.
 *
 * Contracts are identified by code, not by a maintained address table: the
 * on-chain code of an address is compared with each artifact's
 * deployedBytecode after masking the bytes the artifact itself marks as
 * variable (immutables set by the constructor, linked library addresses).
 */
import * as fs from "fs";
import * as path from "path";
import { ethers } from "ethers";

/** `system`: a Hiero built-in system contract (native Java, no bytecode), see evm.ts. */
export type ContractScope = "src" | "test" | "script" | "lib" | "fixture" | "system";

export interface AbiItem {
  /** `transfer(address,uint256)` style signature. */
  sig: string;
  /** 4-byte selector (functions, errors) or 32-byte topic0 (events), lower-case hex with 0x. */
  id: string;
  /** Functions only. */
  mutability?: string;
}

export interface ContractAbi {
  /** `<repo>:<source path>:<name>`, unique across the index. */
  id: string;
  name: string;
  repo: string;
  source: string;
  scope: ContractScope;
  /** Has runtime bytecode (false for interfaces and abstract contracts). */
  deployable: boolean;
  functions: AbiItem[];
  events: AbiItem[];
  errors: AbiItem[];
}

export interface AbiIndexFile {
  contracts: ContractAbi[];
}

interface CodeTemplate {
  contractId: string;
  code: Uint8Array;
  masks: Array<[number, number]>;
}

function hexToBytes(hex: string): Uint8Array {
  const h = hex.startsWith("0x") ? hex.slice(2) : hex;
  return Uint8Array.from(Buffer.from(h, "hex"));
}

function scopeOf(source: string): ContractScope {
  const top = source.split("/")[0];
  return top === "src" || top === "test" || top === "script" || top === "lib" ? top : "src";
}

/** Functions, events and errors of one ABI, with selectors computed by ethers. */
export function abiItems(abi: ReadonlyArray<unknown>): Pick<ContractAbi, "functions" | "events" | "errors"> {
  const out: Pick<ContractAbi, "functions" | "events" | "errors"> = { functions: [], events: [], errors: [] };
  const seen = new Set<string>();
  for (const raw of abi) {
    let frag: ethers.Fragment;
    try {
      frag = ethers.Fragment.from(raw as ethers.JsonFragment);
    } catch {
      continue;
    }
    if (frag instanceof ethers.FunctionFragment) {
      const sig = frag.format("sighash");
      if (seen.has(`f:${sig}`)) continue;
      seen.add(`f:${sig}`);
      out.functions.push({ sig, id: frag.selector, mutability: frag.stateMutability });
    } else if (frag instanceof ethers.EventFragment) {
      const sig = frag.format("sighash");
      if (seen.has(`e:${sig}`)) continue;
      seen.add(`e:${sig}`);
      out.events.push({ sig, id: frag.topicHash });
    } else if (frag instanceof ethers.ErrorFragment) {
      const sig = frag.format("sighash");
      if (seen.has(`r:${sig}`)) continue;
      seen.add(`r:${sig}`);
      out.errors.push({ sig, id: frag.selector });
    }
  }
  return out;
}

/** One Foundry `out/` tree (or a fixture `out/` tree, scoped `fixture`). */
export function readFoundryOut(
  outDir: string,
  repo: string,
  scopeOverride?: ContractScope,
): { contracts: ContractAbi[]; templates: CodeTemplate[] } {
  const contracts: ContractAbi[] = [];
  const templates: CodeTemplate[] = [];
  if (!fs.existsSync(outDir)) return { contracts, templates };
  for (const dir of fs.readdirSync(outDir, { withFileTypes: true })) {
    if (!dir.isDirectory() || !dir.name.endsWith(".sol")) continue;
    for (const file of fs.readdirSync(path.join(outDir, dir.name))) {
      if (!file.endsWith(".json")) continue;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      let art: any;
      try {
        art = JSON.parse(fs.readFileSync(path.join(outDir, dir.name, file), "utf8"));
      } catch {
        continue;
      }
      const name = file.replace(/\.json$/, "");
      const target: Record<string, string> = art.metadata?.settings?.compilationTarget ?? {};
      const source = Object.keys(target)[0] ?? dir.name;
      const scope = scopeOverride ?? scopeOf(source);
      const id = `${repo}:${source}:${name}`;
      if (contracts.some((c) => c.id === id)) continue;
      const items = abiItems(Array.isArray(art.abi) ? art.abi : []);
      const deployed: string | undefined = art.deployedBytecode?.object;
      contracts.push({ id, name, repo, source, scope, deployable: !!deployed && deployed.length > 4, ...items });
      // Unlinked placeholders (__$…$__) are not hex; they are masked below, so zero them first.
      if (deployed && deployed.length > 4) {
        const clean = deployed.replace(/__\$[0-9a-fA-F]{34}\$__/g, "0".repeat(40));
        const masks: Array<[number, number]> = [];
        for (const refs of Object.values(art.deployedBytecode?.immutableReferences ?? {}) as Array<Array<{ start: number; length: number }>>) {
          for (const r of refs) masks.push([r.start, r.length]);
        }
        for (const lib of Object.values(art.deployedBytecode?.linkReferences ?? {}) as Array<Record<string, Array<{ start: number; length: number }>>>) {
          for (const refs of Object.values(lib)) for (const r of refs) masks.push([r.start, r.length]);
        }
        templates.push({ contractId: id, code: hexToBytes(clean), masks });
      }
    }
  }
  return { contracts, templates };
}

export class AbiIndex {
  readonly contracts: ContractAbi[];
  private readonly templates: CodeTemplate[];
  private readonly byId: Map<string, ContractAbi>;

  constructor(contracts: ContractAbi[], templates: CodeTemplate[] = []) {
    this.contracts = contracts;
    this.templates = templates;
    this.byId = new Map(contracts.map((c) => [c.id, c]));
  }

  get(id: string): ContractAbi | undefined {
    return this.byId.get(id);
  }

  /** The contracts whose deployed bytecode matches `code`, ignoring immutables and link slots. */
  identify(codeHex: string): string[] {
    const code = hexToBytes(codeHex);
    if (code.length === 0) return [];
    const hits: string[] = [];
    for (const t of this.templates) {
      if (t.code.length !== code.length) continue;
      const masked = new Uint8Array(code.length);
      for (const [start, len] of t.masks) masked.fill(1, start, start + len);
      let same = true;
      for (let i = 0; i < code.length && same; i++) {
        if (!masked[i] && t.code[i] !== code[i]) same = false;
      }
      if (same) hits.push(t.contractId);
    }
    return hits;
  }

  toFile(): AbiIndexFile {
    return { contracts: this.contracts };
  }

  static fromFile(file: AbiIndexFile): AbiIndex {
    return new AbiIndex(file.contracts);
  }
}
