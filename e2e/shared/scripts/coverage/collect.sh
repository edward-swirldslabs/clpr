#!/usr/bin/env bash
# Capture the raw inputs of the API-surface coverage report while the cluster
# is still up. The analysis (analyze.ts) runs offline on what this writes, so
# a CI run can be re-analyzed later from its e2e-logs artifact.
#
#   collect.sh clpr [--scenarios ids]
#
# Output: coverage_inputs_dir (shared/scripts/lib/test-results.sh). The test
# runners append windows.jsonl to the same directory, so it is never wiped;
# each source's subdirectory is.
#
# Every source fails soft: a missing node or bucket is recorded in its
# source.json (status "missing" + reason) and the collector exits 0.
set -uo pipefail

PRODUCT="${1:-}"
case "$PRODUCT" in
  clpr) shift ;;
  *) echo "usage: collect.sh clpr [--scenarios ids]" >&2; exit 2 ;;
esac
SCEN_ARGS=()
while [ $# -gt 0 ]; do
  case "$1" in
    --scenarios) [ -n "${2:-}" ] && SCEN_ARGS+=(--scenarios "$2"); shift 2 ;;
    *) echo "unknown arg: $1" >&2; exit 2 ;;
  esac
done

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=SCRIPTDIR/../helpers/helpers.sh
source "$SCRIPT_DIR/../helpers/helpers.sh"
# Exports the sibling dirs (HIERO_DIR, CLPR_CONSENSUS_NODE_DIR) the nodes were built from.
# shellcheck source=SCRIPTDIR/../helpers/set-env-vars.sh
source "$SCRIPT_DIR/../helpers/set-env-vars.sh" "$PRODUCT" >/dev/null
set +e
# shellcheck source=SCRIPTDIR/../lib/test-results.sh
source "$SCRIPT_DIR/../lib/test-results.sh"
cd "$PROJECT_DIR" || exit 1

OUT="$(coverage_inputs_dir "$PRODUCT")"
NAMESPACE="${NAMESPACE:-default}"
TSX="$PROJECT_DIR/node_modules/.bin/tsx"
mkdir -p "$OUT"
echo "[coverage] collecting inputs into $OUT"

# source_json <dir> <id> <status> <reason> <repo>
source_json() {
  jq -n --arg id "$2" --arg status "$3" --arg reason "$4" --arg repo "$5" \
    '{id: $id, kind: "hiero-blocks", status: $status, repo: $repo} + (if $reason == "" then {} else {reason: $reason} end)' \
    > "$1/source.json"
}

# snapshot <dir> <repo-dir> <repo-name> -> 0 when schema.json was written
snapshot() {
  "$TSX" shared/scripts/coverage/snapshot-schema.ts --repo-dir "$2" --repo "$3" --out "$1/schema.json"
}

if ! NETWORKS="$("$TSX" "$PRODUCT/scripts/plan.ts" networks ${SCEN_ARGS[@]+"${SCEN_ARGS[@]}"} 2>/dev/null)"; then
  echo "[coverage] could not resolve the scenario networks; assuming none" >&2
  NETWORKS=""
fi

# pod_blocks <dest>: the node's own block files. With a Solo block node (no uploader sidecar,
# no MinIO) the node keeps every block it wrote (writerMode FILE_AND_GRPC) under /opt/hgcapp/blockStreams.
pod_blocks() {
  mkdir -p "$1"
  kubectl exec network-node1-0 -c root-container -n "$NAMESPACE" -- tar czf - -C /opt/hgcapp/blockStreams . 2>/dev/null \
    | tar xzf - -C "$1" 2>/dev/null
  [ -n "$(find "$1" -name '*.blk.gz' -size +0 -print -quit)" ]
}

# ── hiero1: hiero-consensus-node under Solo ──
# Without a block node, Solo's uploader sidecar moves each finished block to the deployment's MinIO
# and deletes the node's copy; with one (the current setup) the blocks stay on the node's volume.
if grep -qx hiero1 <<< "$NETWORKS"; then
  dir="$OUT/hiero1"
  rm -rf "$dir"; mkdir -p "$dir"
  hiero_repo=hiero-consensus-node
  if ! snapshot "$dir" "$HIERO_DIR" "$hiero_repo"; then
    source_json "$dir" hiero1 missing "could not snapshot the $hiero_repo protos in $HIERO_DIR" "$hiero_repo"
  elif "$TSX" shared/scripts/coverage/fetch-minio-blocks.ts --out "$dir/blocks" --namespace "$NAMESPACE" 2>/dev/null; then
    source_json "$dir" hiero1 ok "" "$hiero_repo"
  elif rm -rf "$dir/blocks" && pod_blocks "$dir/blocks"; then
    echo "[coverage] hiero1: copied $(find "$dir/blocks" -name '*.blk.gz' | wc -l | tr -d ' ') block files from the node pod"
    source_json "$dir" hiero1 ok "" "$hiero_repo"
  else
    source_json "$dir" hiero1 missing "no block files in the Solo MinIO bucket or on the node pod" "$hiero_repo"
  fi
fi

# ── gRPC call counters, queries included; the runners took the before-tests snapshot ──
rm -rf "$OUT/grpc-after-tests"
bash "$SCRIPT_DIR/scrape-grpc-metrics.sh" "$OUT/grpc-after-tests"

# ── EVM: chain scans (Besu), contract identity by code, the ABI surface ──
rm -rf "$OUT"/evm-* "$OUT/abis.json"
EVM_NETWORKS="$(paste -sd, - <<< "$NETWORKS")"
if [ -n "$EVM_NETWORKS" ]; then
  "$TSX" shared/scripts/coverage/collect-evm.ts --out "$OUT" --product "$PRODUCT" --networks "$EVM_NETWORKS" \
    || echo "[coverage] EVM collection failed; the report will have no contract coverage" >&2
fi

# ── run metadata ──
[ -f "${E2E_RUN_DIR:-}/run-meta.json" ] && cp "$E2E_RUN_DIR/run-meta.json" "$OUT/run-meta.json"
SCENARIOS="$("$TSX" "$PRODUCT/scripts/plan.ts" scenario-ids ${SCEN_ARGS[@]+"${SCEN_ARGS[@]}"} 2>/dev/null | paste -sd, -)"
jq -n --arg product "$PRODUCT" --arg scenarios "$SCENARIOS" \
  '{product: $product, scenarios: ($scenarios | split(",") | map(select(. != "")))}' > "$OUT/meta.json"
echo "[coverage] done: $OUT"
exit 0
