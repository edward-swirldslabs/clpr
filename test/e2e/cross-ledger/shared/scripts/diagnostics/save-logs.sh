#!/bin/bash
set -euo pipefail

# Single timestamp shared by every file saved in this run
TIMESTAMP="$(date +%Y%m%d%H%M%S)"

# Resolve the logs directory relative to this script, not the current working dir.
# This script lives at shared/scripts/diagnostics, so the repo root is three
# levels up and the sibling checkouts are four levels up (repo root's parent).
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
LOGS_DIR="$SCRIPT_DIR/../../../logs/$TIMESTAMP"
mkdir -p "$LOGS_DIR"

# Sibling repositories whose commit hashes label the saved logs.
# Prefer the *_DIR env vars (set by create_work_clones during setup) so log
# names reflect the actual work-clone commits, not the reference repos.
PROJECT_DIR="$(cd "$SCRIPT_DIR/../../.." && pwd)"
PARENT_DIR="$(cd "$PROJECT_DIR/../../.." && pwd)"
HIERO_HASH="$(git -C "${HIERO_DIR:-$PARENT_DIR/hiero-consensus-node}" rev-parse HEAD)"
EVM_ENDPOINT_HASH="$(git -C "${CLPR_EVM_ENDPOINT_DIR:-$PARENT_DIR/clpr-evm-endpoint}" rev-parse HEAD)"
SMART_CONTRACTS_HASH="$(git -C "${CLPR_SMART_CONTRACTS_DIR:-$PARENT_DIR/clpr-smart-contracts}" rev-parse HEAD)"

# Build a log file path as: <timestamp>-<name>-<commit hash>.log
logfile() {
  local name="$1" hash="$2"
  echo "$LOGS_DIR/$TIMESTAMP-$name-$hash.log"
}

# Strip ANSI escape (color) codes from stdin so logs are saved as plain text
strip_ansi() {
  LC_ALL=C sed -E $'s/\x1b\\[[0-9;]*[A-Za-z]//g'
}

# Manifest recording the commit hashes used for this run
{
  echo "hiero-consensus-node $HIERO_HASH"
  echo "clpr-evm-endpoint $EVM_ENDPOINT_HASH"
  echo "clpr-smart-contracts $SMART_CONTRACTS_HASH"
} > "$LOGS_DIR/$TIMESTAMP-commit-hashes.log"

kubectl exec network-node1-0 -n default -c root-container -- \
  cat "/opt/hgcapp/services-hedera/HapiApp2.0/output/hgcaa.log" | strip_ansi > "$(logfile hgcaa "$HIERO_HASH")"

kubectl exec network-node1-0 -n default -c root-container -- \
  cat "/opt/hgcapp/services-hedera/HapiApp2.0/output/swirlds.log" | strip_ansi > "$(logfile swirlds "$HIERO_HASH")"

# Container stdout/stderr logs from the network-node1-0 pod
NODE_CONTAINERS=(
  root-container
  blockstream-uploader
  record-stream-uploader
  event-stream-uploader
  otel-collector
)
for container in "${NODE_CONTAINERS[@]}"; do
  kubectl logs network-node1-0 -n default -c "$container" | strip_ansi > "$(logfile "$container" "$HIERO_HASH")"
done

RELAY_POD=$(kubectl get pods -n default -o name | grep -o 'clpr-relay-[a-z0-9-]*' | head -n1)
kubectl logs "$RELAY_POD" -n default | strip_ansi > "$(logfile clpr-evm-endpoint "$EVM_ENDPOINT_HASH")"
