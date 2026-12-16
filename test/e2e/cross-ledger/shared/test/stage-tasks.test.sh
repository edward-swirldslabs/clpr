#!/usr/bin/env bash
# Self-contained test suite for shared/scripts/lib/stage-tasks.sh: the tasks stages 2 (components),
# 3 (deploy), 4 (init) and 5 (connections, then the relay wiring) queue for a product and network set,
# and what each waits for. The parallel runner is replaced by a recorder, so nothing runs.
#
# A task waits for the tasks before it that sign on the same networks; tasks on disjoint networks
# don't wait for each other. CLPR's pairs come from CLPR_WIRING, which the real planner prints for
# the default presets narrowed to the case's networks, as setup does.
#
# Usage:
#   bash shared/test/stage-tasks.test.sh
set -uo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"

PASS=0; FAIL=0
ok()  { echo "  ✅  $1"; PASS=$((PASS+1)); }
bad() { echo "  ❌  $1"; shift; for l in "$@"; do echo "     $l"; done; FAIL=$((FAIL+1)); }
assert_eq() { [ "$2" = "$3" ] && ok "$1" || bad "$1" "got:" "$2" "want:" "$3"; }

# wiring <networks> [planner flags]: CLPR_WIRING as setup computes it for those networks.
wiring() {
  (cd "$REPO_ROOT" && node_modules/.bin/tsx clpr/scripts/plan.ts wiring --networks "${1// /,}" "${@:2}")
}

# planned_wiring <plan file> [shard]: CLPR_WIRING as setup computes it from that shard of a plan file.
planned_wiring() {
  (cd "$REPO_ROOT" && E2E_PLAN="$1" E2E_SHARD="${2:-}" node_modules/.bin/tsx clpr/scripts/plan.ts wiring)
}

# queued <queue function> <NETWORKS>: one line per queued task, "<id> [<deps>] <script> <args>".
# A run's CLPR_WIRING is the caller's, or else wiring's.
queued() {
  (
    # shellcheck source=SCRIPTDIR/../scripts/helpers/helpers.sh
    source "$REPO_ROOT/shared/scripts/helpers/helpers.sh"
    # shellcheck source=SCRIPTDIR/../scripts/lib/parallel-runner.sh
    source "$REPO_ROOT/shared/scripts/lib/parallel-runner.sh"
    # shellcheck source=SCRIPTDIR/../scripts/lib/stage-tasks.sh
    source "$REPO_ROOT/shared/scripts/lib/stage-tasks.sh"
    NETWORKS="$2"
    PRODUCT=clpr
    if [ -z "${CLPR_WIRING+x}" ]; then CLPR_WIRING="$(wiring "$NETWORKS")"; fi
    HERE="$REPO_ROOT/shared/scripts/deploy"
    parallel_runner_add_task() { # <id> <deps> -- bash run-stage-task.sh <product> -- <command...>
      local id="$1" deps="$2" cmd="" arg
      shift 2
      for arg in "$@"; do
        case "$arg" in
          *.ts|*.sh) cmd="$(basename "$arg")" ;;
          *) [ -n "$cmd" ] && cmd="$cmd $arg" ;;
        esac
      done
      echo "$id [$deps] $cmd"
    }
    "$1"
  )
}

echo "── CLPR: besu1, besu2, hiero1 (the default scenarios) ──"
assert_eq "components: hiero1's mirror node and JSON-RPC relay, the base relay and its forward, the dual-EVM relays" \
  "$(queued queue_component_tasks "besu1 besu2 hiero1")" \
  "install-mirror-node [] run-component-task.sh install-mirror-node
install-json-rpc-relay [install-mirror-node] run-component-task.sh install-json-rpc-relay
install-base-relay [] run-component-task.sh install-base-relay
forward-base-relay [install-base-relay] run-component-task.sh forward-base-relay
install-besu2-relay [] run-component-task.sh install-besu2-relay
install-besu-multichain-relay [] run-component-task.sh install-besu-multichain-relay"
assert_eq "relay wiring: the base relay and the dual-EVM relays" \
  "$(queued queue_relay_wiring_tasks "besu1 besu2 hiero1")" \
  "wire-base-relay [] run-wire-relay-task.sh base-clpr
wire-dual-evm-relays [] run-wire-relay-task.sh dual-evm"
assert_eq "deploy: each core, then each side of each pair after the side's last task" \
  "$(queued queue_deploy_tasks "besu1 besu2 hiero1")" \
  "deploy-core-besu1 [] deploy-core.ts besu1
deploy-core-besu2 [] deploy-core.ts besu2
deploy-peer-verifier-besu1-hiero1 [deploy-core-besu1] deploy-peer-verifier.ts besu1 hiero1
deploy-peer-verifier-hiero1-besu1 [] deploy-peer-verifier.ts hiero1 besu1
deploy-peer-verifier-besu1-besu2 [deploy-peer-verifier-besu1-hiero1] deploy-peer-verifier.ts besu1 besu2
deploy-peer-verifier-besu2-besu1 [deploy-core-besu2] deploy-peer-verifier.ts besu2 besu1"
assert_eq "init: each network's core, on its own" \
  "$(queued queue_init_tasks "besu1 besu2 hiero1")" \
  "init-core-besu1 [] init-core.ts besu1
init-core-hiero1 [] init-core.ts hiero1
init-core-besu2 [] init-core.ts besu2"
assert_eq "connections: besu1↔hiero1, then besu1↔besu2" \
  "$(queued queue_connection_tasks "besu1 besu2 hiero1")" \
  "connect-besu1-hiero1 [] connect.ts besu1 hiero1
connect-besu1-besu2 [connect-besu1-hiero1] connect.ts besu1 besu2"

echo "── CLPR: besu1, besu2 ──"
assert_eq "deploy: no besu1↔hiero1 contracts without hiero1" \
  "$(queued queue_deploy_tasks "besu1 besu2")" \
  "deploy-core-besu1 [] deploy-core.ts besu1
deploy-core-besu2 [] deploy-core.ts besu2
deploy-peer-verifier-besu1-besu2 [deploy-core-besu1] deploy-peer-verifier.ts besu1 besu2
deploy-peer-verifier-besu2-besu1 [deploy-core-besu2] deploy-peer-verifier.ts besu2 besu1"
assert_eq "init: both cores" \
  "$(queued queue_init_tasks "besu1 besu2")" \
  "init-core-besu1 [] init-core.ts besu1
init-core-besu2 [] init-core.ts besu2"
assert_eq "connections: besu1↔besu2 alone" \
  "$(queued queue_connection_tasks "besu1 besu2")" \
  "connect-besu1-besu2 [] connect.ts besu1 besu2"

echo "── CLPR: besu1, besu2, hiero1, with only the dual-EVM preset ──"
dual_evm="$(wiring "besu1 besu2 hiero1" --scenarios clpr-dual-evm-two-relays)"
assert_eq "deploy and connections: only the pair a selected preset holds" \
  "$(CLPR_WIRING="$dual_evm" queued queue_deploy_tasks "besu1 besu2 hiero1"; CLPR_WIRING="$dual_evm" queued queue_connection_tasks "besu1 besu2 hiero1")" \
  "deploy-core-besu1 [] deploy-core.ts besu1
deploy-core-besu2 [] deploy-core.ts besu2
deploy-peer-verifier-besu1-besu2 [deploy-core-besu1] deploy-peer-verifier.ts besu1 besu2
deploy-peer-verifier-besu2-besu1 [deploy-core-besu2] deploy-peer-verifier.ts besu2 besu1
connect-besu1-besu2 [] connect.ts besu1 besu2"

echo "── CLPR: every direct pair of besu1, besu2, hiero1 (a plan file's shard) ──"
# The three direct pairs as the planner writes them into a shard; no preset wires all three.
direct_pairs_plan="$(mktemp)"
cat > "$direct_pairs_plan" <<'PLAN'
{"version":1,"profile":"manual","product":"clpr","shards":[{"id":"direct-pairs","networks":["besu1","besu2","hiero1"],"instances":[
{"id":"direct-pair(besu1,besu2)","template":"direct-pair","networks":["besu1","besu2"],"connections":[{"name":"main","endpoints":["besu1","besu2"],"topology":"two-relays"}],"components":{}},
{"id":"direct-pair(besu1,hiero1)","template":"direct-pair","networks":["besu1","hiero1"],"connections":[{"name":"main","endpoints":["besu1","hiero1"],"topology":"two-relays"}],"components":{}},
{"id":"direct-pair(besu2,hiero1)","template":"direct-pair","networks":["besu2","hiero1"],"connections":[{"name":"main","endpoints":["besu2","hiero1"],"topology":"two-relays"}],"components":{}}
],"presets":[],"suites":{"gating":[],"nonGating":[]},"executions":[]}]}
PLAN
direct_pairs="$(planned_wiring "$direct_pairs_plan")"
rm -f "$direct_pairs_plan"
assert_eq "deploy: each core, then each pair's verifiers, besu2↔hiero1 included" \
  "$(CLPR_WIRING="$direct_pairs" queued queue_deploy_tasks "besu1 besu2 hiero1")" \
  "deploy-core-besu1 [] deploy-core.ts besu1
deploy-core-besu2 [] deploy-core.ts besu2
deploy-peer-verifier-besu1-besu2 [deploy-core-besu1] deploy-peer-verifier.ts besu1 besu2
deploy-peer-verifier-besu2-besu1 [deploy-core-besu2] deploy-peer-verifier.ts besu2 besu1
deploy-peer-verifier-besu1-hiero1 [deploy-peer-verifier-besu1-besu2] deploy-peer-verifier.ts besu1 hiero1
deploy-peer-verifier-hiero1-besu1 [] deploy-peer-verifier.ts hiero1 besu1
deploy-peer-verifier-besu2-hiero1 [deploy-peer-verifier-besu2-besu1] deploy-peer-verifier.ts besu2 hiero1
deploy-peer-verifier-hiero1-besu2 [deploy-peer-verifier-hiero1-besu1] deploy-peer-verifier.ts hiero1 besu2"
assert_eq "components and relay wiring: a relay of its own for besu2↔hiero1's EVM side" \
  "$(CLPR_WIRING="$direct_pairs" queued queue_component_tasks "besu1 besu2 hiero1" | grep besu2-hiero1; CLPR_WIRING="$direct_pairs" queued queue_relay_wiring_tasks "besu1 besu2 hiero1" | grep besu2-hiero1)" \
  "install-relay-besu2-hiero1 [] run-component-task.sh install-pair-relay clpr-relay-besu2-hiero1 RELAY_BESU2_HIERO1_SIGNING_KEY_HEX http://besu2-rpc:8545 31338 QBFT
wire-relay-besu2-hiero1 [] run-wire-relay-task.sh pair clpr-relay-besu2-hiero1 CLPR_SERVICE_BESU2_ADDRESS HIERO_CAIP_CHAIN_ID Hiero BESU2_HIERO1_CONNECTION_ID"
assert_eq "init and connections: every core, then every pair" \
  "$(CLPR_WIRING="$direct_pairs" queued queue_init_tasks "besu1 besu2 hiero1"; CLPR_WIRING="$direct_pairs" queued queue_connection_tasks "besu1 besu2 hiero1")" \
  "init-core-besu1 [] init-core.ts besu1
init-core-besu2 [] init-core.ts besu2
init-core-hiero1 [] init-core.ts hiero1
connect-besu1-besu2 [] connect.ts besu1 besu2
connect-besu1-hiero1 [connect-besu1-besu2] connect.ts besu1 hiero1
connect-besu2-hiero1 [connect-besu1-besu2,connect-besu1-hiero1] connect.ts besu2 hiero1"

echo "── CLPR_WIRING helpers ──"
assert_eq "the pairs, the pair test either way round, and each channel the run opened, main first" \
  "$(
    # shellcheck source=SCRIPTDIR/../scripts/helpers/helpers.sh
    source "$REPO_ROOT/shared/scripts/helpers/helpers.sh"
    CLPR_WIRING="pair besu1 hiero1 main=K_MAIN,close=K_CLOSE
pair besu1 besu2 main=K_BB"
    K_MAIN=0xa K_BB=0xc
    wired_pairs
    has_pair hiero1 besu1 && echo "has hiero1 besu1"
    has_pair besu2 hiero1 || echo "no besu2 hiero1"
    wired_channels hiero1 besu1
  )" \
  "besu1 hiero1
besu1 besu2
has hiero1 besu1
no besu2 hiero1
main 0xa"

echo "── stage_task_on across stages ──"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
assert_eq "parallel_runner_init forgets the previous stage's tasks" \
  "$(
    # shellcheck source=SCRIPTDIR/../scripts/lib/parallel-runner.sh
    source "$REPO_ROOT/shared/scripts/lib/parallel-runner.sh"
    HERE="$REPO_ROOT/shared/scripts/deploy" PRODUCT=clpr
    parallel_runner_add_task() { echo "$1 [$2]"; }
    parallel_runner_init first 1 "$tmp/first" >/dev/null
    stage_task_on "besu1 hiero1" a "" true
    stage_task_on besu1 b "" true
    parallel_runner_init second 1 "$tmp/second" >/dev/null
    stage_task_on besu1 c "" true
  )" \
  "a []
b [a]
c []"

echo ""
echo "Passed: $PASS  Failed: $FAIL"
[ "$FAIL" -eq 0 ]
