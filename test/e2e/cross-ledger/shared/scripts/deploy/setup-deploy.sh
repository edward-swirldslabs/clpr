#!/usr/bin/env bash
# STAGE 3 (deploy): deploy the CLPR service contracts.
# This script owns the deploy-stage business logic so the top-level orchestrator
# can stay thin and merely sequence stage wrappers.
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

stage_banner "3 (deploy)" "Deploy CLPR services"

# Build the contracts needed by the deploy stage. Stage 1 hoists all of these forge
# builds (clpr-smart-contracts + CLPR fixtures) into its own idle window when it
# knows this stage will run, so skip them here in that case. RUN_NETWORKS is unset (falls through to a fresh
# build) for any standalone invocation of this script, or whenever stage 1 was
# skipped (--start-at, --skip-networks).
if [ "${RUN_NETWORKS:-0}" != "1" ]; then
  bash "$PROJECT_DIR/shared/scripts/build/build-clpr-contracts.sh"
fi

parallel_runner_init "deploy" "$CLPR_PARALLEL_MAX_DEPLOY" "$RUN_LOGS_DIR/deploy" 1

DEPLOY_ABORTED=0
on_deploy_interrupt() {
  local sig="$1"
  [ "$DEPLOY_ABORTED" -eq 1 ] && return 0
  DEPLOY_ABORTED=1
  echo ""
  echo "Received ${sig}; aborting deploy stage and stopping child tasks..."
  parallel_runner_abort
}

trap 'on_deploy_interrupt INT; exit 130' INT
trap 'on_deploy_interrupt TERM; exit 143' TERM

queue_deploy_tasks

if ! parallel_runner_run; then
  echo ""
  echo "One or more deploy tasks failed."
  parallel_runner_print_summary
  print_failfast_diagnostics "deploy"
  exit 1
fi

echo ""
parallel_runner_print_summary
source_generated_values "$STATE_FILE"
trap - INT TERM
stage_completed_banner "3 (deploy)"