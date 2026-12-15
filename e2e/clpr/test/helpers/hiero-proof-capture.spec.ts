import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { observedRelay, relaysAt, startHieroProofCapture, uniqueRelays } from "./hiero-proof-capture.js";
import type { ObserverRoute } from "./hiero-proof-observer.js";

vi.mock("node:child_process", () => ({
  execFileSync: vi.fn(),
  execFile: vi.fn((...args: unknown[]) => {
    const callback = args.at(-1) as (error: null, stdout: string, stderr: string) => void;
    callback(null, "", "");
  }),
}));

let directory: string;
const hostRecord = { time: 1, fromHiero: true, channelId: "0x01", proofBytes: "0x08011200" };
const relayRecord = { time: 2, fromHiero: false, channelId: "0x01", trustAnchorId: `0x01${"ab".repeat(32)}` };
const relay = { service: "relay.default.svc", port: 9545, deployment: "relay-deployment" };
// The PEM as `cat` prints it, with its trailing newline; setup hashes the text with exactly one.
const NODE_CERT = "-----BEGIN CERTIFICATE-----\nMIIBnode\n-----END CERTIFICATE-----\n";
const NODE_KEY = "-----BEGIN PRIVATE KEY-----\nMIIBkey\n-----END PRIVATE KEY-----\n";
const NODE_CERT_HASH = `0x${createHash("sha384").update(NODE_CERT).digest("hex")}`;
const CLUSTER_SERVICES = [
  { metadata: { name: "clpr-relay-clpr-evm-endpoint-grpc" }, spec: { clusterIP: "10.96.0.10", ports: [{ port: 9545 }] } },
  { metadata: { name: "clpr-relay-besu-clpr-evm-endpoint-grpc" }, spec: { clusterIP: "10.96.0.11", ports: [{ port: 9545 }] } },
  { metadata: { name: "haproxy-node1-svc" }, spec: { clusterIP: "10.96.0.12", ports: [{ port: 50211 }, { port: 50212 }] } },
];

const calls = () => vi.mocked(execFileSync).mock.calls.map(([, args, options]) => ({
  args: (Array.isArray(args) ? args : []) as string[], input: (options as { input?: string } | undefined)?.input,
}));
const applied = (kind: string) => calls().filter((c) => c.args.includes("apply") && c.input)
  .map((c) => JSON.parse(c.input!) as { kind: string; metadata: { name: string } } & Record<string, unknown>)
  .filter((o) => o.kind === kind);
const observerRoutes = (): ObserverRoute[] => {
  const deployment = applied("Deployment")[0] as unknown as
    { spec: { template: { spec: { containers: { env: { name: string; value: string }[] }[] } } } };
  return JSON.parse(deployment.spec.template.spec.containers[0].env.find((e) => e.name === "OBSERVER_ROUTES")!.value);
};
const forwards = () => vi.mocked(execFile).mock.calls.filter(([command]) => command === "bash")
  .map(([, args]) => (args as string[]).slice(3));

beforeEach(() => {
  vi.clearAllMocks();
  directory = mkdtempSync(join(tmpdir(), "hiero-proof-capture-"));
  vi.stubEnv("RUN_LOGS_DIR", directory);
  vi.stubEnv("HIERO_NODE_CERT_HASH", "");
  vi.stubEnv("HIERO_ADVERTISED_IP", "");
  vi.stubEnv("HIERO_ADVERTISED_HOST_SERVED", "");
  vi.mocked(execFileSync).mockImplementation((_file, args) => {
    const command = Array.isArray(args) ? args : [];
    if (command.includes("get") && command.includes("services")) return JSON.stringify({ items: CLUSTER_SERVICES }) as never;
    if (command.includes("get") && command.includes("service")) {
      const name = command[command.indexOf("service") + 1];
      return JSON.stringify({ metadata: { name }, spec: {
        selector: { app: name }, ports: name === "haproxy-node1-svc"
          ? [{ port: 50211, targetPort: 50211 }, { port: 50212, targetPort: 50212 }] : [{ port: 9545, targetPort: 9545 }],
      } }) as never;
    }
    if (command.some((a) => a.endsWith("/hedera.crt"))) return NODE_CERT as never;
    if (command.some((a) => a.endsWith("/hedera.key"))) return NODE_KEY as never;
    return (command.includes("cat") ? `${JSON.stringify(relayRecord)}\n` : "") as never;
  });
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(directory, { recursive: true, force: true });
});

it("names each manifest endpoint's relay Service and Deployment, and fails an endpoint it cannot observe", () => {
  expect(relaysAt([{ ipAddress: "10.96.0.11", port: 9545 }, { ipAddress: "10.96.0.10", port: 9545 }])).toEqual([
    { service: "clpr-relay-besu-clpr-evm-endpoint-grpc", port: 9545, deployment: "clpr-relay-besu-clpr-evm-endpoint" },
    { service: "clpr-relay-clpr-evm-endpoint-grpc", port: 9545, deployment: "clpr-relay-clpr-evm-endpoint" },
  ]);
  expect(() => relaysAt([{ ipAddress: "10.0.0.99", port: 9999 }])).toThrow("10.0.0.99:9999");
  expect(() => relaysAt([{ ipAddress: "10.96.0.10", port: 9999 }])).toThrow("10.96.0.10:9999");
  expect(() => relaysAt([{ ipAddress: "10.96.0.12", port: 50211 }])).toThrow("not a relay's -grpc Service");
});

it("adds each relay the wiring tables serve the ledger with, once per Service, whether or not the manifest lists it", () => {
  const listed = relaysAt([{ ipAddress: "10.96.0.10", port: 9545 }]);
  const wired = [
    { release: "clpr-relay", grpcHost: "clpr-relay-clpr-evm-endpoint-grpc", grpcPort: 9545 },
    { release: "clpr-relay-besu", grpcHost: "clpr-relay-besu-clpr-evm-endpoint-grpc.default.svc", grpcPort: 9545 },
  ].map(observedRelay);
  expect(uniqueRelays(listed, wired)).toEqual([
    { service: "clpr-relay-clpr-evm-endpoint-grpc", port: 9545, deployment: "clpr-relay-clpr-evm-endpoint" },
    { service: "clpr-relay-besu-clpr-evm-endpoint-grpc.default.svc", port: 9545, deployment: "clpr-relay-besu-clpr-evm-endpoint" },
  ]);
});

it("keeps the default Solo HAPI interception and reconnects its port-forwards on cleanup", async () => {
  const capture = await startHieroProofCapture([relay]);
  try {
    expect(capture.read()).toEqual([relayRecord]);
  } finally {
    await capture.close();
  }
  expect(JSON.stringify(vi.mocked(execFileSync).mock.calls)).toContain("haproxy-node1-svc");
  expect(forwards()).toHaveLength(2);
  // Without a recorded certificate the node advertises no TLS port: no TLS route, Secret or TLS forward.
  expect(observerRoutes().some((r) => r.tls)).toBe(false);
  expect(applied("Secret")).toEqual([]);
  for (const args of forwards()) expect(args[5]).toBe("");
});

it("observes and restarts every relay it is given", async () => {
  const second = { service: "clpr-relay-besu-clpr-evm-endpoint-grpc", port: 9545, deployment: "clpr-relay-besu-clpr-evm-endpoint" };
  const capture = await startHieroProofCapture([relay, second]);
  await capture.close();
  const relayRoutes = observerRoutes().filter((r) => r.source === "relay" && r.grpc).map((r) => r.upstream);
  expect(relayRoutes).toEqual(["relay-proof-upstream:9545", "clpr-relay-besu-clpr-evm-endpoint-grpc-proof-upstream:9545"]);
  const restarts = calls().filter((c) => c.args.includes("restart")).map((c) => c.args.at(-1));
  expect(restarts).toEqual(["deployment/relay-deployment", "deployment/clpr-relay-besu-clpr-evm-endpoint"]);
});

it("stands in for the node's TLS port with the node's certificate while the node advertises it", async () => {
  vi.stubEnv("HIERO_NODE_CERT_HASH", NODE_CERT_HASH);
  vi.stubEnv("HIERO_ADVERTISED_IP", "172.17.0.1");
  const capture = await startHieroProofCapture([relay]);
  await capture.close();
  const tlsRoutes = observerRoutes().filter((r) => r.tls);
  expect(tlsRoutes).toHaveLength(1);
  expect(tlsRoutes[0]).toMatchObject({ upstream: "network-node1-svc:50212", source: "hiero", grpc: true });
  const [secret] = applied("Secret") as unknown as { metadata: { name: string }; stringData: Record<string, string> }[];
  expect(secret.stringData).toEqual({ "tls.crt": NODE_CERT, "tls.key": NODE_KEY });
  const deployment = JSON.stringify(applied("Deployment")[0]);
  expect(deployment).toContain(`"secretName":"${secret.metadata.name}"`);
  // The advertised TLS forward moves to the observer's TLS route, then back to the node.
  const [moved, restored] = forwards();
  expect(moved.slice(3, 8)).toEqual(["172.17.0.1", "50211", "deployment/hiero-proof-observer", "50212", String(tlsRoutes[0].port)]);
  expect(restored.slice(5, 8)).toEqual(["svc/network-node1", "50212", "50212"]);
  expect(calls().some((c) => c.args.includes("delete") && c.args.includes("secret"))).toBe(true);
});

it("leaves the advertised address unserved on the host when setup did not serve it", async () => {
  vi.stubEnv("HIERO_NODE_CERT_HASH", NODE_CERT_HASH);
  vi.stubEnv("HIERO_ADVERTISED_IP", "10.96.0.10");
  vi.stubEnv("HIERO_ADVERTISED_HOST_SERVED", "0");
  const capture = await startHieroProofCapture([relay]);
  await capture.close();
  // Neither the advertised gRPC nor the advertised TLS forward is started: no address to bind them to.
  for (const args of forwards()) {
    expect(args[3]).toBe("");
    expect(args[5]).toBe("");
  }
});

it("refuses before changing any Service when the node's certificate is not the one the relays pin", async () => {
  vi.stubEnv("HIERO_NODE_CERT_HASH", `0x${"00".repeat(48)}`);
  vi.stubEnv("HIERO_ADVERTISED_IP", "172.17.0.1");
  await expect(startHieroProofCapture([relay])).rejects.toThrow("not the pinned HIERO_NODE_CERT_HASH");
  expect(calls().some((c) => c.args.includes("patch") || c.args.includes("apply"))).toBe(false);
});
