/**
 * The binding runtime: a test file registers its cases through `bindCases`, and each case runs once
 * per binding of its roles that the active plan holds.
 *
 *   bindCases("clpr/read-apis", (b) => {
 *     let h: { ledger: ClprEndpoint; peer: ClprEndpoint };
 *     beforeAll(async () => { h = await loadRoleHandles(b); });
 *     b.case("RA8", async () => { … h.ledger … }, CASE_TIMEOUT);
 *   });
 *
 * `bindCases` opens one `describe` per binding of the area's cases in the plan, labelled
 * `[<area>] {role=network …}`, and runs the body in it with that binding. `b.case(<ID>, …)` throws at
 * collection when the area has no such live case, and otherwise registers an `it` only where the plan
 * holds the case on this binding, titled `<ID> — <the catalog's title>`. A case the catalog pins to a
 * known defect (`status.pin`) registers as `it.fails`.
 *
 * Tests name roles, never networks, and reach a network through its role's handle (`loadHandles`, which
 * each product wraps as its `loadRoleHandles`). A handle's interface-specific part, its facet, is
 * reached only through `b.facet(role, interface)`, by a case that requires that interface on the role.
 */

import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { afterAll, describe, it } from "vitest";
import type { ValueOf } from "#catalog/capabilities.js";
import type { HandleKind, ImplementationOf } from "#catalog/handles.js";
import { getNetworkDef, type NetworkDef } from "#catalog/networks.js";
import { chainClients, type NetworkClients } from "../chains/clients.js";
import { inTouchScope } from "../network-touches.js";
import type { Identity } from "../chains/types.js";
import { resolveStateFile, type Product } from "../paths.js";
import { readGenerated } from "../state.js";
import { levelOf, parseCapability, resolveCapability, valueSatisfies, type FactSet } from "./facts.js";
import { formatHandleGap, implementationFor, isHandleKind, needsOf, roleKind } from "./handles.js";
import { readCatalog, type AreaFile, type CatalogProblem, type TestCase } from "./parse.js";
import {
  ENUMERATE,
  enumeratePlan,
  filePlan,
  groupExecutions,
  localPlan,
  PLACEHOLDER,
  PLAN_ENV,
  provisionedScenarios,
  readPlanShard,
  SHARD_ENV,
  type ActivePlan,
  type BindingGroup,
} from "./plan.js";

export { enumerating } from "./plan.js";

/** An asset symbol is uppercase letters and digits, at most 10 bytes long. */
const SYMBOL_LENGTH = 10;
const SYMBOL_STEM = /^[A-Z][A-Z0-9]{0,5}$/;

/** One run of this process: symbols are unique per run. */
const RUN_NONCE = `${process.pid}.${Date.now()}`;

const PRODUCTS: readonly Product[] = ["clpr"];

type CaseFn = () => unknown;

/** What one binding gives the test body. */
export interface Binding {
  readonly area: string;
  readonly product: string;
  /** Role → network id. Under the enumeration, every role is bound to "?". */
  readonly roles: Readonly<Record<string, string>>;
  /** `{role=network …}`. */
  readonly label: string;
  /** The bound networks joined by "-": a short name for something per binding, such as a suite label. */
  readonly tag: string;
  /** A placeholder binding, under the enumeration: no network is bound, and nothing runs. */
  readonly placeholder: boolean;
  /**
   * Register the case `ids` (one ID, or `<ID>+<ID>` for one test that discharges several) on this
   * binding: an `it` when the plan holds every one of them here, nothing otherwise. The title is the
   * first case's catalog title, its `{role}` placeholders filled with the bound networks.
   */
  case(ids: string, fn: CaseFn, timeout?: number): void;
  /**
   * Whether the binding provides a node value: on `role`'s network, or else across the bound networks,
   * an `env` value on every one of them and any other value on at least one. A placeholder binding
   * provides nothing.
   */
  provides(ref: string, role?: string): boolean;
  /** A fresh identity on `role`'s network, the same on every run, and unique to this case on this binding. */
  recipient(caseId: string, role: string): Promise<Identity>;
  /** An asset symbol `<stem><suffix>`, 10 characters, unique to this binding and this run. */
  symbol(stem: string): string;
  /**
   * `role`'s handle's facet for `iface`. Inside a case, the case must require `interface:<iface>` on the
   * role; `catalog:check` checks the same from the source.
   */
  facet<F = unknown>(role: string, iface: ValueOf<"interface">): F;
}

/** A product handle, as the runtime sees it: its network, a facet per interface it reaches, and how to release them. */
export interface RoleHandle {
  readonly network: string;
  close?(): unknown;
}

/** What a product's builder gets for one bound network. */
export interface HandleContext {
  network: string;
  def: NetworkDef;
  /** The network's facts in this plan, with the components installed on it. */
  facts: FactSet;
  clients: NetworkClients;
}

export type HandleBuilder = (ctx: HandleContext) => RoleHandle | Promise<RoleHandle>;

/** A product's builders: for each kind it builds, one per implementation catalog/handles.ts lists. */
export type HandleBuilders = { [K in HandleKind]?: { [I in ImplementationOf<K>]: HandleBuilder } };

/** How tests are registered: vitest's functions, or a spec's fakes. */
export interface Registrar {
  describe(name: string, factory: () => void): void;
  it(name: string, fn: CaseFn, timeout?: number): void;
  fails(name: string, fn: CaseFn, timeout?: number): void;
  skip(name: string, fn: CaseFn): void;
  afterAll(fn: () => unknown): void;
}

export interface RuntimeDeps {
  registrar: Registrar;
  areas: readonly AreaFile[];
  problems: readonly CatalogProblem[];
  plan(product: string): ActivePlan;
  /** On CI, a file with nothing to run fails rather than skips. */
  ci: boolean;
  nonce: string;
}

/** A catalog title's `{role}` placeholders; a `${…}` one is the test's own parameter. */
const ROLE_PLACEHOLDER = /(?<!\$)\{([a-z][A-Za-z0-9-]*)\}/g;

class GroupBinding implements Binding {
  readonly area: string;
  readonly product: string;
  readonly roles: Readonly<Record<string, string>>;
  readonly label: string;
  readonly tag: string;
  readonly placeholder: boolean;
  /** How many tests this binding registered. */
  registered = 0;
  private readonly key: string;
  private readonly cases: ReadonlyMap<string, TestCase>;
  private handles?: Readonly<Record<string, RoleHandle>>;
  private readonly clients = new Map<string, NetworkClients>();
  private current?: readonly TestCase[];
  /** The cases `case` has been called with so far, planned here or not. */
  private readonly called = new Set<string>();
  /** The titles of the tests registered here: unique, since the run report keys each test's record by its title. */
  private readonly titles = new Set<string>();

  constructor(
    private readonly deps: RuntimeDeps,
    private readonly file: AreaFile,
    private readonly group: BindingGroup,
    private readonly plan: ActivePlan,
  ) {
    this.area = file.area;
    this.product = file.product;
    this.roles = group.roles;
    this.key = group.key;
    this.label = `{${Object.entries(group.roles).map(([role, network]) => `${role}=${network}`).join(" ")}}`;
    this.tag = Object.values(group.roles).join("-");
    this.placeholder = plan.source === "enumerate";
    this.cases = new Map(file.cases.map((c) => [c.id, c]));
  }

  case(ids: string, fn: CaseFn, timeout?: number): void {
    const cases = ids.split("+").map((id) => {
      const c = this.cases.get(id);
      if (!c) throw new Error(`[catalog] ${id} is not a case of ${this.area} (${this.file.file})`);
      return c;
    });
    // A case runs after the cases it builds on: its test is registered after theirs, or is theirs too (`A+B`).
    for (const c of cases) {
      const ahead = (c.buildsOn ?? []).filter((id) => this.group.cases.has(id) && !this.called.has(id) && !cases.some((x) => x.id === id));
      if (ahead.length > 0) throw new Error(`[catalog] ${c.id} builds on ${ahead.join(", ")}: register its test after theirs (${this.file.file})`);
    }
    cases.forEach((c) => this.called.add(c.id));
    if (!cases.every((c) => this.group.cases.has(c.id))) return;
    const title = `${ids} — ${this.render(cases[0].title)}`;
    if (this.titles.has(title)) throw new Error(`[catalog] ${ids} registers a second test titled "${title}" on ${this.label} (${this.file.file})`);
    this.titles.add(title);
    const run = async () => {
      this.current = cases;
      try {
        return await inTouchScope({ area: this.area, roles: this.roles, title }, fn);
      } finally {
        this.current = undefined;
      }
    };
    const register = cases.some((c) => c.status.pin) ? this.deps.registrar.fails : this.deps.registrar.it;
    register(title, run, timeout);
    this.registered += 1;
  }

  provides(ref: string, role?: string): boolean {
    const level = levelOf(ref);
    if (level !== "node") throw new Error(`[catalog] b.provides answers node values, and ${ref} is ${level}-level`);
    if (this.placeholder) return false;
    const holds = (network: string) => resolveCapability(this.factsOf(network), ref) === "provided";
    if (role !== undefined) return holds(this.network(role));
    const bound = [...new Set(Object.values(this.roles))].map(holds);
    return parseCapability(ref).axis === "env" ? bound.every(Boolean) : bound.some(Boolean);
  }

  async recipient(caseId: string, role: string): Promise<Identity> {
    if (!this.cases.has(caseId)) throw new Error(`[catalog] b.recipient: ${caseId} is not a case of ${this.area}`);
    const network = this.network(role);
    let clients = this.clients.get(network);
    if (!clients) {
      clients = chainClients(network);
      this.clients.set(network, clients);
    }
    const client = clients.evm ?? clients.hapi;
    if (!client) throw new Error(`[catalog] b.recipient: ${network} has no chain client`);
    return client.newIdentity(`${this.product}:${caseId}@${this.key}`);
  }

  symbol(stem: string): string {
    if (!SYMBOL_STEM.test(stem)) {
      throw new Error(`[catalog] b.symbol: "${stem}" must be an uppercase letter, then up to 5 uppercase letters or digits`);
    }
    const digest = createHash("sha256").update(`${this.area}|${this.key}|${stem}|${this.deps.nonce}`).digest("hex");
    const suffix = BigInt(`0x${digest}`).toString(36).toUpperCase().padStart(SYMBOL_LENGTH, "0");
    return stem + suffix.slice(0, SYMBOL_LENGTH - stem.length);
  }

  facet<F = unknown>(role: string, iface: ValueOf<"interface">): F {
    const network = this.network(role);
    if (!this.handles) throw new Error(`[catalog] b.facet("${role}", "${iface}"): load the binding's handles first (in beforeAll)`);
    for (const c of this.current ?? []) {
      const required = (c.roles[role]?.requires ?? []).some((ref) => {
        const { axis, value } = parseCapability(ref);
        return axis === "interface" && valueSatisfies(iface, value);
      });
      if (!required) throw new Error(`[catalog] ${c.id} reaches ${role}'s ${iface} facet, but doesn't require interface:${iface} on ${role}`);
    }
    const facet = (this.handles[role] as unknown as Record<string, unknown>)[iface];
    if (facet === undefined) throw new Error(`[catalog] ${role} on ${network} has no ${iface} facet`);
    return facet as F;
  }

  /** The handle kind of `role`: the role value it requires in the first of the binding's cases that has it. */
  kindOf(role: string): string | undefined {
    for (const id of this.group.cases.keys()) {
      const requires = this.cases.get(id)?.roles[role]?.requires;
      if (requires) return roleKind(requires);
    }
    return undefined;
  }

  factsOf(network: string): FactSet {
    return this.plan.factsOf(network);
  }

  attach(handles: Readonly<Record<string, RoleHandle>>): void {
    this.handles = handles;
  }

  /** Release the handles and the clients the binding opened. */
  async close(): Promise<void> {
    for (const handle of Object.values(this.handles ?? {})) await handle.close?.();
    for (const clients of this.clients.values()) clients.hapi?.close();
  }

  network(role: string): string {
    const network = this.roles[role];
    if (network === undefined) throw new Error(`[catalog] ${role} is not a role of the binding ${this.label}`);
    if (network === PLACEHOLDER) throw new Error(`[catalog] ${role} is bound to no network under ${PLAN_ENV}=${ENUMERATE}: nothing runs here`);
    return network;
  }

  private render(title: string): string {
    if (this.placeholder) return title;
    return title.replace(ROLE_PLACEHOLDER, (whole, role: string) => this.roles[role] ?? whole);
  }
}

/** `bindCases`, over the registrar, catalog and plan it is given. */
export function bindCasesWith(deps: RuntimeDeps, area: string, body: (b: Binding) => void): void {
  const file = deps.areas.find((a) => a.area === area);
  if (!file) throw new Error(`[catalog] ${area} is not an area of the test catalog (docs/test-catalog/)`);
  const problems = deps.problems.filter((p) => p.file === file.file);
  if (problems.length > 0) {
    throw new Error(`[catalog] ${file.file} has problems:\n  ${problems.map((p) => `${p.file}:${p.line} ${p.message}`).join("\n  ")}`);
  }
  const plan = deps.plan(file.product);
  const groups = groupExecutions(file, plan.executions(file));
  const nothingToRun = (why: string) => {
    if (deps.ci) throw new Error(`[catalog] ${area}: ${why}`);
    deps.registrar.skip(why, () => undefined);
  };
  if (groups.length === 0) {
    deps.registrar.describe(`[${area}]`, () => nothingToRun(`the ${plan.source} plan holds none of its cases`));
    return;
  }
  const bindings = groups.map((group) => new GroupBinding(deps, file, group, plan));
  bindings.forEach((b, i) => {
    deps.registrar.describe(`[${area}] ${b.label}`, () => {
      deps.registrar.afterAll(() => b.close());
      body(b);
      if (b.registered === 0) deps.registrar.skip(`nothing this file registers is planned on ${b.label}`, () => undefined);
      const last = i === bindings.length - 1;
      if (last && deps.ci && bindings.every((x) => x.registered === 0)) {
        throw new Error(`[catalog] ${area}: the ${plan.source} plan holds none of the cases this file registers`);
      }
    });
  });
}

/** The setup command for a product's environment. */
const setupCommand = (product: string) => `npm run ${product}:setup`;


/** The plan this run takes, for `product`'s cases: E2E_PLAN, or else the local plan. */
export function activePlan(product: string, env: NodeJS.ProcessEnv = process.env): ActivePlan {
  const planned = env[PLAN_ENV];
  if (planned === ENUMERATE) return enumeratePlan();
  if (planned) return filePlan(readPlanShard(path.resolve(planned), env[SHARD_ENV] || undefined));
  if (!(PRODUCTS as readonly string[]).includes(product)) throw new Error(`[catalog] no runtime state for product "${product}"`);
  const file = resolveStateFile(product as Product);
  if (!fs.existsSync(file) || fs.statSync(file).size === 0) {
    throw new Error(
      `[catalog] the ${product} runtime state is missing at ${file}, so no environment is provisioned. ` +
        `Run setup first: ${setupCommand(product)}`,
    );
  }
  const record = readGenerated(file).provisioned;
  if (!record) {
    throw new Error(
      `[catalog] ${file} doesn't record what setup provisioned. Re-run setup (${setupCommand(product)}), ` +
        `which records it, or record the scenarios that are up: ` +
        `node_modules/.bin/tsx ${product}/scripts/plan.ts record-provisioned --state-file ${file} --scenarios <ids>`,
    );
  }
  return localPlan(provisionedScenarios(record, product));
}

let catalog: ReturnType<typeof readCatalog> | undefined;

const VITEST: Registrar = {
  describe: (name, factory) => describe(name, factory),
  it: (name, fn, timeout) => it(name, fn, timeout),
  fails: (name, fn, timeout) => it.fails(name, fn, timeout),
  skip: (name, fn) => it.skip(name, fn),
  afterAll: (fn) => afterAll(fn),
};

/** Register the area's cases on every binding the active plan holds for them (see the file comment). */
export function bindCases(area: string, body: (b: Binding) => void): void {
  catalog ??= readCatalog();
  bindCasesWith(
    {
      registrar: VITEST,
      areas: catalog.areas,
      problems: catalog.problems,
      plan: (product) => activePlan(product),
      ci: Boolean(process.env.CI),
      nonce: RUN_NONCE,
    },
    area,
    body,
  );
}

/**
 * Build a handle for each of the binding's roles, attach them to it for `b.facet`, and return them.
 * Each role's handle is built by the product's builder for the first implementation of its kind
 * (catalog/handles.ts) that the bound network fits. The binding releases them after its last case.
 */
export async function loadHandles<T = Record<string, RoleHandle>>(b: Binding, builders: HandleBuilders): Promise<T> {
  if (!(b instanceof GroupBinding)) throw new Error("[catalog] loadHandles takes the binding bindCases gives the test body");
  const handles: Record<string, RoleHandle> = {};
  for (const role of Object.keys(b.roles)) {
    const network = b.network(role);
    const kind = b.kindOf(role);
    if (!isHandleKind(kind)) {
      throw new Error(`[catalog] ${role}: its role value (${kind ?? "none"}) has no handle implementations in catalog/handles.ts`);
    }
    const facts = b.factsOf(network);
    const implementation = implementationFor(kind, facts);
    if (implementation === undefined) {
      throw new Error(`[catalog] ${formatHandleGap({ role, network, kind, needs: needsOf(kind) })}`);
    }
    const build = (builders[kind] as Record<string, HandleBuilder> | undefined)?.[implementation];
    if (!build) throw new Error(`[catalog] ${role}: this product builds no ${kind} handle for the ${implementation} implementation`);
    const handle = await build({ network, def: getNetworkDef(network), facts, clients: chainClients(network) });
    if (handle.network !== network) throw new Error(`[catalog] ${role}: the ${kind} builder returned a handle for ${handle.network}, not ${network}`);
    handles[role] = handle;
  }
  b.attach(handles);
  return handles as T;
}
