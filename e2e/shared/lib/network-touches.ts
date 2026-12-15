/**
 * Which networks each test reached while it ran, so the run report can say which networks every suite
 * exercised, test by test (.github/scripts/generate-report.ts).
 *
 * While a bound case runs (shared/lib/catalog/runtime.ts runs it in a scope), the test process records:
 *   - every HTTP and gRPC request it makes, from any code it loaded (other repos' libraries included):
 *     fetch, node:http(s) and node:http2, matched to a network by its endpoint (network-endpoints.ts);
 *   - every yahcli and kubectl command it starts, matched to a network by yahcli's `-n` or the pods and
 *     services kubectl names;
 *   - what it does to host processes and files (`recordNetworkTouch`).
 * A request or a command that reaches no network is recorded as outside any network, never dropped.
 * Traffic a relay makes on its own is not the test's, and is not recorded.
 *
 * One JSON line per test, network and kind, to $E2E_RUN_DIR/tests/network-touches.jsonl. Nothing is
 * recorded outside a case, or with E2E_RUN_DIR unset. The file exists from the moment the recorder installs,
 * so the report tells a run whose tests reached nothing from a harness that records nothing.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import diagnostics from "node:diagnostics_channel";
import * as fs from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import type { Socket } from "node:net";
import * as path from "node:path";
import { promisify } from "node:util";
import { reachedByCommand, reachedEndpoint, type Reached } from "./network-endpoints.js";

/** The file under `$E2E_RUN_DIR/tests/` the touches go to. */
export const NETWORK_TOUCHES_FILE = "network-touches.jsonl";

/** The test a call is made on behalf of. */
export interface TouchScope {
  /** The test file's area, e.g. `clpr/channel-close`. */
  area: string;
  /** Role → network id of the binding. */
  roles: Readonly<Record<string, string>>;
  /** The test's title, as vitest reports it (`<ID> — <title>`): unique within its binding. */
  title: string;
}

/** One record: a network the test reached, or something outside any network it reached. */
export type NetworkTouch = TouchScope & Reached;

interface RecorderState {
  scope: AsyncLocalStorage<TouchScope>;
  recorded: Set<string>;
  installed: boolean;
}

// One per process: vitest can load this module more than once in a worker, and the child_process wrappers and
// channel subscribers one instance installs must see the scopes another opens.
const STATE_KEY = Symbol.for("clpr-e2e.network-touches");
const state = ((globalThis as Record<symbol, unknown>)[STATE_KEY] ??= {
  scope: new AsyncLocalStorage<TouchScope>(),
  recorded: new Set<string>(),
  installed: false,
}) as RecorderState;

/** Run `fn` with everything it reaches recorded against `scope`. */
export function inTouchScope<T>(scope: TouchScope, fn: () => T): T {
  installNetworkTouchRecorder();
  return state.scope.run(scope, fn);
}

/** Append `text` to the run's record file, creating it: nothing with E2E_RUN_DIR unset. */
function appendToRecord(text: string, env: NodeJS.ProcessEnv): void {
  const runDir = env.E2E_RUN_DIR;
  if (!runDir) return;
  const testsDir = path.join(runDir, "tests");
  fs.mkdirSync(testsDir, { recursive: true });
  fs.appendFileSync(path.join(testsDir, NETWORK_TOUCHES_FILE), text);
}

function record(reached: Reached, env: NodeJS.ProcessEnv = process.env, scope = state.scope.getStore()): void {
  if (!scope || !env.E2E_RUN_DIR) return;
  const line = JSON.stringify({ ...scope, ...reached } satisfies NetworkTouch);
  if (state.recorded.has(line)) return;
  state.recorded.add(line);
  appendToRecord(`${line}\n`, env);
}

/** Record that the running test reached `network` other than by a request or a command (a host process, its files). */
export function recordNetworkTouch(network: string, env: NodeJS.ProcessEnv = process.env): void {
  record({ network }, env);
}

function recordUrl(url: string): void {
  const u = new URL(url);
  record(reachedEndpoint(u.hostname, u.port || (u.protocol === "https:" ? "443" : "80")));
}

function recordCommand(file: unknown, args: unknown): void {
  if (typeof file !== "string") return;
  const argv = Array.isArray(args) ? args.map(String) : [];
  for (const reached of reachedByCommand(file, argv)) record(reached);
}

/** `exec("cmd a b")`: the command line split on whitespace, which is all a yahcli or kubectl line needs. */
function recordCommandLine(command: unknown): void {
  if (typeof command !== "string") return;
  const [file, ...args] = command.trim().split(/\s+/);
  recordCommand(file, args);
}

type AnyFunction = (...args: never[]) => unknown;

function callingFirst<F extends AnyFunction>(fn: F, before: (...args: unknown[]) => void): F {
  return function (this: unknown, ...args: unknown[]) {
    before(...args);
    return (fn as unknown as (...a: unknown[]) => unknown).apply(this, args);
  } as unknown as F;
}

/** `fn`, recording first; its promisified form (execFile's, exec's) records too. */
function recorded<F extends AnyFunction>(fn: F, before: (...args: unknown[]) => void): F {
  const wrapper = callingFirst(fn, before);
  const custom = (fn as unknown as Record<symbol, unknown>)[promisify.custom];
  if (typeof custom === "function") {
    // Once promisify has handed a custom form out, it points that form at itself: wrap it once, and do the same.
    const promised = callingFirst(custom as AnyFunction, before);
    // Configurable, as node defines it: promisify redefines it on each call.
    Object.defineProperty(promised, promisify.custom, { value: promised, configurable: true });
    Object.defineProperty(wrapper, promisify.custom, { value: promised, configurable: true });
  }
  return wrapper;
}

/** Subscribe to the request channels and wrap child_process, once per process. */
export function installNetworkTouchRecorder(): void {
  if (state.installed) return;
  state.installed = true;
  appendToRecord("", process.env);
  diagnostics.subscribe("undici:request:create", (message) => {
    const { request } = message as { request: { origin: string | URL } };
    recordUrl(String(request.origin));
  });
  // A node:http request names no port of its own (and its Host header may be anything): record the peer its
  // socket connects to, against the test that sent it.
  diagnostics.subscribe("http.client.request.start", (message) => {
    const scope = state.scope.getStore();
    if (!scope) return;
    const { request } = message as { request: { socket: Socket | null; once(event: "socket", listener: (socket: Socket) => void): void } };
    const onSocket = (socket: Socket) => {
      const peer = () => record(reachedEndpoint(socket.remoteAddress ?? "", socket.remotePort ?? 0), process.env, scope);
      if (socket.remotePort !== undefined) peer();
      else socket.once("connect", peer);
    };
    if (request.socket) onSocket(request.socket);
    else request.once("socket", onSocket);
  });
  diagnostics.subscribe("http2.client.stream.created", (message) => {
    const { stream } = message as { stream: { sentHeaders: Record<string, string | undefined> } };
    const authority = stream.sentHeaders[":authority"];
    if (!authority) throw new Error("[network-touches] an http2 stream with no :authority");
    recordUrl(`${stream.sentHeaders[":scheme"] ?? "http"}://${authority}`);
  });
  // ES modules see child_process's exports frozen: wrap the CommonJS exports, then sync the ES bindings.
  const cp = createRequire(import.meta.url)("node:child_process") as Record<string, AnyFunction>;
  for (const name of ["spawn", "spawnSync", "execFile", "execFileSync"]) {
    cp[name] = recorded(cp[name], (file, args) => recordCommand(file, args));
  }
  for (const name of ["exec", "execSync"]) {
    cp[name] = recorded(cp[name], (command) => recordCommandLine(command));
  }
  syncBuiltinESMExports();
}
