#!/usr/bin/env bash
# shellcheck shell=bash
# Sourced by the stage-6 runners (run-clpr-tests.sh) for a run against the external
# environment E2E_ENV names (--env <id>): no setup, a plan from the environment's registry entry
# (catalog/environments.ts), and a preflight of its values before any test.

# prepare_external_run <product> <plan.ts> <count of --scenarios args>
#   Plans the run (external-<id> profile) into the environment's own runtime dir and points the runner at it
#   (E2E_PLAN, E2E_SHARD), runs sequentially, and runs the preflight. Returns 1 on any problem.
prepare_external_run() {
  local product="$1" plan="$2" scenarios="$3" dir
  if [ "$scenarios" -gt 0 ]; then
    echo "Error: --scenarios and --env both select what runs; an environment's plan comes from its entry in catalog/environments.ts. Use one." >&2
    return 1
  fi
  # Concurrent tracks each send from a key derived from the deployer's, funded on every network before the
  # first phase: on a shared environment that spends real funds with no cap, so an external run is sequential.
  if [ "${E2E_TEST_POOL_SIZE:-1}" -gt 1 ]; then
    echo " -- --env $E2E_ENV: running the files one at a time (E2E_TEST_POOL_SIZE=$E2E_TEST_POOL_SIZE ignored), so no track key is funded."
  fi
  export E2E_TEST_POOL_SIZE=1

  dir="$(dirname "$STATE_FILE")"
  mkdir -p "$dir"
  export E2E_PLAN="$dir/plan.json" E2E_SHARD="env-$E2E_ENV"
  if ! npx tsx "$plan" --profile "external-$E2E_ENV" --check warn --out "$E2E_PLAN" > "$dir/plan.txt" 2>&1; then
    cat "$dir/plan.txt" >&2
    echo "Error: planning the run against $E2E_ENV failed." >&2
    return 1
  fi
  echo " -- --env $E2E_ENV: $(grep -m1 "^external-" "$dir/plan.txt") (the plan: $dir/plan.txt)"
  npx tsx "$PROJECT_DIR/shared/scripts/env/preflight.ts" "$product"
}
