#!/usr/bin/env bash
# Builds the forge contracts stage 3 consumes, concurrently, and nothing else.
# CI starts it as a background task ahead of stage 1 (with CONTRACTS_PREBUILT=1
# set, so stage 1 doesn't queue the same builds) and joins it before stage 3.
# Invoked through the orchestrator's --prepare-contracts.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=SCRIPTDIR/../helpers/helpers.sh
source "$HERE/../helpers/helpers.sh"
# shellcheck source=SCRIPTDIR/../lib/parallel-runner.sh
source "$HERE/../lib/parallel-runner.sh"
# shellcheck source=SCRIPTDIR/queue-contract-builds.sh
source "$HERE/queue-contract-builds.sh"
PRODUCT="${PRODUCT:-clpr}"
PROJECT_DIR="$(resolve_project_dir)"
# shellcheck source=SCRIPTDIR/../helpers/set-env-vars.sh
source "$HERE/../helpers/set-env-vars.sh" "$PRODUCT"

parallel_runner_init "contracts" "$CLPR_PARALLEL_MAX_DEPLOY" "$RUN_LOGS_DIR/contracts" 1
queue_contract_builds "$RUN_LOGS_DIR/contracts"

if ! parallel_runner_run; then
  echo ""
  echo "One or more contract builds failed."
  parallel_runner_print_summary
  print_failfast_diagnostics "contracts"
  exit 1
fi

echo ""
parallel_runner_print_summary
