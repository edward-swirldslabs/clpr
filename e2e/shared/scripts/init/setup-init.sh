#!/usr/bin/env bash
# STAGE 4 (init): initialize the deployed services.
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

stage_banner "4 (init)" "Initialize services"
parallel_runner_init "init" "$CLPR_PARALLEL_MAX_INIT" "$RUN_LOGS_DIR/init" 1

INIT_ABORTED=0
on_init_interrupt() {
  local sig="$1"
  [ "$INIT_ABORTED" -eq 1 ] && return 0
  INIT_ABORTED=1
  echo ""
  echo "Received ${sig}; aborting init stage and stopping child tasks..."
  parallel_runner_abort
}

trap 'on_init_interrupt INT; exit 130' INT
trap 'on_init_interrupt TERM; exit 143' TERM

queue_init_tasks

if ! parallel_runner_run; then
  echo ""
  echo "One or more init tasks failed."
  parallel_runner_print_summary
  print_failfast_diagnostics "init"
  trap - INT TERM
  exit 1
fi

echo ""
parallel_runner_print_summary
source_generated_values "$STATE_FILE"
trap - INT TERM
stage_completed_banner "4 (init)"