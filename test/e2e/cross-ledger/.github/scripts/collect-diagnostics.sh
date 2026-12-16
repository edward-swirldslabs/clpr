#!/usr/bin/env bash
# Dumps cluster + setup diagnostics into $E2E_RUN_DIR/diagnostics/.
# Designed to run regardless of setup.sh outcome — every command tolerates
# its target not existing yet. Output is intentionally verbose; the report
# generator picks excerpts and the full tree is uploaded as a CI artifact.

set -u

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_DIR="${PROJECT_DIR:-$(cd "$SCRIPT_DIR/../.." && pwd)}"
E2E_RUN_DIR="${E2E_RUN_DIR:-$PROJECT_DIR/.e2e-run}"
NAMESPACE="${NAMESPACE:-default}"
DIAG="$E2E_RUN_DIR/diagnostics"

mkdir -p "$DIAG/pods" "$DIAG/consensus" "$DIAG/solo"

# Commit hashes from sibling repositories (mirrors save-logs.sh manifest).
REPOS_ROOT="$(cd "$PROJECT_DIR/../../.." && pwd)"
{
  for repo in hiero-consensus-node clpr-evm-endpoint clpr-smart-contracts; do
    hash="$(git -C "$REPOS_ROOT/$repo" rev-parse HEAD 2>/dev/null || echo "unavailable")"
    echo "$repo $hash"
  done
} > "$DIAG/commit-hashes.txt"

echo "[collect-diagnostics] writing to $DIAG"

# All kubectl/helm commands are guarded: on early workflow failures (e.g. a bad
# branch ref causing a checkout step to fail before the toolchain step runs),
# kubectl may not be on PATH. Without this guard the "command not found" errors
# end up in the diagnostic files and surface confusingly in the GitHub summary.
if command -v kubectl >/dev/null 2>&1; then
  # kubectl context and namespace state — diagnose ClusterIP resolution failures
  # where Solo may have reconfigured the kubeconfig context's default namespace.
  kubectl config current-context                  > "$DIAG/kubectl-context.txt" 2>&1 || true
  kubectl config view --minify                   >> "$DIAG/kubectl-context.txt" 2>&1 || true
  kubectl get svc -A                              > "$DIAG/services.txt" 2>&1 || true
  kubectl get namespace                           > "$DIAG/namespaces.txt" 2>&1 || true

  # Cluster-wide state dump
  kubectl get nodes -o wide                       > "$DIAG/nodes.txt"   2>&1 || true
  kubectl get all -A                              > "$DIAG/all.txt"     2>&1 || true
  kubectl get pvc -A                              > "$DIAG/pvc.txt"     2>&1 || true
  kubectl get configmap -A                        > "$DIAG/cm.txt"      2>&1 || true
  kubectl get secret -A                           > "$DIAG/secret.txt"  2>&1 || true
  kubectl get events -A --sort-by=.lastTimestamp  > "$DIAG/events.txt"  2>&1 || true
  helm list -A                                    > "$DIAG/helm.txt"    2>&1 || true

  # Per-pod logs + describe for everything in the configured namespace.
  for pod in $(kubectl get pods -n "$NAMESPACE" -o name 2>/dev/null | sed 's|^pod/||'); do
    kubectl describe pod "$pod" -n "$NAMESPACE"   > "$DIAG/pods/${pod}.describe.txt" 2>&1 || true
    kubectl logs "$pod" -n "$NAMESPACE" --all-containers \
                                                    > "$DIAG/pods/${pod}.log" 2>&1 || true
    kubectl logs "$pod" -n "$NAMESPACE" --all-containers --previous \
                                                    > "$DIAG/pods/${pod}.prev.log" 2>&1 || true
  done

  # Hiero consensus app logs live on PVCs, not stdout. Slurp the important ones
  # off network-node1 (replicas are mostly identical for triage purposes).
  NODE1=$(kubectl get pod network-node1-0 -n "$NAMESPACE" -o name 2>/dev/null || true)
  if [ -n "$NODE1" ]; then
    for f in swirlds.log hgcaa.log; do
      kubectl exec "$NODE1" -n "$NAMESPACE" -c root-container -- \
        sh -c "cat /opt/hgcapp/services-hedera/HapiApp2.0/output/$f 2>/dev/null" \
                                                    > "$DIAG/consensus/${f}" 2>&1 || true
    done

    # Per-container stdout logs for network-node1-0 (mirrors save-logs.sh).
    # The generic loop above saves --all-containers in one blob; these give
    # each container its own file for targeted triage.
    mkdir -p "$DIAG/pods/network-node1-0"
    for container in root-container blockstream-uploader record-stream-uploader event-stream-uploader otel-collector; do
      kubectl logs network-node1-0 -n "$NAMESPACE" -c "$container" \
        > "$DIAG/pods/network-node1-0/${container}.log" 2>&1 || true
    done
  fi

  # EVM relay pod — identified explicitly so the log is easy to find by name.
  RELAY_POD=$(kubectl get pods -n "$NAMESPACE" -o name 2>/dev/null | grep -o 'clpr-relay-[a-z0-9-]*' | head -n1 || true)
  if [ -n "$RELAY_POD" ]; then
    kubectl logs "$RELAY_POD" -n "$NAMESPACE" --all-containers \
                                                > "$DIAG/pods/relay.log"      2>&1 || true
    kubectl logs "$RELAY_POD" -n "$NAMESPACE" --all-containers --previous \
                                                > "$DIAG/pods/relay.prev.log" 2>&1 || true
  fi
else
  echo "[collect-diagnostics] kubectl not in PATH — cluster diagnostics skipped (toolchain step may not have run)" \
    > "$DIAG/kubectl-unavailable.txt"
fi

# Solo CLI logs (the JS process that drives the consensus deploy).
if [ -d "${HOME}/.solo/logs" ]; then
  cp -R "${HOME}/.solo/logs" "$DIAG/solo/" 2>/dev/null || true
fi

# Per-product runtime logs (port-forwards, relay values, yahcli per-spec logs
# from setup-hiero-besu / contract deploys).
for rl in "$PROJECT_DIR/clpr/runtime/logs"; do
  [ -d "$rl" ] && cp -R "$rl" "$DIAG/run-logs-$(basename "$(dirname "$(dirname "$rl")")")" 2>/dev/null || true
done

# Final port-forward state (helps explain "ECONNREFUSED on 50211" failures).
# :8546 is the dual-EVM besu2 port-forward; :8547/:8548 are further EVM port-forwards.
sudo apt-get install lsof
lsof -i :8545 -i :8546 -i :8547 -i :8548 -i :37546 -i :50211 -i :30303 > "$DIAG/port-forwards.txt" 2>&1 || true

# System info
lsb_release -a > "$DIAG/lsb_release.txt" 2>&1 || true

echo "[collect-diagnostics] done"
