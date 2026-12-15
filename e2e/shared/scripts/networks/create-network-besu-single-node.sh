#!/usr/bin/env bash
# Bring up ONE Besu QBFT network (idempotent). A stage-1 primitive
# driven by the network catalog (catalog/networks.ts) — the
# orchestrator passes the flags for besu1 / besu2. Extracted from the original
# monolithic setup.sh (deploy_besu_release + genesis + block-poll + port-forward).
# One validator by default; --validators <n> (at most 4) runs one pod per validator.
# --validator-selection contract keeps the set in a validator contract instead of the headers.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=SCRIPTDIR/../helpers/helpers.sh
source "$HERE/../helpers/helpers.sh"
# shellcheck source=SCRIPTDIR/../helpers/set-env-vars.sh
source "$HERE/../helpers/set-env-vars.sh" "${PRODUCT:-clpr}"

RELEASE_NAME="besu"; CHAIN_ID="31337"; HOST_PORT="8545"; VALIDATORS=1; VALIDATOR_SELECTION=header
IMAGE_ONLY=0; REMOTE_IMAGE=0

# The image to preload is the one the chart deploys. The chart pulls with IfNotPresent, so a preloaded
# tag it doesn't reference goes unused while the node pulls the real tag itself.
BESU_IMAGE="${BESU_IMAGE:-$(chart_image_ref besu)}"

while [ $# -gt 0 ]; do
  case "$1" in
    --release-name) RELEASE_NAME="$2"; shift 2;;
    --chain-id) CHAIN_ID="$2"; shift 2;;
    --host-port) HOST_PORT="$2"; shift 2;;
    --validators) VALIDATORS="$2"; shift 2;;
    --validator-selection) VALIDATOR_SELECTION="$2"; shift 2;;
    --remote-image) REMOTE_IMAGE=1; shift;;
    --image-only) IMAGE_ONLY=1; shift;;
    -h|--help) echo "usage: $(basename "$0") --release-name <n> --chain-id <id> --host-port <p> [--validators <n>] [--validator-selection header|contract] [--remote-image] [--image-only]"; exit 0;;
    *) echo "unknown arg: $1" >&2; exit 1;;
  esac
done

GENESIS_REL="shared/fixtures/genesis/${RELEASE_NAME}"
GENESIS_FILE="$PROJECT_DIR/$GENESIS_REL/genesis.json"
STATIC_NODES_FILE="$PROJECT_DIR/$GENESIS_REL/static-nodes.json"
KEYS_DIR="$PROJECT_DIR/$GENESIS_REL/keys"

if [ "$REMOTE_IMAGE" = "1" ]; then
  echo "=== Step: Load Besu image into kind cluster 'solo' ==="
  load_registry_image_into_kind "${BESU_IMAGE}"
fi

if [ "$IMAGE_ONLY" = "1" ]; then
  echo "Besu image preparation completed."
  exit 0
fi

echo "=== Step: Generate ${RELEASE_NAME} genesis (chainId ${CHAIN_ID}) ==="
kill_port "$HOST_PORT"
(cd "$PROJECT_DIR" && \
  BESU_CHAIN_ID="$CHAIN_ID" BESU_RELEASE_NAME="$RELEASE_NAME" BESU_NAMESPACE="$NAMESPACE" BESU_VALIDATOR_COUNT="$VALIDATORS" \
  BESU_VALIDATOR_SELECTION="$VALIDATOR_SELECTION" \
  BESU_GENESIS_OUT_DIR="$GENESIS_REL" npx tsx shared/scripts/networks/generate-besu-genesis.ts)

echo "=== Step: Deploy ${RELEASE_NAME} QBFT network via Helm ==="
helm_args=(
  upgrade --install "$RELEASE_NAME" "$SHARED_CHARTS_DIR/besu"
  --namespace "$NAMESPACE"
  --set-file genesis.file="$GENESIS_FILE"
  --set-file staticNodes.file="$STATIC_NODES_FILE"
  --set "replicaCount=$VALIDATORS"
  --wait
)
# Pod <release>-<i> runs validator i's key.
for ((i = 0; i < VALIDATORS; i++)); do
  helm_args+=(--set "validatorKeys[$i]=$(cat "$KEYS_DIR/validator$i.key")")
done
if ! helm "${helm_args[@]}" --timeout "$HELM_WAIT_TIMEOUT"; then
  echo "First Helm deploy for '$RELEASE_NAME' failed; diagnostics + one retry..."
  kubectl get pods -n "$NAMESPACE" -l "app=${RELEASE_NAME}-besu" -o wide || true
  kubectl describe statefulset "$RELEASE_NAME" -n "$NAMESPACE" || true
  kubectl get events -n "$NAMESPACE" --sort-by=.lastTimestamp | tail -n 80 || true
  helm "${helm_args[@]}" --timeout "$HELM_WAIT_RETRY_TIMEOUT"
fi

echo "=== Step: Wait for ${RELEASE_NAME} block production ==="
start_port_forward "$RELEASE_NAME" "svc/${RELEASE_NAME}-rpc" "$HOST_PORT" 8545 "$NAMESPACE" \
  "$RUN_LOGS_DIR/${RELEASE_NAME}-pf.log" "/tmp/clpr-e2e-${RELEASE_NAME}-pf.pid"

attempt=0
while [ "$attempt" -lt "$BESU_BLOCK_POLL_MAX_ATTEMPTS" ]; do
  block=$(curl -s -X POST "http://localhost:${HOST_PORT}" \
    -H 'Content-Type: application/json' \
    -d '{"jsonrpc":"2.0","method":"eth_blockNumber","params":[],"id":1}' \
    2>/dev/null | grep -o '"result":"0x[^"]*"' | grep -o '0x[^"]*' || echo "0x0")
  block_dec=$(printf "%d" "$block" 2>/dev/null || echo "0")
  echo "  ${RELEASE_NAME} current block: $block_dec"
  if [ "$block_dec" -gt 0 ]; then
    echo "${RELEASE_NAME} is producing blocks (block $block_dec)."
    break
  fi
  attempt=$((attempt + 1))
  if [ "$attempt" -ge "$BESU_BLOCK_POLL_MAX_ATTEMPTS" ]; then
    echo "Error: ${RELEASE_NAME} did not produce blocks after ${BESU_BLOCK_POLL_MAX_ATTEMPTS} attempts." >&2
    exit 1
  fi
  sleep "$BESU_BLOCK_POLL_INTERVAL_SEC"
done

echo "${RELEASE_NAME} ready at http://localhost:${HOST_PORT}"
