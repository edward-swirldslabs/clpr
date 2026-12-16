#!/usr/bin/env bash
# Snapshot the Hiero nodes' per-gRPC-method counters (app_<Service>:<method>{Rcv,Hdl,Fail}_total)
# for the coverage report's gRPC dimension (shared/lib/coverage/grpc.ts).
#
#   scrape-grpc-metrics.sh <out-dir>   -> <out-dir>/hiero1.txt
#
# The counters are cumulative since the node started, so the test runners take one snapshot when
# stage 6 starts (<coverage inputs>/grpc-before-tests) and collect.sh another at the end
# (<coverage inputs>/grpc-after-tests); the difference is what the tests called.
#
# Never fails and stays quick: a node that isn't up is skipped.
#   hiero1  the Solo pod network-node1-0; its Prometheus endpoint (:9999) is only reachable inside it
set -uo pipefail

OUT="${1:?usage: scrape-grpc-metrics.sh <out-dir>}"
NAMESPACE="${NAMESPACE:-default}"
mkdir -p "$OUT"

# keep <tmp> <dest> <label>: install the snapshot only if it holds the app_ counters; say what happened.
keep() {
  if [ -s "$1" ] && grep -q '^app_' "$1"; then
    mv "$1" "$2"
    echo "[coverage] gRPC counters: $3 snapshot taken ($(grep -c '^app_' "$2") app_ metrics)" >&2
    return 0
  fi
  rm -f "$1"
  return 1
}

# The node renders a few hundred KB of metrics and can be slow while relays are busy: retry once.
if command -v kubectl >/dev/null 2>&1 && kubectl get pod network-node1-0 -n "$NAMESPACE" >/dev/null 2>&1; then
  for attempt in 1 2; do
    kubectl exec network-node1-0 -c root-container -n "$NAMESPACE" -- \
      curl -s --max-time 30 http://localhost:9999/metrics > "$OUT/hiero1.txt.tmp" 2> "$OUT/hiero1.err"
    keep "$OUT/hiero1.txt.tmp" "$OUT/hiero1.txt" hiero1 && break
    [ "$attempt" = 2 ] && echo "[coverage] gRPC counters: hiero1 not reachable ($(head -c 200 "$OUT/hiero1.err" | tr '\n' ' '))" >&2
  done
  rm -f "$OUT/hiero1.err"
fi

exit 0
