/**
 * k8s.ts
 *
 * Shared kubectl helper for resolving in-cluster Service addresses.
 */

import { execFileSync, execSync } from "child_process";

/** Run kubectl without shell interpolation and return trimmed stdout. */
export function kubectlOutput(args: readonly string[]): string {
  try {
    return execFileSync("kubectl", [...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  } catch (err) {
    const detail =
      Object.prototype.hasOwnProperty.call(err, "stderr")
        ? String((err as Record<string, unknown>).stderr).trim()
        : err instanceof Error
          ? err.message
          : String(err);
    throw new Error(`kubectl ${args.join(" ")} failed${detail ? `: ${detail}` : ""}`);
  }
}

/**
 * Resolves the ClusterIP of a Kubernetes Service. Needed wherever an on-chain
 * contract validates a peer's ipAddress as numeric IPv4/IPv6 (rejecting DNS
 * names — see clpr-smart-contracts' EndpointValidation), while the consuming
 * pod still needs an in-cluster-reachable address. A Service's ClusterIP is
 * stable for its lifetime, so it satisfies both constraints.
 *
 * `overrideIp`, when set, short-circuits the kubectl lookup entirely (useful
 * for non-standard topologies or local debugging).
 */
export function resolveServiceClusterIP(
  serviceName: string,
  namespace: string,
  options: { overrideIp?: string; overrideHint?: string } = {},
): string {
  if (options.overrideIp) return options.overrideIp;

  // Log kubectl context so CI runs can diagnose kubeconfig/namespace mismatches.
  try {
    const ctx = execSync("kubectl config current-context", { encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] }).trim();
    const ctxNs = execSync("kubectl config view --minify -o jsonpath={..namespace}", { encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] }).trim();
    console.log(`kubectl context: ${ctx}, context namespace: "${ctxNs || "(empty=default)"}", namespace: "${namespace}"`);
  } catch { /* best-effort diagnostics — do not block */ }

  try {
    const ip = execSync(
      `kubectl get svc ${serviceName} -n ${namespace} -o jsonpath={.spec.clusterIP}`,
      { encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] },
    ).trim();
    if (!ip) throw new Error(`${serviceName} has no ClusterIP in namespace "${namespace}"`);
    return ip;
  } catch (err) {
    const detail =
      Object.prototype.hasOwnProperty.call(err, "stderr")
        ? String((err as Record<string, unknown>).stderr).trim()
        : err instanceof Error
          ? err.message
          : String(err);
    let pods = "";
    try {
      pods = execSync(`kubectl get pods -n ${namespace} --no-headers 2>&1`, { encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] }).trim();
    } catch { /* best-effort */ }
    throw new Error(
      `Cannot resolve ${serviceName} ClusterIP in namespace "${namespace}".` +
      (options.overrideHint ? ` Set ${options.overrideHint} env var to override.` : "") +
      (detail ? `\nkubectl: ${detail}` : "") +
      (pods ? `\npods in namespace "${namespace}":\n${pods}` : ""),
    );
  }
}
