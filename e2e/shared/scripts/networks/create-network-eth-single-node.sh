#!/usr/bin/env bash
# Bring up ONE single-pod Ethereum proof-of-stake devnet (geth + nimbus): Sepolia's fork versions on the
# minimal preset (shared/scripts/networks/eth-genesis.sh), with the catalog entry's chain id. A stage-1
# primitive driven by the network catalog: load images, (re)install shared/charts/eth (a fresh genesis every
# run), wait for the first Gloas block, port-forward the execution RPC and the beacon API, and record
# <RELEASE>_BEACON_URL (ETH1_BEACON_URL for eth1, whose release name is its network id) in the generated
# state. Needs the kind cluster 'solo' and DEPLOYER_PRIVATE_KEY (its address is premined).
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=SCRIPTDIR/../helpers/helpers.sh
source "$HERE/../helpers/helpers.sh"
# shellcheck source=SCRIPTDIR/../helpers/set-env-vars.sh
source "$HERE/../helpers/set-env-vars.sh" "${PRODUCT:-clpr}"

RELEASE_NAME="eth1"; CHAIN_ID="11155111"; EL_HOST_PORT="8549"; BEACON_HOST_PORT="5052"
LOAD_IMAGES=1; IMAGE_ONLY=0
while [ $# -gt 0 ]; do
  case "$1" in
    --release-name) RELEASE_NAME="$2"; shift 2;;
    --chain-id) CHAIN_ID="$2"; shift 2;;
    --el-host-port) EL_HOST_PORT="$2"; shift 2;;
    --beacon-host-port) BEACON_HOST_PORT="$2"; shift 2;;
    --skip-image) LOAD_IMAGES=0; shift;;
    --image-only) IMAGE_ONLY=1; shift;;
    -h|--help) echo "usage: $(basename "$0") [--release-name eth1] [--chain-id 11155111] [--el-host-port 8549] [--beacon-host-port 5052] [--skip-image] [--image-only]"; exit 0;;
    *) echo "unknown arg: $1" >&2; exit 1;;
  esac
done

CHART="$SHARED_CHARTS_DIR/eth"
BEACON_URL="http://localhost:${BEACON_HOST_PORT}"

if [ "$LOAD_IMAGES" = "1" ]; then
  # The chart's values.yaml is the single source of the image pins.
  images=$(helm template eth-images "$CHART" | sed -n -E 's/^ *image: *"?([^"]+)"?$/\1/p' | sort -u)
  for image in $images; do
    echo "=== Step: Load image ${image} into kind cluster 'solo' ==="
    # Flatten the multi-arch manifest to the host platform first, else `kind load` fails on the
    # containerd image store ("content digest <other-arch> not found").
    echo "FROM ${image}" | docker_buildx_build --load -t "${image}" -
    kind load docker-image "${image}" --name solo
  done
fi

if [ "$IMAGE_ONLY" = "1" ]; then
  echo "Ethereum image preparation completed."
  exit 0
fi

echo "=== Step: Deploy Ethereum devnet ${RELEASE_NAME} ==="
kill_port "$EL_HOST_PORT"; kill_port "$BEACON_HOST_PORT"

# No persistent volume: a new pod is a new genesis, and every later stage assumes a clean chain.
if helm status "$RELEASE_NAME" --namespace "$NAMESPACE" >/dev/null 2>&1; then
  echo "=== Step: Reset existing Ethereum devnet ${RELEASE_NAME} ==="
  helm uninstall "$RELEASE_NAME" --namespace "$NAMESPACE" --wait
fi

# Fund the deployer in the execution genesis, as the Besu genesis does.
deployer_address=$(cd "$PROJECT_DIR" && node --input-type=module \
  -e 'import { Wallet } from "ethers"; console.log(new Wallet(process.argv[1]).address)' "$DEPLOYER_PRIVATE_KEY")

helm upgrade --install "$RELEASE_NAME" "$CHART" \
  --namespace "$NAMESPACE" \
  --set-file genesisScript="$HERE/eth-genesis.sh" \
  --set chainId="$CHAIN_ID" \
  --set "premine={${deployer_address}}"

echo "=== Step: Wait for ${RELEASE_NAME} to start (genesis + keystores + geth init) ==="
if ! kubectl rollout status "deployment/${RELEASE_NAME}" -n "$NAMESPACE" --timeout="$ETH_WAIT_TIMEOUT"; then
  # A pod stuck in Pending is a scheduling problem (e.g. "Insufficient cpu"), not a chain problem.
  kubectl get pods -l "app=${RELEASE_NAME}-eth" -n "$NAMESPACE" >&2 || true
  kubectl get events -n "$NAMESPACE" --field-selector involvedObject.kind=Pod --sort-by=.lastTimestamp 2>/dev/null \
    | grep "${RELEASE_NAME}-" | tail -5 >&2 || true
  exit 1
fi

echo "=== Step: Port-forward ${RELEASE_NAME} (execution RPC ${EL_HOST_PORT}, beacon API ${BEACON_HOST_PORT}) ==="
start_port_forward "${RELEASE_NAME} EL" "svc/${RELEASE_NAME}-rpc" "$EL_HOST_PORT" 8545 "$NAMESPACE" \
  "$RUN_LOGS_DIR/${RELEASE_NAME}-el-pf.log" "/tmp/clpr-e2e-${RELEASE_NAME}-el-pf.pid"
start_port_forward "${RELEASE_NAME} beacon" "svc/${RELEASE_NAME}-rpc" "$BEACON_HOST_PORT" 5052 "$NAMESPACE" \
  "$RUN_LOGS_DIR/${RELEASE_NAME}-beacon-pf.log" "/tmp/clpr-e2e-${RELEASE_NAME}-beacon-pf.pid"

# Past the Gloas fork, not just the first block: the execution layer only switches to Amsterdam there, and the
# deploy stage that follows fails on a pre-Amsterdam chain.
echo "=== Step: Wait for ${RELEASE_NAME}'s first Gloas block (up to ${ETH_FIRST_BLOCK_TIMEOUT_SEC}s) ==="
deadline=$(( $(date +%s) + ETH_FIRST_BLOCK_TIMEOUT_SEC ))
head=""
gloas_slot=""
while :; do
  if [ -z "$gloas_slot" ]; then
    gloas_slot=$(curl -s -m 10 "$BEACON_URL/eth/v1/config/spec" \
      | jq -r '(.data.GLOAS_FORK_EPOCH | tonumber) * (.data.SLOTS_PER_EPOCH | tonumber)' 2>/dev/null || true)
  fi
  head=$(curl -s -m 10 "$BEACON_URL/eth/v1/beacon/headers/head" | jq -r '.data.header.message.slot // empty' 2>/dev/null || true)
  if [ -n "$gloas_slot" ] && [ -n "$head" ] && [ "$head" -gt "$gloas_slot" ]; then break; fi
  if [ "$(date +%s)" -ge "$deadline" ]; then
    echo "ERROR: ${RELEASE_NAME} reached no block past the Gloas fork (slot ${gloas_slot:-?}) within ${ETH_FIRST_BLOCK_TIMEOUT_SEC}s (head slot '${head:-unreachable}')." >&2
    echo "  beacon (+ validators): kubectl logs deploy/${RELEASE_NAME} -c beacon -n ${NAMESPACE} --tail=50" >&2
    exit 1
  fi
  sleep 10
done
echo "head at slot ${head}, past the Gloas fork at slot ${gloas_slot}"

state_set_value "$STATE_FILE" "$(printf '%s' "$RELEASE_NAME" | tr '[:lower:]' '[:upper:]')_BEACON_URL" "$BEACON_URL"

echo "${RELEASE_NAME} ready (execution RPC http://localhost:${EL_HOST_PORT}, beacon API ${BEACON_URL})"
