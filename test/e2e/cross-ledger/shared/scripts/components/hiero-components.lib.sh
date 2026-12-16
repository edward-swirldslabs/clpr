#!/usr/bin/env bash
# Sourced (never executed); expects helpers.sh + set-env-vars.sh already sourced

set -euo pipefail
# Guard clause to prevent multiple sourcing
[[ -n "${_GUARD_HIERO_COMPONENTS_LIB_SOURCED:-}" ]] && echo "hiero-components.lib.sh already sourced." && return 0
_GUARD_HIERO_COMPONENTS_LIB_SOURCED=1

# We should fix all the default component versions and don't let solo decide those values, if we want reproducible tests.
# The Mirror Node must verify hiero1's TSS proofs (e2e_hiero_component_tag).
MN_RELEASE_TAG="${MN_RELEASE_TAG:-$(e2e_hiero_component_tag mirror)}"
RELAY_RELEASE_TAG="${RELAY_RELEASE_TAG:-v0.80.2}"

DEPLOYMENT_NAME="${HIERO_DEPLOYMENT:-clpr-e2e}"
CLUSTER_REF="${HIERO_CLUSTER_REF:-kind-solo}"
SOLO_MIRROR_VALUES_FILE="${SOLO_MIRROR_VALUES_FILE:-$SHARED_FIXTURES_DIR/solo-mirror-values.yaml}"
NAMESPACE="${HIERO_NAMESPACE:-$NAMESPACE}"
NODE_ALIASES="node1"
RELAY_HOST_PORT="37546"

install_mirror_node() {
    if [ "${HIERO_PRESERVE:-0}" != "1" ]; then
        print_elapsed # reset timer for the deploy steps below
        # Note: the JSON-RPC relay depends on the Mirror Node for deployment, so we remove also relay resources here.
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
        # Belt-and-suspenders: ensure any orphan helm releases from past solo
        # versions don't linger. Keep prometheus-operator-crds; it is cluster-wide
        # plumbing that Solo can reuse.
        for release in relay-1 relay-1-ws mirror-1 haproxy-ingress-1; do
            helm uninstall "$release" --namespace "$NAMESPACE" 2>/dev/null || true
        done
        print_elapsed "to tear down prior Hiero state."
    fi
    print_elapsed # reset timer for the deploy steps below
    # The importer verifies the block node's TSS proofs but, with the genesis TSS state injected, never
    # sees a LedgerIdPublication; solo-mirror-values.yaml mounts this ConfigMap as its initial ledger.
    echo "=== Step: Seed the Mirror Node initial ledger id ==="
    ledger_id_dir="$(mktemp -d)"
    (cd "$PROJECT_DIR" && \
        npx tsx shared/scripts/networks/write-genesis-tss-bootstrap.ts --ledger-id-pb "$ledger_id_dir/ledger-id-publication.pb")
    kubectl create configmap ledger-id-publication --namespace "$NAMESPACE" \
        --from-file="$ledger_id_dir/ledger-id-publication.pb" --dry-run=client -o yaml | kubectl apply -f -
    rm -rf "$ledger_id_dir"
    echo "=== Step: Deploy Mirror Node via Solo ==="
    solo mirror node add --mirror-node-version "$MN_RELEASE_TAG" \
        --deployment "$DEPLOYMENT_NAME" --cluster-ref "$CLUSTER_REF" \
        --pinger --enable-ingress --values-file "$SOLO_MIRROR_VALUES_FILE" -q
    print_elapsed "to add Mirror Node via Solo."

    echo "Waiting for Mirror Node REST endpoint..."
    kubectl wait --for=condition=ready -l app.kubernetes.io/name=rest --namespace "$NAMESPACE" --timeout="$HIERO_MIRROR_REST_READY_TIMEOUT" pod 2>/dev/null || true

    mirror_probe() {
        local path="$1"
        local pod="setup-mirror-probe-$RANDOM"
        # shellcheck disable=SC2016  # $1 is expanded by the in-pod sh, not the host
        kubectl run "$pod" \
            --namespace "$NAMESPACE" \
            --rm \
            -i \
            --restart=Never \
            --image=curlimages/curl:8.9.1 \
            --command -- sh -c 'curl -fsS -m 10 "$1" >/dev/null; sleep 0.2' sh \
            "http://mirror-ingress-controller-default.${NAMESPACE}.svc.cluster.local/api/v1/${path}" >/dev/null 2>&1
    }

    echo "Waiting for Mirror REST data needed by relay..."
    for attempt in $(seq 1 "$HIERO_MIRROR_DATA_POLL_MAX_ATTEMPTS"); do
    if mirror_probe "network/fees" && mirror_probe "accounts/0.0.2"; then
        echo "Mirror REST has network fees and operator account 0.0.2."
        break
    fi
    if [ "$attempt" -eq "$HIERO_MIRROR_DATA_POLL_MAX_ATTEMPTS" ]; then
        echo "Warning: mirror did not expose network fees and account 0.0.2 before relay deploy."
        break
    fi
    sleep "$HIERO_MIRROR_DATA_POLL_INTERVAL_SEC"
    done
}

install_json_rpc_relay() {
    print_elapsed # rest timer
    echo "=== Step: Deploy JSON-RPC relay ==="
    solo relay node add --relay-version "$RELAY_RELEASE_TAG" --deployment "$DEPLOYMENT_NAME" -i "$NODE_ALIASES" -q
    print_elapsed "to deploy JSON-RPC relay."

    echo "Waiting for JSON-RPC relay to be ready..."
    kubectl wait --for=condition=ready -l app.kubernetes.io/instance=relay-1 --namespace "$NAMESPACE" --timeout="$HIERO_RELAY_READY_TIMEOUT" pod 2>/dev/null || true

    # Step 4: Port-forward relay JSON-RPC for the stage-3 Hiero deploys.
    RELAY_SVC=$(kubectl get svc relay-1 -n "$NAMESPACE" -o jsonpath='{.metadata.name}' 2>/dev/null || echo "")
    if [ -n "$RELAY_SVC" ]; then
        echo "Hiero JSON-RPC relay service: $RELAY_SVC"
        start_port_forward "Hiero relay" "svc/$RELAY_SVC" "$RELAY_HOST_PORT" 7546 "$NAMESPACE" "$RUN_LOGS_DIR/hiero-relay-port-forward.log" /tmp/clpr-e2e-hiero-relay-pf.pid

        # A ready/forwarded relay pod does not mean it can serve gas price yet: the
        # relay computes/caches it from the mirror node's exchange rate + fee
        # schedule data on its own warm-up cadence, independent of the mirror REST
        # poll above. Deploying against it too early fails with "Failed to
        # retrieve gas price from network fees" on the first eth_getBlockByNumber
        # / eth_gasPrice call (e.g. from ethers' getFeeData() during contract
        # deploy), so probe the relay itself before handing off to deploy scripts.
        echo "Waiting for JSON-RPC relay to serve eth_gasPrice..."
        relay_gas_price_ready=0
        for attempt in $(seq 1 "$HIERO_RELAY_GAS_PRICE_POLL_MAX_ATTEMPTS"); do
            if curl -fsS -m 10 -X POST "http://127.0.0.1:${RELAY_HOST_PORT}" \
                -H 'Content-Type: application/json' \
                -d '{"jsonrpc":"2.0","id":1,"method":"eth_gasPrice","params":[]}' 2>/dev/null \
                | grep -q '"result"'; then
                echo "Hiero JSON-RPC relay is serving eth_gasPrice."
                relay_gas_price_ready=1
                break
            fi
            sleep "$HIERO_RELAY_GAS_PRICE_POLL_INTERVAL_SEC"
        done
        if [ "$relay_gas_price_ready" -ne 1 ]; then
            echo "Warning: JSON-RPC relay will likely not serve a valid eth_gasPrice in the next steps (i.e. deploy)."
        fi
    else
        echo "Warning: Could not find JSON-RPC relay service"
    fi

    # Port-forward Mirror Node REST on 5551 so the deploy and connections stages
    # can resolve Hedera contract ids via the REST API. Solo
    # does not auto-forward this — without it, MIRROR_REST_URL falls back to
    # http://127.0.0.1:5551/api/v1 and fails with "fetch failed" on fresh setups.
    start_port_forward "Mirror REST" "svc/mirror-1-rest" 5551 80 "$NAMESPACE" "$RUN_LOGS_DIR/mirror-rest-port-forward.log" /tmp/clpr-e2e-mirror-rest-pf.pid
}