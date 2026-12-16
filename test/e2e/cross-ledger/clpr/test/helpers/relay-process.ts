import { execFileSync } from "node:child_process";
import { createConnection } from "node:net";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

import { kubectlOutput } from "#shared/k8s.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const NAMESPACE = process.env.NAMESPACE ?? "default";
const RELAY_WAIT_TIMEOUT_MS = Number(process.env.RELAY_PROCESS_TIMEOUT_MS ?? 120_000);
const RELAY_POLL_INTERVAL_MS = 2_000;
const HEARTBEAT_MS = 15_000;

interface DeploymentSnapshot {
  metadata?: {
    generation?: number;
  };
  spec?: {
    replicas?: number;
  };
  status?: {
    observedGeneration?: number;
    readyReplicas?: number;
    availableReplicas?: number;
    updatedReplicas?: number;
    unavailableReplicas?: number;
  };
}

export interface RelayReplicaState {
  desired: number;
  ready: number;
  available: number;
  updated: number;
  unavailable: number;
  generation: number;
  observedGeneration: number;
}

function assertReleaseName(release: string): void {
  if (!/^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/.test(release)) {
    throw new Error(`Invalid relay release name: ${release}`);
  }
}

function deploymentName(release: string): string {
  assertReleaseName(release);
  return `${release}-clpr-evm-endpoint`;
}

/** The relay's config file as its chart renders it (the release's ConfigMap). */
export function readRelayConfig(release: string): string {
  return kubectlOutput(["get", "configmap", deploymentName(release), "-n", NAMESPACE, "-o", "jsonpath={.data}"]);
}

export function readRelayReplicaState(release: string): RelayReplicaState {
  const deployment = deploymentName(release);
  const raw = kubectlOutput([
    "get",
    `deployment/${deployment}`,
    "--namespace",
    NAMESPACE,
    "--request-timeout=10s",
    "-o",
    "json",
  ]);
  const snapshot = JSON.parse(raw) as DeploymentSnapshot;
  return {
    desired: snapshot.spec?.replicas ?? 0,
    ready: snapshot.status?.readyReplicas ?? 0,
    available: snapshot.status?.availableReplicas ?? 0,
    updated: snapshot.status?.updatedReplicas ?? 0,
    unavailable: snapshot.status?.unavailableReplicas ?? 0,
    generation: snapshot.metadata?.generation ?? 0,
    observedGeneration: snapshot.status?.observedGeneration ?? 0,
  };
}

function hasReplicaState(state: RelayReplicaState, replicas: number): boolean {
  if (state.desired !== replicas || state.observedGeneration < state.generation) return false;
  if (replicas === 0) {
    return state.ready === 0 && state.available === 0 && state.updated === 0;
  }
  return (
    state.ready === replicas &&
    state.available === replicas &&
    state.updated === replicas &&
    state.unavailable === 0
  );
}

async function waitForReplicaState(release: string, replicas: number): Promise<void> {
  const deployment = deploymentName(release);
  const startedAt = Date.now();
  const deadline = startedAt + RELAY_WAIT_TIMEOUT_MS;
  let nextHeartbeatAt = startedAt + HEARTBEAT_MS;
  let last: RelayReplicaState | undefined;

  while (Date.now() < deadline) {
    last = readRelayReplicaState(release);
    if (hasReplicaState(last, replicas)) {
      try {
        kubectlOutput([
          "rollout",
          "status",
          `deployment/${deployment}`,
          "--namespace",
          NAMESPACE,
          "--timeout=1s",
        ]);
        console.log(
          `[relay-process] ${deployment} reached ${replicas} ready replica${replicas === 1 ? "" : "s"}`,
        );
        return;
      } catch {
        // The replica counters can settle one poll before rollout status.
      }
    }

    if (Date.now() >= nextHeartbeatAt) {
      console.log(
        `[relay-process] waiting for ${release} replicas=${replicas}; ` +
          `last=${JSON.stringify(last)}, ${Math.round((Date.now() - startedAt) / 1000)}s elapsed`,
      );
      nextHeartbeatAt = Date.now() + HEARTBEAT_MS;
    }

    const remainingMs = deadline - Date.now();
    if (remainingMs > 0) {
      await new Promise((resolve) =>
        setTimeout(resolve, Math.min(RELAY_POLL_INTERVAL_MS, remainingMs)),
      );
    }
  }

  throw new Error(
    `Timed out after ${RELAY_WAIT_TIMEOUT_MS}ms waiting for deployment/${deployment} ` +
      `to reach ${replicas} replicas; last=${JSON.stringify(last)}`,
  );
}

export async function scaleRelay(release: string, replicas: number): Promise<void> {
  const deployment = deploymentName(release);
  if (!Number.isInteger(replicas) || replicas < 0) {
    throw new Error(`Invalid relay replica count: ${replicas}`);
  }
  console.log(`[relay-process] scaling deployment/${deployment} to ${replicas}`);
  kubectlOutput([
    "scale",
    `deployment/${deployment}`,
    `--replicas=${replicas}`,
    "--namespace",
    NAMESPACE,
    "--request-timeout=15s",
  ]);
  await waitForReplicaState(release, replicas);
}

export async function waitRelayReady(release: string): Promise<void> {
  const desired = readRelayReplicaState(release).desired;
  if (desired < 1) {
    throw new Error(
      `[relay-process] deployment/${deploymentName(release)} is scaled to ${desired}`,
    );
  }
  await waitForReplicaState(release, desired);
}

interface PortForwardConfig {
  description: string;
  target: string;
  localPort: number;
  remotePort: number;
  logName: string;
  pidFile: string;
}

const PORT_FORWARDS: Readonly<Record<string, PortForwardConfig>> = {
  "clpr-relay": {
    description: "clpr-relay gRPC",
    target: "deployment/clpr-relay-clpr-evm-endpoint",
    localPort: 9545,
    remotePort: 9545,
    logName: "relay-pf.log",
    pidFile: "/tmp/clpr-e2e-relay-pf.pid",
  },
};

function canConnect(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createConnection({ host: "127.0.0.1", port });
    let settled = false;
    const finish = (ready: boolean) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(ready);
    };
    socket.setTimeout(1_000);
    socket.once("connect", () => finish(true));
    socket.once("timeout", () => finish(false));
    socket.once("error", () => finish(false));
  });
}

async function waitForLocalPort(port: number, label: string): Promise<void> {
  const startedAt = Date.now();
  const deadline = startedAt + RELAY_WAIT_TIMEOUT_MS;
  let nextHeartbeatAt = startedAt + HEARTBEAT_MS;

  while (Date.now() < deadline) {
    if (await canConnect(port)) {
      console.log(`[relay-process] ${label} is reachable on 127.0.0.1:${port}`);
      return;
    }
    if (Date.now() >= nextHeartbeatAt) {
      console.log(
        `[relay-process] waiting for ${label} on 127.0.0.1:${port}; ` +
          `${Math.round((Date.now() - startedAt) / 1000)}s elapsed`,
      );
      nextHeartbeatAt = Date.now() + HEARTBEAT_MS;
    }
    const remainingMs = deadline - Date.now();
    if (remainingMs > 0) {
      await new Promise((resolve) =>
        setTimeout(resolve, Math.min(RELAY_POLL_INTERVAL_MS, remainingMs)),
      );
    }
  }
  throw new Error(`Timed out waiting for ${label} on 127.0.0.1:${port}`);
}

async function reestablishRelayPortForward(release: string): Promise<void> {
  const config = PORT_FORWARDS[release];
  if (!config) {
    console.log(
      `[relay-process] deployment/${deploymentName(release)} has no host port-forward to restore`,
    );
    return;
  }

  const helpersPath = path.resolve(
    __dirname,
    "../../../shared/scripts/helpers/helpers.sh",
  );
  const logsDir =
    process.env.RUN_LOGS_DIR ?? path.resolve(process.cwd(), "clpr/runtime/logs");
  const logFile = path.join(logsDir, config.logName);
  execFileSync(
    "bash",
    [
      "-c",
      'source "$1"\nstart_port_forward "$2" "$3" "$4" "$5" "$6" "$7" "$8"',
      "relay-process",
      helpersPath,
      config.description,
      config.target,
      String(config.localPort),
      String(config.remotePort),
      NAMESPACE,
      logFile,
      config.pidFile,
    ],
    {
      encoding: "utf8",
      stdio: ["ignore", "inherit", "inherit"],
      env: { ...process.env, PORT_FORWARD_SETTLE_SEC: "0" },
    },
  );
  await waitForLocalPort(config.localPort, config.description);
}

export async function withRelayDown<T>(
  release: string,
  fn: () => Promise<T>,
): Promise<T> {
  await waitRelayReady(release);
  const originalReplicas = readRelayReplicaState(release).desired;
  if (originalReplicas < 1) {
    throw new Error(`[relay-process] ${release} has no replicas to restore`);
  }
  try {
    await scaleRelay(release, 0);
    return await fn();
  } finally {
    console.log(`[relay-process] restoring deployment/${deploymentName(release)}`);
    await scaleRelay(release, originalReplicas);
    await waitRelayReady(release);
    await reestablishRelayPortForward(release);
  }
}
