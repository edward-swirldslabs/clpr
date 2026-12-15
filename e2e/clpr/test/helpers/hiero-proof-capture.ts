/** Route the existing signed manifest addresses through an observer; restore their selectors/ports on exit. */
import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, mkdirSync, writeFileSync } from "node:fs";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import type { RelaySide } from "#clpr/wiring/pairs.js";
import type { ObserverRoute, SyncObservation } from "./hiero-proof-observer.js";

const asyncExec = promisify(execFile);
const NAME = "hiero-proof-observer";
const TLS_SECRET = `${NAME}-tls`;
/** Where Solo installs the node's HAPI TLS certificate and key, and the Service that reaches its TLS port. */
const NODE_POD = "network-node1-0";
const NODE_CONTAINER = "root-container";
const NODE_TLS_DIR = "/opt/hgcapp/services-hedera/HapiApp2.0";
const NODE_TLS_UPSTREAM = "network-node1-svc:50212";
interface Service {
  metadata: { name: string };
  spec: { selector: Record<string, string>; ports: { name?: string; port: number; targetPort: string | number; protocol?: string }[] };
}
export interface CapturedSync extends SyncObservation { time: number; fromHiero: boolean; error?: string; fatal?: boolean }
/** A relay whose sync Service the observer stands in for, and the Deployment restarted so its connections reconnect. */
export interface ObservedRelay { service: string; port: number; deployment: string }

/**
 * The relays behind the endpoints of an EVM ledger's manifest: each endpoint is a relay Service's ClusterIP and
 * port, and each relay release names its Service `<deployment>-grpc`. A Hiero node may dial any of them, so a
 * capture of what the node sends observes all of them. An endpoint no Service serves fails the capture by name.
 */
export function relaysAt(endpoints: { ipAddress: string; port: number }[]): ObservedRelay[] {
  const namespace = process.env.NAMESPACE ?? "default";
  const { items } = JSON.parse(execFileSync("kubectl", ["-n", namespace, "get", "services", "-o", "json"],
    { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, timeout: 30_000 })) as
    { items: { metadata: { name: string }; spec: { clusterIP?: string; ports?: { port: number }[] } }[] };
  return endpoints.map(({ ipAddress, port }) => {
    const svc = items.find((s) => s.spec.clusterIP === ipAddress && s.spec.ports?.some((p) => p.port === port));
    if (!svc) throw new Error(`No Service in ${namespace} serves manifest endpoint ${ipAddress}:${port}`);
    if (!svc.metadata.name.endsWith("-grpc")) throw new Error(`Manifest endpoint ${ipAddress}:${port} is Service ${svc.metadata.name}, not a relay's -grpc Service`);
    return { service: svc.metadata.name, port, deployment: svc.metadata.name.slice(0, -"-grpc".length) };
  });
}

/** A relay of the wiring tables (clpr/lib/wiring/pairs.ts): its release names both its sync Service and its Deployment. */
export function observedRelay(relay: Pick<RelaySide, "release" | "grpcHost" | "grpcPort">): ObservedRelay {
  return { service: relay.grpcHost, port: relay.grpcPort, deployment: `${relay.release}-clpr-evm-endpoint` };
}

/** Every relay in `lists`, once per Service, in first-seen order. */
export function uniqueRelays(...lists: ObservedRelay[][]): ObservedRelay[] {
  const byService = new Map<string, ObservedRelay>();
  for (const relay of lists.flat()) {
    const name = relay.service.split(".")[0];
    if (!byService.has(name)) byService.set(name, relay);
  }
  return [...byService.values()];
}

/** SHA-384 over the PEM text, as setup records HIERO_NODE_CERT_HASH and the relays pin it. */
const pemHash = (pem: string) => `0x${createHash("sha384").update(`${pem.replace(/\n+$/, "")}\n`).digest("hex")}`;

export async function startHieroProofCapture(relays: ObservedRelay[], sourceNetwork = "hiero1") {
  const captureSoloHapi = sourceNetwork === "hiero1";
  if (!captureSoloHapi) throw new Error(`Unsupported native proof capture source ${sourceNetwork}`);
  if (relays.length === 0) throw new Error("A proof capture needs at least one relay to observe");
  const namespace = process.env.NAMESPACE ?? "default";
  const kubectl = (args: string[], input?: string) => execFileSync("kubectl", ["-n", namespace, ...args],
    { encoding: "utf8", input, maxBuffer: 64 * 1024 * 1024, timeout: 30_000 });
  const apply = (value: object) => kubectl(["apply", "-f", "-"], JSON.stringify(value));
  const services: Service[] = [];
  const routes: ObserverRoute[] = [];
  const replacements: Service[] = [];
  const logsDir = resolve(process.env.RUN_LOGS_DIR ?? "clpr/runtime/logs");
  const directory = resolve(logsDir, "hiero-proof-observer");
  mkdirSync(directory, { recursive: true });
  // A node with a HAPI TLS certificate advertises its TLS port, which setup serves on the advertised address with a
  // forward of its own (recording the certificate's hash for the relays to pin). Relays dial that, not 50211.
  const advertisedIp = process.env.HIERO_ADVERTISED_IP ?? "";
  // Setup serves the advertised address with host forwards only when a host process dials it.
  const hostServedIp = process.env.HIERO_ADVERTISED_HOST_SERVED === "0" ? "" : advertisedIp;
  const pinnedHash = captureSoloHapi ? process.env.HIERO_NODE_CERT_HASH ?? "" : "";
  if (pinnedHash && !advertisedIp) throw new Error("HIERO_NODE_CERT_HASH is recorded without HIERO_ADVERTISED_IP");
  let tls: { cert: string; key: string; port: number } | undefined;
  if (pinnedHash) {
    const read = (file: string) => kubectl(["exec", NODE_POD, "-c", NODE_CONTAINER, "--", "cat", `${NODE_TLS_DIR}/${file}`]);
    const cert = read("hedera.crt");
    // The relays accept the observer only if it presents the certificate they pin.
    if (pemHash(cert) !== pinnedHash.toLowerCase()) {
      throw new Error(`The node's certificate hashes to ${pemHash(cert)}, not the pinned HIERO_NODE_CERT_HASH ${pinnedHash}`);
    }
    tls = { cert, key: read("hedera.key"), port: 0 };
  }
  // A port-forward resolves a Service to a pod once. Restart the host listeners too, otherwise the
  // address in Hiero's signed manifest would keep bypassing the Service's new selector. The TLS
  // forward goes to the observer's TLS route while it observes, and back to the node after.
  const helper = fileURLToPath(new URL("../../../shared/scripts/helpers/helpers.sh", import.meta.url));
  const reconnectHapiForwards = async (tlsTarget: string, tlsRemotePort: number) => {
    await asyncExec("bash", ["-c", `
      source "$1"
      start_port_forward "HAPI gRPC" "svc/haproxy-node1-svc" 50211 50211 "$2" "$3/hapi-port-forward.log" /tmp/clpr-e2e-hapi-pf.pid
      if [ -n "$4" ]; then
        start_port_forward "HAPI gRPC (advertised)" "svc/haproxy-node1-svc" "$5" 50211 "$2" "$3/hapi-advertised-port-forward.log" /tmp/clpr-e2e-hapi-advertised-pf.pid "$4"
      fi
      if [ -n "$6" ]; then
        start_port_forward "HAPI TLS (advertised)" "$6" "$7" "$8" "$2" "$3/hapi-advertised-tls-port-forward.log" /tmp/clpr-e2e-hapi-advertised-tls-pf.pid "$4"
      fi
    `, "proof-observer-forwards", helper, namespace, logsDir, hostServedIp, process.env.HIERO_ADVERTISED_PORT ?? "50211",
    tls && hostServedIp ? tlsTarget : "", process.env.HIERO_ADVERTISED_TLS_PORT ?? "50212", String(tlsRemotePort)], { timeout: 90_000 });
  };
  const patchService = (svc: Service) => kubectl(["patch", "service", svc.metadata.name, "--type=json", "-p", JSON.stringify([
    { op: "replace", path: "/spec/selector", value: svc.spec.selector },
    { op: "replace", path: "/spec/ports", value: svc.spec.ports },
  ])]);
  let forwardsMoved = false;
  const restore = async () => {
    for (const svc of services) patchService(svc);
    if (forwardsMoved) await reconnectHapiForwards("svc/network-node1", 50212);
    kubectl(["delete", "deployment,configmap", NAME, "--ignore-not-found"]);
    if (tls) kubectl(["delete", "secret", TLS_SECRET, "--ignore-not-found"]);
    for (const svc of services) kubectl(["delete", "service", `${svc.metadata.name}-proof-upstream`, "--ignore-not-found"]);
  };
  try {
    const targets = [
      ...(captureSoloHapi ? [{ name: "haproxy-node1-svc", grpcPort: 50211, source: "hiero" as const }] : []),
      ...relays.map((r) => ({ name: r.service.split(".")[0], grpcPort: r.port, source: "relay" as const })),
    ];
    for (const target of targets) {
      const svc = JSON.parse(kubectl(["get", "service", target.name, "-o", "json"])) as Service;
      services.push({ metadata: { name: svc.metadata.name }, spec: { selector: svc.spec.selector, ports: svc.spec.ports } });
      const upstream = `${target.name}-proof-upstream`;
      // The original Solo and relay Services can be NodePort/LoadBalancer. The internal alias must
      // neither copy their nodePort allocations nor expose an additional external listener.
      const internalPorts = svc.spec.ports.map(({ name, port, targetPort, protocol }) => ({ name, port, targetPort, protocol }));
      apply({ apiVersion: "v1", kind: "Service", metadata: { name: upstream }, spec: { selector: svc.spec.selector, ports: internalPorts } });
      const ports = svc.spec.ports.map((p) => {
        const port = 15000 + routes.length;
        routes.push({ port, upstream: `${upstream}:${p.port}`, source: target.source, grpc: p.port === target.grpcPort });
        return { ...p, targetPort: port };
      });
      if (!svc.spec.ports.some((p) => p.port === target.grpcPort)) throw new Error(`${target.name} has no gRPC port ${target.grpcPort}`);
      replacements.push({ metadata: { name: target.name }, spec: { selector: { app: NAME }, ports } });
    }
    if (tls) {
      tls.port = 15000 + routes.length;
      routes.push({ port: tls.port, upstream: NODE_TLS_UPSTREAM, source: "hiero", grpc: true, tls: true });
      apply({ apiVersion: "v1", kind: "Secret", metadata: { name: TLS_SECRET }, type: "Opaque",
        stringData: { "tls.crt": tls.cert, "tls.key": tls.key } });
    }
    apply({ apiVersion: "v1", kind: "ConfigMap", metadata: { name: NAME }, data: {
      "observer.ts": readFileSync(fileURLToPath(new URL("./hiero-proof-observer.ts", import.meta.url)), "utf8"),
    } });
    apply({ apiVersion: "apps/v1", kind: "Deployment", metadata: { name: NAME }, spec: {
      replicas: 1, selector: { matchLabels: { app: NAME } }, template: { metadata: { labels: { app: NAME } }, spec: {
        containers: [{ name: "observer", image: "node:24-bookworm-slim", command: ["node", "/app/observer.ts"],
          env: [{ name: "OBSERVER_ROUTES", value: JSON.stringify(routes) }],
          readinessProbe: { tcpSocket: { port: routes[0].port }, initialDelaySeconds: 1, periodSeconds: 1 },
          resources: { requests: { cpu: "50m", memory: "64Mi" }, limits: { memory: "256Mi" } },
          volumeMounts: [{ name: "script", mountPath: "/app" }, { name: "captures", mountPath: "/captures" },
            ...(tls ? [{ name: "tls", mountPath: "/tls", readOnly: true }] : [])] }],
        volumes: [{ name: "script", configMap: { name: NAME } }, { name: "captures", emptyDir: {} },
          ...(tls ? [{ name: "tls", secret: { secretName: TLS_SECRET } }] : [])],
      } },
    } });
    await asyncExec("kubectl", ["-n", namespace, "rollout", "status", `deployment/${NAME}`, "--timeout=180s"], { timeout: 190_000 });
    for (const svc of replacements) patchService(svc);
    if (captureSoloHapi) {
      forwardsMoved = true;
      await reconnectHapiForwards(`deployment/${NAME}`, tls?.port ?? 0);
    }
    // Existing HTTP/2 connections bypass a Service update. Reconnect both sync directions through the observer.
    for (const relay of relays) {
      kubectl(["rollout", "restart", `deployment/${relay.deployment}`]);
      await asyncExec("kubectl", ["-n", namespace, "rollout", "status", `deployment/${relay.deployment}`, "--timeout=180s"], { timeout: 190_000 });
    }
    const read = (): CapturedSync[] => {
      const jsonl = kubectl(["exec", `deployment/${NAME}`, "--", "cat", "/captures/sync.jsonl"]);
      const captured = jsonl;
      writeFileSync(resolve(directory, "sync.jsonl"), captured);
      const records = captured.trim().split("\n").filter(Boolean).map((line) => JSON.parse(line) as CapturedSync);
      // Connection resets during the deliberate relay restart may retry. A lost/undecodable capture is fatal;
      // transport failures remain in the artifact and cannot count as successful delivery evidence.
      const errors = records.filter((r) => r.error && r.fatal);
      if (errors.length) throw new Error(`Proof observer failed: ${errors.map((r) => r.error).join("; ")}`);
      return records.filter((r) => r.channelId);
    };
    return { read, directory, async close() { try { read(); } finally { await restore(); } } };
  } catch (e) {
    try { await restore(); } catch (restoreError) { console.error("Proof observer cleanup failed", restoreError); }
    throw e;
  }
}
