#!/usr/bin/env bash
# Tear down the shared environment (both products share one kind cluster):
# port-forwards, relays, besu/eth, Solo/Hiero, PVCs, and the generated state
# stores + runtime logs. The user's .env is
# NEVER touched.
#
# Modes:
#   (default)      Keep the kind cluster, built images and ~/.solo for a fast
#                  next run; uninstall everything release-by-release.
#   --fast         Fast full reset: delete the kind cluster (instant wipe of ALL
#   TEARDOWN_FAST=1 in-cluster state) instead of the slow per-release uninstall,
#                  then clean the host-side leftovers a cluster delete can't.
#                  Keeps built images so the next setup skips the rebuild.
#   TEARDOWN_NUKE=1 Square-one: everything --fast does, plus the built images.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=SCRIPTDIR/../helpers/helpers.sh
source "$HERE/../helpers/helpers.sh"
PROJECT_DIR="$(resolve_project_dir)"

NAMESPACE="${NAMESPACE:-default}"
DEPLOYMENT_NAME="${HIERO_DEPLOYMENT:-clpr-e2e}"
KIND_CLUSTER="${KIND_CLUSTER:-solo}"

FAST="${TEARDOWN_FAST:-0}"
while [ $# -gt 0 ]; do
  case "$1" in
    --fast) FAST=1; shift;;
    -h|--help) echo "usage: teardown.sh [--fast]   (env: TEARDOWN_FAST=1, TEARDOWN_NUKE=1)"; exit 0;;
    *) echo "unknown arg: $1" >&2; exit 1;;
  esac
done

# Remove generated state stores + runtime logs. Leaves the user's .env untouched.
clear_generated_state() {
  echo "=== Clearing generated state + runtime logs (.env is left untouched) ==="
  rm -rf "${PROJECT_DIR}/clpr/runtime"
  # Delete everything in shared/runtime except the work-clones directory
  find "$PROJECT_DIR/shared/runtime" -mindepth 1 -maxdepth 1 ! -name work-clones -exec rm -rf {} +
  echo ""
}

# Kill host-side kubectl port-forwards (including our supervisors) + their pid
# files. The supervisors self-exit once the API server is gone, but pkill retires
# them immediately regardless of cluster state.
kill_port_forwards() {
  echo "=== Killing port-forward processes ==="
  for pat in "8545" "8546" "37546" "7546" "50211" "50212" "5551" "854[789]" "9545" "140[24]3" "14090" "5052"; do
    pkill -f "port-forward.*${pat}" 2>/dev/null && echo "Killed port-forward matching ${pat}." || true
  done
  rm -f /tmp/clpr-e2e-*-pf.pid /tmp/clpr-e2e-hapi-pf.pid /tmp/clpr-e2e-mirror-rest-pf.pid
  # The loopback alias for hiero1's advertised ClusterIP goes with the forward bound to it.
  loopback_alias_remove
  echo ""
}

# Delete the kind cluster if present. One shot wipes ALL in-cluster state.
delete_kind_cluster() {
  if command -v kind >/dev/null 2>&1 && kind get clusters 2>/dev/null | grep -qx "$KIND_CLUSTER"; then
    echo "Deleting kind cluster '$KIND_CLUSTER'..."
    kind delete cluster --name "$KIND_CLUSTER"
  else
    echo "Kind cluster '$KIND_CLUSTER' not present, skipping."
  fi
}

echo "============================================"
echo "  CLPR E2E Environment Teardown"
echo "============================================"
echo "NAMESPACE:        $NAMESPACE"
echo "DEPLOYMENT_NAME:  $DEPLOYMENT_NAME"
[ "$FAST" = "1" ] && echo "MODE:             fast (delete cluster + host cleanup, keep images)"
echo ""

if [ "${TEARDOWN_NUKE:-0}" = "1" ]; then
  # TEARDOWN_NUKE=1 resets the persistent state the default run keeps (square-one).
  echo "=== Step 1: Nuking persistent state (TEARDOWN_NUKE=1) ==="
  kill_port_forwards
  echo "Removing ~/.solo..."
  rm -rf "${HOME}/.solo"
  echo "Removing locally-built Docker images..."
  docker image rm -f clpr-relay:latest 2>/dev/null || true
  delete_kind_cluster
  echo ""
  clear_generated_state
  echo "Nuke complete."
elif [ "$FAST" = "1" ]; then
  # Fast full reset: skip the per-release helm/solo uninstalls (all redundant once
  # the cluster is deleted) and just delete the cluster, then clean host-side bits.
  kill_port_forwards
  echo "=== Deleting kind cluster (fast reset) ==="
  delete_kind_cluster
  echo ""
  echo "=== Removing ~/.solo (stale after cluster delete) ==="
  rm -rf "${HOME}/.solo"
  echo ""
  clear_generated_state
else
  # ── Step 2: Clear generated state + runtime logs (leave .env untouched) ────
  clear_generated_state

  # ── Step 3: Kill port-forward processes ────────────────────────────────────
  kill_port_forwards

  # ── Step 4: Uninstall clpr-relay releases ──────────────────────────────────
  echo "=== Step 4: Uninstalling clpr-relay Helm releases ==="
  # NOTE: these are Helm RELEASE names (see the `helm upgrade --install` calls in
  # relays-utils.lib.sh). The clpr-evm-endpoint chart's fullname helper appends the
  # chart name, so each release's Deployment/ConfigMap is named
  # "<release>-clpr-evm-endpoint" — do NOT use those Deployment names here, or
  # `helm status`/`helm uninstall` silently no-ops and the relay's ConfigMap (stale
  # connection IDs), Services, and release secret survive teardown. The Deployment
  # sweep below is the belt-and-suspenders.
  #
  # Every release named clpr-relay*: the fixed ones, and the clpr-relay-<on>-<peer> a
  # generated CLPR pair installs (clpr/lib/wiring/pairs.ts).
  RELAY_RELEASES="$(helm list --namespace "$NAMESPACE" --short 2>/dev/null | grep -E '^clpr-relay' || true)"
  [ -n "$RELAY_RELEASES" ] || echo "No clpr-relay releases found."
  for RELEASE in $RELAY_RELEASES; do
    helm uninstall "$RELEASE" --namespace "$NAMESPACE" || echo "$RELEASE: uninstall failed."
  done
  # Their Deployments are <release>-clpr-evm-endpoint; their signing Secrets are created with kubectl, so Helm leaves them behind.
  for DEPLOYMENT in $(kubectl get deployments --namespace "$NAMESPACE" --no-headers -o custom-columns=NAME:.metadata.name 2>/dev/null | grep -E '^clpr-relay' || true); do
    kubectl delete deployment "$DEPLOYMENT" --namespace "$NAMESPACE" --ignore-not-found 2>&1
  done
  for SECRET in $(kubectl get secrets --namespace "$NAMESPACE" --no-headers -o custom-columns=NAME:.metadata.name 2>/dev/null | grep -E '^clpr-relay.*-signing$' || true); do
    kubectl delete secret "$SECRET" --namespace "$NAMESPACE" --ignore-not-found 2>&1
  done

  # ── Step 5: Uninstall besu + Ethereum ──────────────────────────────────────
  echo ""
  echo "=== Step 5: Uninstalling besu + Ethereum Helm releases ==="
  for RELEASE in besu besu2 besu3 besu4 eth1; do
    helm status "$RELEASE" --namespace "$NAMESPACE" >/dev/null 2>&1 && helm uninstall "$RELEASE" --namespace "$NAMESPACE" || echo "$RELEASE not found."
  done
  kubectl delete statefulset besu besu2 besu3 besu4 --namespace "$NAMESPACE" --ignore-not-found 2>&1
  kubectl delete deployment eth1 --namespace "$NAMESPACE" --ignore-not-found 2>&1

  # ── Step 6: Delete Besu PVCs ───────────────────────────────────────────────
  echo ""
  echo "=== Step 6: Deleting Besu PersistentVolumeClaims ==="
  BESU_PVCS=$(kubectl get pvc --namespace "$NAMESPACE" --no-headers -o custom-columns=NAME:.metadata.name 2>/dev/null | grep -E "^(data-besu)" || echo "")
  for PVC in $BESU_PVCS; do
    [ -n "$PVC" ] && kubectl delete pvc "$PVC" --namespace "$NAMESPACE" --ignore-not-found && echo "Deleted PVC: $PVC"
  done

  # ── Step 7: Solo teardown ──────────────────────────────────────────────────
  echo ""
  echo "=== Step 7: Solo teardown ==="
  if ! command -v solo >/dev/null 2>&1; then
    echo "Warning: solo CLI not found; skipping Solo teardown."
  else
    CLUSTER_REF="${HIERO_CLUSTER_REF:-kind-solo}"
    echo "Stopping consensus nodes..."
    solo consensus node stop --deployment "$DEPLOYMENT_NAME" 2>/dev/null || echo "  (node stop failed or already stopped)"
    echo "Destroying Mirror Node..."
    solo mirror node destroy --deployment "$DEPLOYMENT_NAME" --cluster-ref "$CLUSTER_REF" -q --force 2>/dev/null || echo "  (mirror destroy failed or already destroyed)"
    echo "Destroying Block Node..."
    destroy_block_node "$NAMESPACE" "$DEPLOYMENT_NAME" "$CLUSTER_REF"
    echo "Sweeping orphan Hiero-side helm releases..."
    for release in relay-1 relay-1-ws mirror-1 haproxy-ingress-1 solo-shared-resources; do
      helm status "$release" --namespace "$NAMESPACE" >/dev/null 2>&1 && helm uninstall "$release" --namespace "$NAMESPACE" 2>&1 || true
    done
    kubectl delete deployment,service,configmap,pod \
      -l 'app.kubernetes.io/instance in (relay-1,relay-1-ws,mirror-1,solo-shared-resources)' \
      --namespace "$NAMESPACE" --ignore-not-found 2>&1
    echo "Reclaiming Mirror Node + shared-resources PVCs..."
    MIRROR_PVCS=$(kubectl get pvc --namespace "$NAMESPACE" --no-headers -o custom-columns=NAME:.metadata.name 2>/dev/null | grep -iE "(^mirror|postgres|solo-shared-resources)" || echo "")
    for PVC in $MIRROR_PVCS; do
      [ -n "$PVC" ] && kubectl delete pvc "$PVC" --namespace "$NAMESPACE" --ignore-not-found && echo "  Deleted PVC: $PVC"
    done
    echo "Destroying consensus network..."
    solo consensus network destroy --deployment "$DEPLOYMENT_NAME" --delete-pvcs --delete-secrets -q --force 2>/dev/null || echo "  (network destroy failed or already destroyed)"
    echo "Deleting Solo deployment..."
    solo deployment config delete --deployment "$DEPLOYMENT_NAME" 2>/dev/null || echo "  (deployment delete failed or already removed)"
    echo "Final sweep (consensus-side orphans)..."
    helm status solo-deployment --namespace "$NAMESPACE" >/dev/null 2>&1 && helm uninstall solo-deployment --namespace "$NAMESPACE" 2>&1 || true
    kubectl delete tenant.minio.min.io/minio --namespace "$NAMESPACE" --ignore-not-found 2>/dev/null || true
    CONSENSUS_PVCS=$(kubectl get pvc --namespace "$NAMESPACE" --no-headers -o custom-columns=NAME:.metadata.name 2>/dev/null | grep -E '^(hgcapp-|data0-minio-)' || echo "")
    for PVC in $CONSENSUS_PVCS; do
      [ -n "$PVC" ] && kubectl delete pvc "$PVC" --namespace "$NAMESPACE" --ignore-not-found && echo "  Deleted PVC: $PVC"
    done
    # The network destroy deletes the namespace, and the MinIO Operator's Helm release with it, but Helm never
    # deletes CRDs: Solo's next cluster setup then refuses the MinIO CRDs no release owns.
    helm status operator --namespace "$NAMESPACE" >/dev/null 2>&1 && helm uninstall operator --namespace "$NAMESPACE" --wait 2>&1
    for CRD in $(kubectl get crd -o name 2>/dev/null | grep -E '\.min\.io$' || true); do
      kubectl delete "$CRD" --ignore-not-found 2>&1
    done
    echo "Solo teardown complete."
  fi
fi

echo ""
echo "============================================"
echo "  CLPR E2E Environment Torn Down"
echo "============================================"
