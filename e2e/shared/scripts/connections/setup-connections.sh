#!/usr/bin/env bash
# STAGE 5 (connections): create CLPR connections/connectors + wire relays.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=SCRIPTDIR/../helpers/helpers.sh
source "$HERE/../helpers/helpers.sh"
# shellcheck source=SCRIPTDIR/../lib/parallel-runner.sh
source "$HERE/../lib/parallel-runner.sh"
# shellcheck source=SCRIPTDIR/../lib/stage-tasks.sh
source "$HERE/../lib/stage-tasks.sh"
PRODUCT="${PRODUCT:-clpr}"
# shellcheck source=SCRIPTDIR/../helpers/set-env-vars.sh
source "$HERE/../helpers/set-env-vars.sh" "$PRODUCT"

NETWORKS="${NETWORKS:-}"

stage_banner "5 (connections)" "Create connections + wire relays"
# Wire connections onto the relays already installed in the components stage.
# shellcheck source=SCRIPTDIR/wire-relays.lib.sh
source "$HERE/wire-relays.lib.sh"

CONNECTIONS_ABORTED=0
on_connections_interrupt() {
  local sig="$1"
  [ "$CONNECTIONS_ABORTED" -eq 1 ] && return 0
  CONNECTIONS_ABORTED=1
  echo ""
  echo "Received ${sig}; aborting connections stage and stopping child tasks..."
  parallel_runner_abort
}

trap 'on_connections_interrupt INT; exit 130' INT
trap 'on_connections_interrupt TERM; exit 143' TERM

# Phase 5a: on-chain connection/connector setup (parallel where safe).
parallel_runner_init "connections" "$CLPR_PARALLEL_MAX_CONNECTIONS" "$RUN_LOGS_DIR/connections" 1
queue_connection_tasks

if ! parallel_runner_run; then
  echo ""
  echo "One or more connections setup tasks failed."
  parallel_runner_print_summary
  print_failfast_diagnostics "connections"
  trap - INT TERM
  exit 1
fi

echo ""
parallel_runner_print_summary
source_generated_values "$STATE_FILE"

# Phase 5b: relay overlays (runs after setup outputs are persisted). Releases
# that do not share the same deployment can be wired in parallel (queue_relay_wiring_tasks).
parallel_runner_init "connections-relays" "$CLPR_PARALLEL_MAX_CONNECTIONS_RELAY" "$RUN_LOGS_DIR/connections-relays" 1
queue_relay_wiring_tasks

if ! parallel_runner_run; then
  echo ""
  echo "One or more connections relay wiring tasks failed."
  parallel_runner_print_summary
  print_failfast_diagnostics "connections-relays"
  trap - INT TERM
  exit 1
fi

echo ""
parallel_runner_print_summary
trap - INT TERM
stage_completed_banner "5 (connections)"