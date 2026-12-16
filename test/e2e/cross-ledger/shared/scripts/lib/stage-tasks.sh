#!/usr/bin/env bash
# The task lists of stages 2 (components), 3 (deploy), 4 (init) and 5 (connections, and the relay
# wiring after them): which tasks the selected networks (NETWORKS) and CLPR pairs (CLPR_WIRING, read
# through wired_pairs in helpers.sh) get, and what each waits for. The stage scripts source this after
# parallel_runner_init and call their queue_* function; shared/test/stage-tasks.test.sh checks the lists.
#
# A task that signs on a network is queued through stage_task_on, so it waits for the last task
# queued on that network. The CLPR wiring primitives (deploy-core, deploy-peer-verifier, init-core,
# connect, under clpr/scripts/) take network ids, and their task ids name them.

STAGE_TASKS_SCRIPTS="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

queue_component_tasks() {
  local run="$STAGE_TASKS_SCRIPTS/components/run-component-task.sh"
  if has_net hiero1; then
    parallel_runner_add_task "install-mirror-node" "" -- env PRODUCT="$PRODUCT" bash "$run" install-mirror-node
    parallel_runner_add_task "install-json-rpc-relay" "install-mirror-node" -- env PRODUCT="$PRODUCT" bash "$run" install-json-rpc-relay
  fi

  if has_net besu1; then
    parallel_runner_add_task "install-base-relay" "" -- env PRODUCT="$PRODUCT" bash "$run" install-base-relay
    # The Hiero peer calls back to the relay's gRPC at 127.0.0.1:9545.
    # DEP: the forward needs the relay's Deployment.
    parallel_runner_add_task "forward-base-relay" "install-base-relay" -- env PRODUCT="$PRODUCT" bash "$run" forward-base-relay
  fi
  if has_net besu2; then
    parallel_runner_add_task "install-besu2-relay" "" -- env PRODUCT="$PRODUCT" bash "$run" install-besu2-relay
    parallel_runner_add_task "install-besu-multichain-relay" "" -- env PRODUCT="$PRODUCT" bash "$run" install-besu-multichain-relay
  fi
  # A relay of its own for each EVM side of a generated pair (CLPR_WIRING's relay lines).
  local release on peer key_var service_key rpc_url chain_id proof_type peer_chain_key peer_proof channels hop_cap
  while read -r release on peer key_var service_key rpc_url chain_id proof_type peer_chain_key peer_proof channels hop_cap; do
    [ -n "$release" ] || continue
    parallel_runner_add_task "install-relay-$on-$peer" "" -- env PRODUCT="$PRODUCT" bash "$run" \
      install-pair-relay "$release" "$key_var" "$rpc_url" "$chain_id" "$proof_type" ${hop_cap:+"$hop_cap"}
  done <<< "$(wired_relays)"
}

# queue_peer_verifiers <a> <b>: each side's verifier for the other, and the pair's contracts on it.
queue_peer_verifiers() {
  stage_task_on "$1" "deploy-peer-verifier-$1-$2" "" env PRODUCT="$PRODUCT" npx tsx clpr/scripts/deploy/deploy-peer-verifier.ts "$1" "$2"
  stage_task_on "$2" "deploy-peer-verifier-$2-$1" "" env PRODUCT="$PRODUCT" npx tsx clpr/scripts/deploy/deploy-peer-verifier.ts "$2" "$1"
}

queue_deploy_tasks() {
  local net family a b
  # A Hiero network's CLPR service is native: it has no core to deploy.
  while read -r net family; do
    if [ "$family" = evm ]; then
      stage_task_on "$net" "deploy-core-$net" "" env PRODUCT="$PRODUCT" npx tsx clpr/scripts/deploy/deploy-core.ts "$net"
    fi
  done <<< "$(wired_cores)"
  while read -r a b; do
    if [ -n "$a" ]; then queue_peer_verifiers "$a" "$b"; fi
  done <<< "$(wired_pairs)"
}

queue_init_tasks() {
  local net family
  while read -r net family; do
    if [ -n "$net" ]; then
      stage_task_on "$net" "init-core-$net" "" env PRODUCT=clpr SCENARIO_NETWORKS="$NETWORKS" npx tsx clpr/scripts/init/init-core.ts "$net"
    fi
  done <<< "$(wired_cores)"
}

queue_connection_tasks() {
  local a b
  while read -r a b; do
    if [ -n "$a" ]; then
      stage_task_on "$a $b" "connect-$a-$b" "" env PRODUCT=clpr npx tsx clpr/scripts/connections/connect.ts "$a" "$b"
    fi
  done <<< "$(wired_pairs)"
}

# Stage 5's second half: overlay the channels each relay serves onto the releases stage 2 installed,
# once the connections exist. Releases are independent of each other, so the tasks don't wait.
queue_relay_wiring_tasks() {
  local run="$STAGE_TASKS_SCRIPTS/connections/run-wire-relay-task.sh"
  if has_pair besu1 hiero1; then
    stage_task_add "wire-base-relay" "" bash "$run" "base-clpr"
  fi
  if has_pair besu1 besu2; then
    stage_task_add "wire-dual-evm-relays" "" bash "$run" "dual-evm"
  fi
  # A generated pair's relays, each its own release.
  local release on peer key_var service_key rpc_url chain_id proof_type peer_chain_key peer_proof channels _hop_cap
  while read -r release on peer key_var service_key rpc_url chain_id proof_type peer_chain_key peer_proof channels _hop_cap; do
    [ -n "$release" ] || continue
    # shellcheck disable=SC2086 # one word per channel id key
    stage_task_add "wire-relay-$on-$peer" "" bash "$run" pair "$release" "$service_key" "$peer_chain_key" "$peer_proof" ${channels//,/ }
  done <<< "$(wired_relays)"
}
