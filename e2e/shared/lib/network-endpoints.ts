/**
 * Which network a request or a command reaches: the endpoints each catalog network exposes, and the
 * names its pods and services carry. Used to record the networks a test case touched (network-touches.ts).
 */

import * as path from "node:path";
import { NETWORKS, type NetworkDef } from "#catalog/networks.js";
import { interfacesOf } from "./catalog/facts.js";

/** What a request or a command reached: a catalog network, or something no catalog network claims, and how. */
export type Reached = { network: string } | { outside: string; via: "request" | "yahcli" | "kubectl" };

const LOOPBACK = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

/** `host:port`, with every loopback name written as `localhost`. */
export function endpointKey(host: string, port: string | number): string {
  const bare = host.replace(/^\[|\]$/g, "");
  return `${LOOPBACK.has(bare) || LOOPBACK.has(host) ? "localhost" : bare}:${port}`;
}

function urlKey(url: string): string {
  const u = new URL(url);
  const port = u.port || (u.protocol === "https:" ? "443" : "80");
  return endpointKey(u.hostname, port);
}

/** `host:port`, or a bare port on 127.0.0.1 (HapiConnection.endpoint). */
function hostPortKey(value: string): string {
  if (/^\d+$/.test(value)) return endpointKey("127.0.0.1", value);
  const i = value.lastIndexOf(":");
  return endpointKey(value.slice(0, i), value.slice(i + 1));
}

const value = (env: NodeJS.ProcessEnv, entry: { urlEnv: string; default: string }) => env[entry.urlEnv] ?? entry.default;

/** The one network Solo runs (hiero1): Mirror Node and the JSON-RPC relay belong to it. */
function soloNetwork(): NetworkDef {
  const solo = Object.values(NETWORKS).filter((def) => def.create.script === "create-network-hiero-single-node.sh");
  if (solo.length !== 1) throw new Error(`[network-endpoints] expected one Solo network in the catalog, found ${solo.map((d) => d.id).join(", ") || "none"}`);
  return solo[0];
}

/** Every endpoint a network exposes on an interface the catalog lists for it, by `host:port`. */
export function endpointMap(env: NodeJS.ProcessEnv = process.env): Map<string, string> {
  const endpoints = new Map<string, string>();
  const add = (key: string, network: string) => {
    const other = endpoints.get(key);
    if (other && other !== network) throw new Error(`[network-endpoints] ${key} is an endpoint of both ${other} and ${network}`);
    endpoints.set(key, network);
  };
  for (const def of Object.values(NETWORKS)) {
    for (const iface of interfacesOf(def)) {
      if (iface === "evm" && def.rpc) add(urlKey(value(env, def.rpc)), def.id);
      if (iface === "hapi" && def.hapi) add(hostPortKey(env[def.hapi.endpoint.env] ?? def.hapi.endpoint.default), def.id);
      if (iface === "beacon" && def.beacon) add(urlKey(value(env, def.beacon)), def.id);
    }
  }
  const solo = soloNetwork().id;
  // chains.ts mirrorRestUrl's default.
  add(urlKey(env.MIRROR_REST_URL ?? "http://127.0.0.1:5551/api/v1"), solo);
  return endpoints;
}

let cachedEndpoints: Map<string, string> | undefined;

/** The network whose endpoint `host:port` is, else `outside`. */
export function reachedEndpoint(host: string, port: string | number): Reached {
  cachedEndpoints ??= endpointMap();
  const key = endpointKey(host, port);
  const network = cachedEndpoints.get(key);
  return network ? { network } : { outside: key, via: "request" };
}

/** The catalog network yahcli's `-n <name>` reaches (`localhost` is hiero1), else the name itself. */
export function networkForYahcli(yahcliNetwork: string): string {
  for (const def of Object.values(NETWORKS)) {
    if (def.hapi?.yahcliNetwork === yahcliNetwork) return def.id;
  }
  return yahcliNetwork;
}

// Solo names hiero1's pods and services after its components: network-node1-0, haproxy-node1-svc, mirror-1-rest, …
const SOLO_RESOURCE = /^(network-node\d+|haproxy-node\d+|envoy-proxy-node\d+|mirror-\d+|relay-\d+|block-node-\d+)(-|$)/;

/** The network a Kubernetes pod, deployment or service belongs to: by its release (`besu-0`, `besu2-…`), or Solo's names. */
export function networkOfResource(name: string): string | undefined {
  const bare = name.replace(/^[a-z.]+\//, "");
  if (SOLO_RESOURCE.test(bare)) return soloNetwork().id;
  const releases = Object.values(NETWORKS)
    .map((def) => ({ id: def.id, release: (def.create.args as { releaseName?: string }).releaseName }))
    .filter((r): r is { id: string; release: string } => typeof r.release === "string");
  return releases.find((r) => bare.startsWith(`${r.release}-`))?.id;
}

const isYahcli = (file: string, args: readonly string[]) => [file, ...args].some((a) => path.basename(a).toLowerCase().includes("yahcli") && !a.endsWith(".yml"));

/** What a command reaches: yahcli's `-n` network, or the network of each resource a kubectl command names. Nothing for any other command. */
export function reachedByCommand(file: string, args: readonly string[]): Reached[] {
  if (path.basename(file) === "kubectl") {
    const operands = args.slice(0, args.includes("--") ? args.indexOf("--") : args.length);
    const reached: Reached[] = [];
    // Every operand is tried, flag values included: none of them (a namespace, a container) carries a network's release name.
    for (const arg of operands) {
      if (arg.startsWith("-")) continue;
      const network = networkOfResource(arg);
      if (network) reached.push({ network });
    }
    return reached.length > 0 ? reached : [{ outside: `kubectl ${operands.join(" ")}`, via: "kubectl" }];
  }
  if (isYahcli(file, args)) {
    const n = args.indexOf("-n");
    if (n < 0 || n + 1 >= args.length) return [{ outside: "yahcli without -n", via: "yahcli" }];
    const network = networkForYahcli(args[n + 1]);
    return Object.values(NETWORKS).some((def) => def.id === network) ? [{ network }] : [{ outside: `yahcli -n ${args[n + 1]}`, via: "yahcli" }];
  }
  return [];
}
