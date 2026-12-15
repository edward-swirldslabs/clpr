#!/usr/bin/env bash
# Bring up ONE single-node Hiero (Solo) consensus network.
# Builds hiero-consensus-node + yahcli, stages the pre-built TSS genesis, deploys via Solo,
# and port-forwards HAPI gRPC.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=SCRIPTDIR/../helpers/helpers.sh
source "$SCRIPT_DIR/../helpers/helpers.sh"
# shellcheck source=SCRIPTDIR/../helpers/set-env-vars.sh
source "$SCRIPT_DIR/../helpers/set-env-vars.sh" "${PRODUCT:-clpr}"
# shellcheck source=SCRIPTDIR/../helpers/wraps.sh
source "$SCRIPT_DIR/../helpers/wraps.sh"

# We should fix all the default component versions and don't let solo decide those values, if we want reproducible tests.
# CN_RELEASE_TAG only selects Solo's chart and version-gated steps (the newest gate is v0.74.0):
# the node runs the local build of hiero-consensus-node, whatever its own version.
CN_RELEASE_TAG="${HIERO_RELEASE_TAG:-v0.77.2}"
# The block node must verify the node's TSS proofs (e2e_hiero_component_tag).
BN_RELEASE_TAG="${BN_RELEASE_TAG:-$(e2e_hiero_component_tag block-node)}"

DEPLOYMENT_NAME="${HIERO_DEPLOYMENT:-clpr-e2e}"
BUILD_HIERO=1
ONLY_WRAPS=0
while [ $# -gt 0 ]; do
  case "$1" in
    --deployment) DEPLOYMENT_NAME="$2"; shift 2;;
    --role) shift 2;;  # accepted for catalog symmetry; the Solo path takes no role
    --skip-build) BUILD_HIERO=0; shift;;
    --only-wraps) ONLY_WRAPS=1; BUILD_HIERO=0; shift;;
    -h|--help) echo "usage: $(basename "$0") [--deployment <n>] [--skip-build] [--only-wraps]"; exit 0;;
    *) echo "unknown arg: $1" >&2; exit 1;;
  esac
done

NAMESPACE="${HIERO_NAMESPACE:-$NAMESPACE}"
CLUSTER_REF="${HIERO_CLUSTER_REF:-kind-solo}"
KUBE_CONTEXT="${HIERO_KUBE_CONTEXT:-kind-solo}"
NODE_ALIASES="node1"
export WRAPS_DIRECTORY_NAME=wraps-v1.0.0
export TSS_LIB_WRAPS_ARTIFACTS_FOLDER_NAME=wraps-v1.0.0

# Path defaults — override via env to suit your local checkout layout.
export SOLO_APPLICATION_PROPERTIES="${SOLO_APPLICATION_PROPERTIES:-$SHARED_FIXTURES_DIR/solo-application.properties}"
if [ ! -f "$SOLO_APPLICATION_PROPERTIES" ]; then
  echo "SOLO_APPLICATION_PROPERTIES does not exist: $SOLO_APPLICATION_PROPERTIES" >&2
  exit 1
fi
export HIERO_DATA_DIR="${HIERO_DATA_DIR:-$HIERO_DIR/hedera-node/data}"
# Pre-built TSS genesis-network.json staged into HIERO_DATA_DIR/genesis-tss so
# Solo's --local-build-path uploads it to the node (committed gzipped in shared/fixtures:
# see shared/fixtures/hiero-single-node-tss/README.md).
HIERO_GENESIS_TSS_DIR="$SHARED_FIXTURES_DIR/hiero-single-node-tss"
export HIERO_GENESIS_TSS_FILE="${HIERO_GENESIS_TSS_FILE:-$HIERO_GENESIS_TSS_DIR/genesis-network.json}"
export HIERO_GENESIS_TSS_FILE_GZ="${HIERO_GENESIS_TSS_FILE_GZ:-$HIERO_GENESIS_TSS_DIR/genesis-network.json.gz}"

print_elapsed # reset timer for the prerequisite checks below
ensure_prerequisites
print_elapsed "to check prerequisites."

# Build the Hiero repo (hedera-node data via --local-build-path) + yahcli (used by the
# CLPR connection wiring). checkout_ref resolves the ref from e2e-refs.json
# (branch tracks the tip, SHA pins exactly, SKIP leaves the working tree as-is).
HIERO_BUILD_PID=""
WRAPS_STAGING_PID=""
cleanup_on_exit() {
  [ -z "$HIERO_BUILD_PID" ] || kill "$HIERO_BUILD_PID" 2>/dev/null || true
  [ -z "$WRAPS_STAGING_PID" ] || kill "$WRAPS_STAGING_PID" 2>/dev/null || true
}
trap cleanup_on_exit EXIT
if [ "$BUILD_HIERO" = "1" ]; then
  echo "=== Step: Build hiero-consensus-node + yahcli ==="
  if ! isRunningAsGitHubActions; then
    hiero_ref="$(resolve_ref hiero-consensus-node)"
    checkout_ref "$HIERO_DIR" "$hiero_ref" hiero-consensus-node
    print_elapsed "to checkout hiero-consensus-node @ $hiero_ref."
  fi
  # The Hiero build currently configures tasks across projects via allprojects, which is
  # incompatible with Isolated Projects. Keep the configuration cache enabled, but disable
  # project isolation for this provisioning build so the E2E scenarios can reach execution.
  # Runs in the background: only `consensus node setup` needs its output, so the wraps
  # download and the Solo network deploy proceed meanwhile. Its log is printed on completion.
  HIERO_BUILD_LOG="$(mktemp "${TMPDIR:-/tmp}/hiero-build.XXXXXX")"
  (cd "$HIERO_DIR" &&\
  exec ./gradlew :app:assemble :yahcli:copyYahCli -x test --no-daemon --parallel --build-cache --configuration-cache -Dorg.gradle.unsafe.isolated-projects=false --configure-on-demand ) \
    > "$HIERO_BUILD_LOG" 2>&1 &
  HIERO_BUILD_PID=$!
  echo "Hiero + yahcli build started in the background (pid $HIERO_BUILD_PID)."
fi

if [ "$ONLY_WRAPS" = "1" ]; then
  stage_wraps_keys
  echo "Wraps preparation complete (--only-wraps); skipping Hiero network deployment."
  exit 0
fi
# Only `consensus network deploy` needs the WRAPS keys, so their download (see wraps.sh) overlaps
# the teardown, Solo config and key generation. The log is printed once the staging is awaited.
WRAPS_STAGING_LOG="$(mktemp "${TMPDIR:-/tmp}/clpr-wraps-staging.XXXXXX")"
stage_wraps_keys > "$WRAPS_STAGING_LOG" 2>&1 &
WRAPS_STAGING_PID=$!
echo "wraps staging started in the background (pid $WRAPS_STAGING_PID)."

echo "=== Setting up Hiero network via Solo ==="

echo "=== Step: Deploy Hiero via Solo ==="

# Tear down any prior solo deployment to guarantee a clean slate.
# Skip this with HIERO_PRESERVE=1 when iterating
# against an already-healthy network.
if [ "${HIERO_PRESERVE:-0}" != "1" ]; then
  print_elapsed # reset timer for the teardown steps below
  echo "Tearing down any prior Hiero state (set HIERO_PRESERVE=1 to skip)..."
  if helm list -n "$NAMESPACE" --short 2>/dev/null | grep -qE '^relay-1$'; then
    solo relay node destroy --deployment "$DEPLOYMENT_NAME" -i "$NODE_ALIASES" -q 2>/dev/null \
      || echo "  relay destroy returned non-zero, continuing"
  else
    echo "  no prior relay to destroy"
  fi
  if helm list -n "$NAMESPACE" --short 2>/dev/null | grep -qE '^mirror-1$'; then
    solo mirror node destroy --deployment "$DEPLOYMENT_NAME" --cluster-ref "$CLUSTER_REF" -q --force 2>/dev/null \
      || echo "  mirror destroy returned non-zero, continuing"
  else
    echo "  no prior mirror to destroy"
  fi
  destroy_block_node "$NAMESPACE" "$DEPLOYMENT_NAME" "$CLUSTER_REF"
  if helm list -n "$NAMESPACE" --short 2>/dev/null | grep -qE '^network-'; then
    solo consensus network destroy \
      --deployment "$DEPLOYMENT_NAME" \
      --delete-pvcs \
      --delete-secrets \
      -q --force 2>/dev/null \
      || echo "  consensus network destroy returned non-zero, continuing"
  else
    echo "  no prior consensus network to destroy"
  fi
  _deployment_list=$(solo deployment config list -q 2>/dev/null) || true
  if echo "$_deployment_list" | grep -qF "$DEPLOYMENT_NAME"; then
    solo deployment config delete --deployment "$DEPLOYMENT_NAME" -q >/dev/null 2>&1 \
      || echo "  deployment config delete returned non-zero, continuing"
  else
    echo "  no prior deployment config to delete"
  fi
  unset _deployment_list
  # Belt-and-suspenders: ensure any orphan helm releases from past solo
  # versions don't linger. Keep prometheus-operator-crds; it is cluster-wide
  # plumbing that Solo can reuse.
  for release in relay-1 relay-1-ws mirror-1 haproxy-ingress-1 solo-deployment solo-shared-resources; do
    helm uninstall "$release" --namespace "$NAMESPACE" 2>/dev/null || true
  done
  kubectl delete tenant.minio.min.io/minio --namespace "$NAMESPACE" --ignore-not-found 2>/dev/null || true
  # Restart the MinIO operator. Long-lived operator pods sometimes wedge into a
  # "no pool is initialized" loop after watching the API server drop the
  # tenant: the next deploy recreates the tenant but the stale operator
  # never provisions its pool, and Solo's "Check MinIO" step then times out at
  # 900 attempts. Restarting here costs ~5s and avoids that 75-minute hang.
  kubectl rollout restart deployment/minio-operator -n solo-setup 2>/dev/null || true
  kubectl rollout status deployment/minio-operator -n solo-setup --timeout="$HIERO_MINIO_ROLLOUT_TIMEOUT" 2>/dev/null || true
  kubectl delete configmap solo-remote-config --namespace "$NAMESPACE" --ignore-not-found 2>/dev/null || true
  _pvcs=$(kubectl get pvc --namespace "$NAMESPACE" -o name 2>/dev/null \
    | grep -E 'persistentvolumeclaim/(hgcapp-|data0-minio-|data-solo-shared-resources-)' \
    || true)
  [ -n "$_pvcs" ] && printf '%s\n' "$_pvcs" | xargs kubectl delete --namespace "$NAMESPACE" || true
  unset _pvcs
  print_elapsed "to tear down prior Hiero state."
fi

# Deploy the Hiero network imperatively via Solo (single node).
#
# We drive the deploy with explicit `solo` commands instead of `one-shot falcon deploy`
# so we can override what the network loads at genesis. The node is given a pre-built TSS
# genesis-network.json (which already contains the TSS/WRAPS proof, so the node does NOT
# have to construct it) plus a fixed node admin key, for a reproducible network.

# DEBUG logging: ship a custom log4j2.xml at deploy time so the node boots in DEBUG
# (disable with CLPR_DEBUG_LOGGING=false; Solo then uses its built-in default).
CLPR_DEBUG_LOGGING="${CLPR_DEBUG_LOGGING:-true}"
DEBUG_LOG4J2_XML="$SHARED_FIXTURES_DIR/log4j2-clpr-debug.xml"
LOG4J2_ARGS=()
if [ "$CLPR_DEBUG_LOGGING" = "true" ] && [ -f "$DEBUG_LOG4J2_XML" ]; then
  echo "CLPR DEBUG logging enabled at deploy time via --log4j2-xml (disable with CLPR_DEBUG_LOGGING=false)"
  LOG4J2_ARGS=(--log4j2-xml "$DEBUG_LOG4J2_XML")
fi

# Pin the node admin key so the deploy is reproducible. The consensus node reads its admin
# key from data/config/node-admin-keys.json (uploaded by Solo via --local-build-path); it must
# match the adminKey embedded in the committed genesis-network.json. The Hiero build
# normally already places it there, so only stage the canonical fixed key when it is missing.
HIERO_NODE_ADMIN_KEYS_SRC="${HIERO_NODE_ADMIN_KEYS_SRC:-$HIERO_DIR/hedera-node/configuration/dev/node-admin-keys.json}"
NODE_ADMIN_KEYS_DEST="$HIERO_DATA_DIR/config/node-admin-keys.json"
if [ -f "$NODE_ADMIN_KEYS_DEST" ]; then
  echo "Node admin key already present at $NODE_ADMIN_KEYS_DEST; skipping copy."
else
  [ -f "$HIERO_NODE_ADMIN_KEYS_SRC" ] || { echo "Missing node admin keys: $HIERO_NODE_ADMIN_KEYS_SRC"; exit 1; }
  echo "Pinning fixed node admin key from $HIERO_NODE_ADMIN_KEYS_SRC"
  cp "$HIERO_NODE_ADMIN_KEYS_SRC" "$NODE_ADMIN_KEYS_DEST"
fi

# The committed gossip signing keypair MUST match the self-signed gossipCaCertificate
# (CN=s-node1) embedded in genesis-network.json — otherwise the node aborts at startup with
# "The signing certificate does not match the signing private key". We require both files
# here and pin them into Solo's cache after keygen (see below).
HIERO_NODE_GOSSIP_KEYS_DIR="${HIERO_NODE_GOSSIP_KEYS_DIR:-$SHARED_FIXTURES_DIR/hiero-single-node-tss/keys}"
SOLO_CACHE_DIR="${SOLO_CACHE_DIR:-$HOME/.solo/cache}"
for k in s-private-node1.pem s-public-node1.pem; do
  [ -f "$HIERO_NODE_GOSSIP_KEYS_DIR/$k" ] || {
    echo "Missing gossip key: $HIERO_NODE_GOSSIP_KEYS_DIR/$k"
    echo "  (must be the keypair whose self-signed cert == genesis-network.json gossipCaCertificate)"
    exit 1
  }
done

# Local Solo config, deployment, and cluster wiring. The default teardown
# leaves ~/.solo in place; only TEARDOWN_NUKE=1 wipes it.
print_elapsed # reset timer for the deploy steps below
solo cluster-ref config connect --cluster-ref "$CLUSTER_REF" --context "$KUBE_CONTEXT" -q
solo deployment config create --deployment "$DEPLOYMENT_NAME" --namespace "$NAMESPACE" --realm 0 --shard 0 -q
solo deployment cluster attach --deployment "$DEPLOYMENT_NAME" --cluster-ref "$CLUSTER_REF" --num-consensus-nodes 1 -q
solo cluster-ref config setup --cluster-ref "$CLUSTER_REF" --cluster-setup-namespace "$NAMESPACE" -q

# Generate gossip + gRPC TLS keys into the Solo cache, then OVERWRITE the gossip signing
# keypair with the committed one so it matches the genesis. `consensus network deploy` copies
# whatever gossip keys are in the cache into the node; the gRPC TLS keys (not part of the
# network identity) keep the freshly generated values.
solo keys consensus generate --deployment "$DEPLOYMENT_NAME" --gossip-keys --tls-keys -q
echo "Pinning committed gossip signing keypair from $HIERO_NODE_GOSSIP_KEYS_DIR"
cp "$HIERO_NODE_GOSSIP_KEYS_DIR/s-private-node1.pem" \
   "$HIERO_NODE_GOSSIP_KEYS_DIR/s-public-node1.pem" \
   "$SOLO_CACHE_DIR/keys/"
print_elapsed "to set up Solo config, deployment, and cluster wiring."

# The deploy reads the WRAPS keys from SOLO_WRAPS_KEY_PATH.
print_elapsed # reset timer for the wraps staging wait below
wraps_rc=0
wait "$WRAPS_STAGING_PID" || wraps_rc=$?
WRAPS_STAGING_PID=""
cat "$WRAPS_STAGING_LOG"
rm -f "$WRAPS_STAGING_LOG"
[ "$wraps_rc" -eq 0 ] || { echo "wraps staging failed (exit $wraps_rc)" >&2; exit 1; }
print_elapsed "waiting for the wraps staging."

# The block node is deployed before the consensus network, so Solo cannot yet tell the network
# uses TSS/WRAPS: --block-node-tss-overlay forces the TSS values (2Gi memory, 512m heap). Without
# them the default 160Mi/-Xmx24m block node hits OOM on the first blocks, stops acknowledging,
# and the consensus node back-pressures until it stops handling transactions.
solo block node add --block-node-version "$BN_RELEASE_TAG" \
  --consensus-node-version "$CN_RELEASE_TAG" --block-node-tss-overlay \
  --deployment "$DEPLOYMENT_NAME" --cluster-ref "$CLUSTER_REF" -q
print_elapsed "to install the block node."

# The genesis TSS state is injected into the node, so block 0 has no LedgerIdPublication and the
# block node would reject every block with MISSING_VERIFICATION_DATA. Seed its TSS bootstrap file
# (read at startup, hence the restart); until it accepts blocks the consensus node back-pressures
# and stops handling transactions.
BLOCK_NODE_TSS_BOOTSTRAP_FILE="$(mktemp)"
(cd "$PROJECT_DIR" && \
  npx tsx shared/scripts/networks/write-genesis-tss-bootstrap.ts --block-node-json "$BLOCK_NODE_TSS_BOOTSTRAP_FILE")
kubectl -n "$NAMESPACE" cp "$BLOCK_NODE_TSS_BOOTSTRAP_FILE" \
  block-node-1-0:/opt/hiero/block-node/application-state/tss-bootstrap-roster.json -c block-node-server
rm -f "$BLOCK_NODE_TSS_BOOTSTRAP_FILE"
kubectl -n "$NAMESPACE" rollout restart statefulset/block-node-1
kubectl -n "$NAMESPACE" rollout status statefulset/block-node-1 --timeout=120s
print_elapsed "to seed the block node TSS bootstrap data."

# Deploy the network, set up + start the node (staked so the mirror reports non-zero
# stake and /network/fees).
solo consensus network deploy --consensus-node-version "$CN_RELEASE_TAG" \
  --deployment "$DEPLOYMENT_NAME" --application-properties "$SOLO_APPLICATION_PROPERTIES" \
  ${LOG4J2_ARGS[@]+"${LOG4J2_ARGS[@]}"} --wraps --wraps-key-path "$SOLO_WRAPS_KEY_PATH" -q
print_elapsed "to deploy Hiero network via Solo."

# node setup uploads HIERO_DATA_DIR, which the build writes; everything above runs meanwhile.
if [ -n "$HIERO_BUILD_PID" ]; then
  print_elapsed # reset timer for the build wait below
  build_rc=0
  wait "$HIERO_BUILD_PID" || build_rc=$?
  HIERO_BUILD_PID=""
  cat "$HIERO_BUILD_LOG"
  rm -f "$HIERO_BUILD_LOG"
  [ "$build_rc" -eq 0 ] || { echo "Hiero build failed (exit $build_rc)" >&2; exit 1; }
  [ -x "$HIERO_DIR/hedera-node/yahcli/yahcli" ] && [ -f "$HIERO_DIR/hedera-node/yahcli/yahcli.jar" ] \
    || { echo "yahcli build failed — launcher or jar missing" >&2; exit 1; }
  print_elapsed "waiting for the Hiero + yahcli build (started at the top)."
fi

# Pin the node admin key so the deploy is reproducible. The consensus node reads its admin
# key from data/config/node-admin-keys.json (uploaded by Solo via --local-build-path); it must
# match the adminKey embedded in the committed genesis-network.json. The Hiero build
# normally already places it there, so only stage the canonical fixed key when it is missing.
HIERO_NODE_ADMIN_KEYS_SRC="${HIERO_NODE_ADMIN_KEYS_SRC:-$HIERO_DIR/hedera-node/configuration/dev/node-admin-keys.json}"
NODE_ADMIN_KEYS_DEST="$HIERO_DATA_DIR/config/node-admin-keys.json"
if [ -f "$NODE_ADMIN_KEYS_DEST" ]; then
  echo "Node admin key already present at $NODE_ADMIN_KEYS_DEST; skipping copy."
else
  [ -f "$HIERO_NODE_ADMIN_KEYS_SRC" ] || { echo "Missing node admin keys: $HIERO_NODE_ADMIN_KEYS_SRC"; exit 1; }
  echo "Pinning fixed node admin key from $HIERO_NODE_ADMIN_KEYS_SRC"
  cp "$HIERO_NODE_ADMIN_KEYS_SRC" "$NODE_ADMIN_KEYS_DEST"
fi

# Stage the pre-built TSS genesis-network.json so Solo's --local-build-path (`consensus node
# setup`) uploads it to the node at data/genesis-tss/. The node loads it at startup because
# networkAdmin.upgradeSysFilesLoc (set in solo-application.properties) points there. A
# dedicated dir avoids Solo's own generated data/config/genesis-network.json overwriting it.
# The staged copy is removed on exit to keep the Hiero checkout clean.
GENESIS_TSS_STAGE_DIR="$HIERO_DATA_DIR/genesis-tss"
mkdir -p "$GENESIS_TSS_STAGE_DIR"
if [ -f "$HIERO_GENESIS_TSS_FILE" ]; then
  echo "Staging TSS genesis-network.json from $HIERO_GENESIS_TSS_FILE"
  cp "$HIERO_GENESIS_TSS_FILE" "$GENESIS_TSS_STAGE_DIR/genesis-network.json"
elif [ -f "$HIERO_GENESIS_TSS_FILE_GZ" ]; then
  echo "Staging TSS genesis-network.json (gunzip from $HIERO_GENESIS_TSS_FILE_GZ)"
  gzip -dc "$HIERO_GENESIS_TSS_FILE_GZ" > "$GENESIS_TSS_STAGE_DIR/genesis-network.json" \
    || { echo "Failed to gunzip $HIERO_GENESIS_TSS_FILE_GZ"; exit 1; }
else
  echo "Missing TSS genesis-network.json: ${HIERO_GENESIS_TSS_FILE}[.gz]"; exit 1
fi

# The node derives its CLPR endpoint manifest from its own address-book service endpoint,
# and every peer dials what the manifest says: the Besu relays in the cluster. A Solidity
# endpoint is a numeric IP. On Linux the address is the Docker bridge gateway, which the kind
# pods route to and the host owns, so a port-forward bound to it serves them and nothing
# needs root (a CI pod has no CAP_NET_ADMIN). Elsewhere (Docker Desktop) the gateway isn't
# the host's: advertise the ClusterIP of haproxy-node1-svc, which the pods dial directly, so
# it needs no forward and no root. The committed fixture carries the 127.0.0.1 port it was
# generated on, which nothing can reach. Only node.serviceEndpoint changes: the roster
# entry, which the TSS ledger id commits to, is left untouched.
if [ "$(uname -s)" = "Linux" ]; then
  HIERO_BRIDGE_GATEWAY_IP="$(docker network inspect bridge -f '{{ (index .IPAM.Config 0).Gateway }}' 2>/dev/null || true)"
  HIERO_BRIDGE_GATEWAY_IP="${HIERO_BRIDGE_GATEWAY_IP:-172.17.0.1}"
fi
# Whether the host serves the advertised address with port-forwards.
HIERO_HOST_SERVES_ADVERTISED=1
if [ -z "${HIERO_ADVERTISED_HOST:-}" ]; then
  if [ "$(uname -s)" = "Linux" ]; then
    HIERO_ADVERTISED_HOST="$HIERO_BRIDGE_GATEWAY_IP"
  else
    HIERO_ADVERTISED_HOST="$(kubectl -n "$NAMESPACE" get svc haproxy-node1-svc -o jsonpath='{.spec.clusterIP}')"
    HIERO_HOST_SERVES_ADVERTISED=0
  fi
fi
HIERO_ADVERTISED_PORT="${HIERO_ADVERTISED_PORT:-50211}"
HIERO_ADVERTISED_TLS_PORT="${HIERO_ADVERTISED_TLS_PORT:-50212}"
[[ "$HIERO_ADVERTISED_HOST" =~ ^([0-9]{1,3})\.([0-9]{1,3})\.([0-9]{1,3})\.([0-9]{1,3})$ ]] \
  || { echo "The advertised Hiero address '$HIERO_ADVERTISED_HOST' is not a numeric IPv4 address"; exit 1; }
# ipAddressV4 is the four bytes, base64 encoded (the fixture's 127.0.0.1 is "fwAAAQ==").
HIERO_ADVERTISED_IPV4_B64="$(printf "$(printf '\\%03o\\%03o\\%03o\\%03o' \
  "${BASH_REMATCH[1]}" "${BASH_REMATCH[2]}" "${BASH_REMATCH[3]}" "${BASH_REMATCH[4]}")" | base64)"
# The exit covers a failing jq or mv alike.
# shellcheck disable=SC2015
jq --arg ip "$HIERO_ADVERTISED_IPV4_B64" --argjson port "$HIERO_ADVERTISED_PORT" \
  '.nodeMetadata[].node.serviceEndpoint = [{ipAddressV4: $ip, port: $port}]' \
  "$GENESIS_TSS_STAGE_DIR/genesis-network.json" > "$GENESIS_TSS_STAGE_DIR/genesis-network.json.tmp" \
  && mv "$GENESIS_TSS_STAGE_DIR/genesis-network.json.tmp" "$GENESIS_TSS_STAGE_DIR/genesis-network.json" \
  || { echo "Failed to set the advertised service endpoint in genesis-network.json"; exit 1; }
echo "hiero1 advertises $HIERO_ADVERTISED_HOST:$HIERO_ADVERTISED_PORT"

# Note: endpoint signing keys are deprecated, and therefore no longer used here

trap 'rm -rf "$GENESIS_TSS_STAGE_DIR"' EXIT

solo consensus node setup --consensus-node-version "$CN_RELEASE_TAG" \
  --deployment "$DEPLOYMENT_NAME" --local-build-path "$HIERO_DATA_DIR" -q
print_elapsed "to set up Hiero single-node via Solo."

# Solo's default of 3 consecutive gRPC successes is conservative for a single local node. Solo's
# SOLO_TSS_TIMEOUT_AFTER_READY_SECONDS cannot shorten the 10s "Wait for TSS": Solo never loads the
# environment config source, so that alias is ignored.
NETWORK_NODE_GRPC_READINESS_REQUIRED_SUCCESSES="${NETWORK_NODE_GRPC_READINESS_REQUIRED_SUCCESSES:-1}" \
solo consensus node start --deployment "$DEPLOYMENT_NAME" \
  --stake-amounts 100 --wraps-key-path "$SOLO_WRAPS_KEY_PATH" --force-port-forward -q
print_elapsed "to start Hiero single-node via Solo."

# Wait for the core Hiero pods to be ready.
echo "Waiting for the consensus node to be ready..."
kubectl wait --for=condition=ready "pod/network-node1-0" --namespace "$NAMESPACE" --timeout="$HIERO_NODE_READY_TIMEOUT" 2>/dev/null || true
print_elapsed "for the consensus node to be ready."

# A redeploy gives haproxy-node1-svc a new ClusterIP. Drop the one a previous run
# persisted, or init-core hiero1 would read it back as an explicit override and
# seed the relay with a dead address.
state_set_value "$STATE_FILE" HIERO_HAPI_IP ""

# Port-forward HAPI gRPC port 50211 so yahcli can reach the consensus
# node from the host. Solo only auto-forwards the JSON-RPC relay; yahcli speaks
# HAPI directly. We bind 127.0.0.1:50211 → svc/haproxy-node1-svc:50211. The PID
# is dropped in /tmp so teardown.sh can clean it up.
start_port_forward "HAPI gRPC" "svc/haproxy-node1-svc" 50211 50211 "$NAMESPACE" \
  "$RUN_LOGS_DIR/hapi-port-forward.log" /tmp/clpr-e2e-hapi-pf.pid
print_elapsed "to port-forward HAPI gRPC"

if [ "$HIERO_HOST_SERVES_ADVERTISED" = 1 ]; then
  # Serve the address Hiero's manifest lists with a forward bound to it. Teardown removes it.
  start_port_forward "HAPI gRPC (advertised)" "svc/haproxy-node1-svc" "$HIERO_ADVERTISED_PORT" 50211 "$NAMESPACE" \
    "$RUN_LOGS_DIR/hapi-advertised-port-forward.log" /tmp/clpr-e2e-hapi-advertised-pf.pid "$HIERO_ADVERTISED_HOST"
  # The node advertises its HAPI TLS port (grpc.tlsPort, 50212) and certificate in its manifest, and
  # peers dial TLS exactly when the certificate is non-empty: serve that port on the same address.
  # Forward the node's own service: haproxy's 50212 listener has no certificate, so it answers a TLS
  # client in plaintext.
  start_port_forward "HAPI TLS (advertised)" "svc/network-node1" "$HIERO_ADVERTISED_TLS_PORT" 50212 "$NAMESPACE" \
    "$RUN_LOGS_DIR/hapi-advertised-tls-port-forward.log" /tmp/clpr-e2e-hapi-advertised-tls-pf.pid "$HIERO_ADVERTISED_HOST"
fi
state_set_value "$STATE_FILE" HIERO_ADVERTISED_IP "$HIERO_ADVERTISED_HOST"
state_set_value "$STATE_FILE" HIERO_ADVERTISED_HOST_SERVED "$HIERO_HOST_SERVES_ADVERTISED"
print_elapsed "to port-forward the advertised HAPI addresses"

# The node's certificate is self-signed, so a relay accepts it only by its SHA-384 hash over the PEM
# text (the form the mirror node publishes as node_cert_hash). Read it from the node, which serves
# whatever certificate Solo installed, and record it for the relay installs of stage 2.
HIERO_NODE_CERT_PEM="$(kubectl -n "$NAMESPACE" exec network-node1-0 -c root-container -- \
  cat /opt/hgcapp/services-hedera/HapiApp2.0/hedera.crt)" \
  || { echo "Failed to read the node's HAPI TLS certificate"; exit 1; }
HIERO_NODE_CERT_HASH="0x$(printf '%s\n' "$HIERO_NODE_CERT_PEM" | openssl dgst -sha384 -hex | awk '{print $NF}')"
state_set_value "$STATE_FILE" HIERO_NODE_CERT_HASH "$HIERO_NODE_CERT_HASH"
echo "hiero1 HAPI TLS certificate hash: $HIERO_NODE_CERT_HASH"


# Make the Hiero network usable — create the deployer's Hiero account
# and materialize the yahcli payer PEMs (Steps 15/15b/15d below). This is Hiero
# network provisioning, NOT connection wiring: it belongs to the network bring-up
# because it needs the running consensus node and the secrets Solo just created.
# It is, however, a prerequisite for BOTH later stages — the deploy stage
# (deploy-peer-verifier hiero1 besu1 deploys PingPong on Hiero via the relay, which
# needs the deployer account) and the connections stage (connect besu1 hiero1 pays
# CLPR txs via yahcli) — which is why it runs here, ahead of both.
#
# Hiero requires every EVM address that submits transactions to have a
# corresponding Hedera account. Solo doesn't auto-create one for the Besu
# dev key we use as DEPLOYER_PRIVATE_KEY, so contract deploys via the relay
# fail with "Sender account not found." Creating the account with the same
# ECDSA private key + --set-alias binds the alias to the EVM address.
echo "=== Step: Create Hiero deployer account ==="
if [ -n "${DEPLOYER_PRIVATE_KEY:-}" ]; then
  echo "Creating Hiero account for deployer EVM address..."
  DEPLOYER_KEY_RAW="${DEPLOYER_PRIVATE_KEY#0x}"
  # Note: `solo ledger account create` does not accept -q / --quiet-mode in
  # current solo versions (unlike most other subcommands).
  CREATE_OUTPUT=$(solo ledger account create \
    --deployment "$DEPLOYMENT_NAME" \
    --ecdsa-private-key "$DEPLOYER_KEY_RAW" \
    --hbar-amount 100000 \
    --set-alias 2>&1) \
    || echo "  ledger account create returned non-zero (likely already exists, continuing)"
  printf '%s\n' "$CREATE_OUTPUT"
  CREATED_ACCOUNT_NUM=$(printf '%s\n' "$CREATE_OUTPUT" | grep -oE '0\.0\.[0-9]+' | sed 's/^0\.0\.//' | tail -1 || true)

  # Materialize the yahcli payer PEM for the alias-bound account.
  # Solo writes the account's key into a secret named `account-key-0.0.<N>`.
  # HIERO_DEPLOYER_ACCOUNT_ID is recorded to the generated store so
  # the deploy and connections stages can target it via `yahcli -p <N>`.
  echo "Materializing yahcli payer PEM..."
  if [ -n "$CREATED_ACCOUNT_NUM" ]; then
    SECRET="account-key-0.0.${CREATED_ACCOUNT_NUM}"
  else
    SECRET=$(kubectl get secret -n "$NAMESPACE" --sort-by=.metadata.creationTimestamp \
      -o custom-columns=NAME:.metadata.name --no-headers 2>/dev/null \
      | grep '^account-key-0\.0\.[0-9]\+' | tail -1 || true)
  fi
  if [ -z "$SECRET" ]; then
    echo "  Warning: no account-key-0.0.<N> secret found; yahcli auth will fail."
  else
    ACCOUNT_NUM="${SECRET##*.}"
    DER_HEX=$(kubectl get "secret/${SECRET}" -n "$NAMESPACE" -o jsonpath='{.data.privateKey}' | base64 -d)
    if [ -z "$DER_HEX" ]; then
      echo "  Warning: empty privateKey in ${SECRET}; yahcli auth will fail."
    else
      RAW_PK_HEX="${DER_HEX: -64}"  # last 32 bytes of PKCS#8 = the raw key
      KEYS_DIR="$YAHCLI_DIR/localhost/keys"
      mkdir -p "$KEYS_DIR"
      YAHCLI_JAR="$HIERO_DIR/hedera-node/yahcli/yahcli.jar"
      [ -f "$YAHCLI_JAR" ] || { echo "  Missing $YAHCLI_JAR — build the Hiero yahcli"; exit 1; }
      YAHCLI_CP=$(yahcli_helper_classpath "$YAHCLI_JAR") || { echo "  Could not resolve a classpath from $YAHCLI_JAR"; exit 1; }
      GEN_DIR="$PROJECT_DIR/shared/lib"
      if [ ! -f "$GEN_DIR/GenYahcliPem.class" ] \
         || [ "$GEN_DIR/GenYahcliPem.java" -nt "$GEN_DIR/GenYahcliPem.class" ]; then
        echo "  Compiling GenYahcliPem..."
        javac -cp "$YAHCLI_CP" -d "$GEN_DIR" "$GEN_DIR/GenYahcliPem.java"
      fi
      PASSPHRASE="swirlds"
      java -Dyahcli.log.dir="$RUN_LOGS_DIR" -cp "$YAHCLI_CP:$GEN_DIR" GenYahcliPem \
        "$RAW_PK_HEX" \
        "$KEYS_DIR/account${ACCOUNT_NUM}.pem" \
        "$PASSPHRASE" > /dev/null
      echo "$PASSPHRASE" > "$KEYS_DIR/account${ACCOUNT_NUM}.pass"
      # Persist account id to the generated store for the connection wiring scripts.
      # (yahcli.ts passes -c <committed config> -w "$YAHCLI_DIR", so no symlink.)
      state_set_value "$STATE_FILE" HIERO_DEPLOYER_ACCOUNT_ID "$ACCOUNT_NUM"
      echo "  yahcli payer ready: 0.0.${ACCOUNT_NUM} → $KEYS_DIR/account${ACCOUNT_NUM}.pem"
    fi
  fi
else
  echo "Warning: DEPLOYER_PRIVATE_KEY not set; skipping Hiero account creation."
  echo "         Contract deploys via the Hiero relay will fail with 'Sender account not found'."
fi
print_elapsed "to create Hiero deployer account and materialize yahcli payer PEM."

# Materialize the genesis treasury (0.0.2) PEM. Only privileged calls pay as the
# treasury (yahcli -p 2): creating and funding accounts, update-ledger-configuration,
# system file uploads. It needs a local PEM. Solo provisions 0.0.2 with Ed25519 using the well-known genesis
# key shipped in the Hiero repo's bootstrap data. Compile and run the Ed25519
# helper analogous to the existing secp256k1 path above.
echo "Materializing genesis treasury 0.0.2 PEM..."
if materialize_treasury_pem "$HIERO_DIR" "$YAHCLI_DIR/localhost/keys"; then
  echo "  Treasury payer ready: 0.0.2 → $YAHCLI_DIR/localhost/keys/account2.pem"
else
  echo "Warning: treasury PEM not materialized; treasury yahcli auth will fail."
fi
print_elapsed "to materialize genesis treasury 0.0.2 PEM."

# Fund the self-node account (0.0.3). ClprBundleSubmitter submits synthetic
# CLPR_SUBMIT_BUNDLE transactions with `payer = nodeAccountID =
# selfNode.accountId()` (0.0.3 here), and CLPR_SUBMIT_BUNDLE is absent from
# PrivilegesVerifier.hasPrivileges, so the node gets NO fee waiver for its own
# bundle submissions. 0.0.3 is created at genesis with no balance, so once the
# node fees it incidentally collected during setup run out, SolvencyPreCheck
# rejects every inbound bundle with INSUFFICIENT_PAYER_BALANCE, recvMsgId never
# advances, and the suites time out on delivery with no obvious cause.
echo "=== Step: Fund the Hiero self-node account (0.0.3) ==="
HIERO_NODE_FUND_AMOUNT="${HIERO_NODE_FUND_AMOUNT:-100000}"  # in HBAR
HIERO_YAHCLI_LAUNCHER="$HIERO_DIR/hedera-node/yahcli/yahcli"
HIERO_NODE_FUND_LOG="$RUN_LOGS_DIR/hiero-fund-node-account.log"
if [ ! -x "$HIERO_YAHCLI_LAUNCHER" ]; then
  echo "  Warning: no yahcli launcher at $HIERO_YAHCLI_LAUNCHER; skipping 0.0.3 funding." >&2
elif [ ! -f "$YAHCLI_DIR/localhost/keys/account2.pem" ]; then
  echo "  Warning: no treasury PEM at $YAHCLI_DIR/localhost/keys/account2.pem; skipping 0.0.3 funding." >&2
elif "$HIERO_YAHCLI_LAUNCHER" \
    -c "$SHARED_FIXTURES_DIR/yahcli-config.yml" \
    -w "$YAHCLI_DIR" \
    -n localhost -p 2 accounts send --to 0.0.3 -d hbar "$HIERO_NODE_FUND_AMOUNT" \
    > "$HIERO_NODE_FUND_LOG" 2>&1; then
  echo "  Funded 0.0.3 with ${HIERO_NODE_FUND_AMOUNT} HBAR (log: $HIERO_NODE_FUND_LOG)"
else
  echo "  Warning: failed to fund 0.0.3 — see $HIERO_NODE_FUND_LOG." >&2
  echo "  Without HBAR on the self-node account, every inbound CLPR bundle is rejected" >&2
  echo "  at the solvency check (INSUFFICIENT_PAYER_BALANCE) and delivery tests time out." >&2
fi
print_elapsed "to fund the Hiero self-node account."

echo ""
echo "Nodes: 1 consensus node running"
echo "=== Hiero network setup complete ==="
