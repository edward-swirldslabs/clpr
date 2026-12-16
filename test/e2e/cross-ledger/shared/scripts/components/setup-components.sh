#!/usr/bin/env bash
# STAGE 2 (components): build + load the reusable CLPR component artifact — the
# endpoint relay image (clpr-relay:latest) — into the kind cluster, then
# install the relay releases the selected networks need.
# Invoked through the product entry point, which sets $PRODUCT.
# Expects NETWORKS (space-separated) and the wiring (CLPR_WIRING) from the caller.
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

stage_banner "2 (components)" "Mirror Node, JSON-RPC Relay, CLPR EVM Endpoint, and other components"

# Stage 1 hoists this build into its own idle window when it knows this stage
# will run — skip it here in that case. RUN_NETWORKS is unset (falls
# through to a fresh build) for any standalone invocation of this script, or
# whenever stage 1 was skipped (--start-at, --skip-networks), preserving
# today's always-rebuild behavior.
if [ "${RUN_NETWORKS:-0}" != "1" ]; then
  bash "$HERE/../build/build-clpr-relay-image.sh"
fi

# Install the relay releases the selected networks need (queue_component_tasks, stage-tasks.sh) — each
# relay's static shape (image, replicas, local networks) + signing Secret, with an EMPTY
# connection list. Connections are overlaid later in the connections stage
# (wire-relays.lib.sh). Relay signing keys are provisioned into the generated
# store here so the connections stage reads back the same key each pod was
# installed with.
NETWORKS="${NETWORKS:-}"

parallel_runner_init "components" "$CLPR_PARALLEL_MAX_COMPONENTS" "$RUN_LOGS_DIR/components" 1

COMPONENTS_ABORTED=0
on_components_interrupt() {
  local sig="$1"
  [ "$COMPONENTS_ABORTED" -eq 1 ] && return 0
  COMPONENTS_ABORTED=1
  echo ""
  echo "Received ${sig}; aborting components stage and stopping child tasks..."
  parallel_runner_abort
}

trap 'on_components_interrupt INT; exit 130' INT
trap 'on_components_interrupt TERM; exit 143' TERM

queue_component_tasks

if ! parallel_runner_run; then
  echo ""
  echo "One or more components tasks failed."
  parallel_runner_print_summary
  print_failfast_diagnostics "components"
  trap - INT TERM
  exit 1
fi

echo ""
parallel_runner_print_summary
trap - INT TERM
stage_completed_banner "2 (components)"
