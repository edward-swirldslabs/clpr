#!/usr/bin/env bash
# Sourced. Queues, on the parallel runner, the forge builds stages 3 and 5 consume:
# clpr-smart-contracts + the CLPR fixtures. Used by setup-networks.sh, which hoists
# them into stage 1's idle window, and by prepare-contracts.sh, which CI runs as a
# background task ahead of stage 1.
#
# Needs helpers.sh, parallel-runner.sh, PROJECT_DIR and PRODUCT.

# queue_contract_builds <log dir>: the task logs go to <log dir>/prepare_*.log.
queue_contract_builds() {
  local log_dir="${1:?log dir required}"

  echo ""
  echo "=== Step: Queue clpr-smart-contracts + CLPR fixtures build (log: $log_dir/prepare_clpr_contracts_build.log) ==="
  parallel_runner_add_task "prepare_clpr_contracts_build" "" -- env PRODUCT="$PRODUCT" bash "$PROJECT_DIR/shared/scripts/build/build-clpr-contracts.sh"
}
