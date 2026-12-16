#!/usr/bin/env bash
# STAGE 6: run the CLPR test suites for the selected scenarios, in a FIXED order,
# continuing past failures, exiting non-zero if any GATING suite failed.
#
# The suite file list is derived from the scenario catalog via the planner (no
# hand-maintained arrays). vitest does not honor the order files are passed on
# one CLI invocation, so we run one file per invocation in this loop to keep the
# order deterministic. Non-gating (known-issue) suites run last and never gate.
set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=SCRIPTDIR/../../../shared/scripts/helpers/helpers.sh
source "$SCRIPT_DIR/../../../shared/scripts/helpers/helpers.sh"
# --env <id> selects an external environment (a named set of already deployed networks): E2E_ENV makes
# set-env-vars.sh and the vitest setup files load that environment's <ID>_-prefixed .env variables only.
# Read it before set-env-vars.sh is sourced; the argument loop below only skips it.
for ((_i = 1; _i <= $#; _i++)); do
  if [ "${!_i}" = "--env" ]; then
    _j=$((_i + 1))
    [ -n "${!_j:-}" ] || { echo "--env needs an environment id" >&2; exit 1; }
    export E2E_ENV="${!_j}"
  fi
done
# set-env-vars.sh lets only a test runner run against E2E_ENV's environment.
export E2E_ENV_RUNNER=1

# Export the sibling repo dirs (CLPR_SMART_CONTRACTS_DIR, ...), read-only .env, and
# the generated store so the vitest process + its workers inherit them — the test
# fixtures resolve clpr-smart-contracts via CLPR_SMART_CONTRACTS_DIR, not a path guess.
# shellcheck source=SCRIPTDIR/../../../shared/scripts/helpers/set-env-vars.sh
source "$SCRIPT_DIR/../../../shared/scripts/helpers/set-env-vars.sh" clpr
set +e  # set-env-vars turns on -e; this runner must continue past failing suites
# shellcheck source=SCRIPTDIR/../../../shared/scripts/lib/test-results.sh
source "$SCRIPT_DIR/../../../shared/scripts/lib/test-results.sh"
# Suite windows for the coverage report; parallel tracks inherit it.
COVERAGE_INPUTS_DIR="$(coverage_inputs_dir clpr)"
export COVERAGE_INPUTS_DIR
cd "$PROJECT_DIR"
PLAN="clpr/scripts/plan.ts"
CONFIG="clpr/vitest.config.ts"

SCEN_ARGS=()
TRACK_FILES=()
while [ $# -gt 0 ]; do
  case "$1" in
    --scenarios) SCEN_ARGS+=(--scenarios "$2"); shift 2;;
    --env) shift 2;;
    --track-file) TRACK_FILES+=("$2"); shift 2;;
    -h|--help) echo "usage: run-clpr-tests.sh [--scenarios ids] [--env id]  (--track-file <file>... is test-tracks.sh's)"; exit 0;;
    *) echo "unknown arg: $1" >&2; exit 1;;
  esac
done

# One banner for the whole stage; a track (--track-file) is a child invocation of this runner.
if [ ${#TRACK_FILES[@]} -eq 0 ]; then
  stage_banner "6 (tests)" "Run tests (clpr)"
  record_stage_status_on_exit
  # Baseline for the coverage report's gRPC dimension: the nodes' per-method call counters
  # before any suite runs (shared/scripts/coverage/scrape-grpc-metrics.sh; never fails).
  # An external environment's nodes aren't this run's: the coverage report collects from the nodes the run starts.
  if [ -z "${E2E_ENV:-}" ]; then
    rm -rf "$COVERAGE_INPUTS_DIR/grpc-before-tests"
    bash "$PROJECT_DIR/shared/scripts/coverage/scrape-grpc-metrics.sh" "$COVERAGE_INPUTS_DIR/grpc-before-tests"
  fi
fi

# run_file <test-file> <bail> [non-gating] -> returns 1 if it failed; with E2E_RUN_DIR set, records the suite for
# the CI report (run_reported), named after the file's basename (known-issue-<basename> for a non-gating file or one
# under known-issues/). clpr/vitest.unit.config.ts runs the unit specs via their own config (no chain), recorded as suite `unit`.
run_file() {
  local file="$1" suite args
  if [ "$file" = "clpr/vitest.unit.config.ts" ]; then
    suite="unit"; args=(-c "$file")
  else
    suite="$(basename "$file" .test.ts)"; args=(-c "$CONFIG" "$file" --bail="$2")
    # A non-gating file's results carry the known-issue- prefix the CI report reads as non-gating.
    [[ "$file" == */known-issues/* || "${3:-}" == "non-gating" ]] && suite="known-issue-${suite}"
  fi
  echo ""
  echo "======================================================================"
  echo "  vitest $file"
  echo "======================================================================"
  run_reported "$suite" npx vitest run "${args[@]}"
}

# Track mode (--track-file, from test-tracks.sh): run the given files in order, continuing past failures.
if [ ${#TRACK_FILES[@]} -gt 0 ]; then
  track_rc=0
  for f in "${TRACK_FILES[@]}"; do run_file "$f" 0 || track_rc=1; done
  exit "$track_rc"
fi

# --env <id>: no setup. The plan comes from the environment's registry entry, and a preflight checks its values first.
if [ -n "${E2E_ENV:-}" ] && [ ${#TRACK_FILES[@]} -eq 0 ]; then
  # shellcheck source=SCRIPTDIR/../../../shared/scripts/lib/external-env.sh
  source "$SCRIPT_DIR/../../../shared/scripts/lib/external-env.sh"
  prepare_external_run clpr "$PLAN" "${#SCEN_ARGS[@]}" || exit 1
fi

# Capture the planner's output before reading it: a `< <(...)` read ignores the
# planner's exit code, so a suite it refused to resolve would leave an empty list
# and a false "all gating suites passed".
if ! GATING_OUTPUT="$(npx tsx "$PLAN" suites ${SCEN_ARGS[@]+"${SCEN_ARGS[@]}"})"; then
  echo "Error: failed to resolve gating CLPR suites." >&2
  exit 1
fi
GATING=(); while IFS= read -r f; do [ -n "$f" ] && GATING+=("$f"); done <<< "$GATING_OUTPUT"

if ! NONGATING_OUTPUT="$(npx tsx "$PLAN" suites --non-gating ${SCEN_ARGS[@]+"${SCEN_ARGS[@]}"})"; then
  echo "Error: failed to resolve non-gating CLPR suites." >&2
  exit 1
fi
NONGATING=(); while IFS= read -r f; do [ -n "$f" ] && NONGATING+=("$f"); done <<< "$NONGATING_OUTPUT"

# Ready to run the suites. The gating suites are run first, in the order returned by the planner.
echo "Running CLPR test suites for scenarios: ${SCEN_ARGS[*]:-all}"
echo " -- Gating suites (failures exit non-zero): ${GATING[*]:-none}"
echo " -- Non-gating suites (failures do NOT exit non-zero): ${NONGATING[*]:-none}"

failed=()
# E2E_TEST_POOL_SIZE>1 runs the gating files by their declared placement
# (SUITE_PLACEMENT, shared/scripts/lib/test-tracks.sh), continuing past failures.
if [ "${E2E_TEST_POOL_SIZE:-1}" -gt 1 ] && [ ${#GATING[@]} -gt 0 ]; then
  if ! NETWORK_OUTPUT="$(npx tsx "$PLAN" networks ${SCEN_ARGS[@]+"${SCEN_ARGS[@]}"})"; then
    echo "Error: failed to resolve CLPR test networks." >&2
    exit 1
  fi
  # shellcheck source=SCRIPTDIR/../../../shared/scripts/lib/test-tracks.sh
  source "$SCRIPT_DIR/../../../shared/scripts/lib/test-tracks.sh"
  # shellcheck disable=SC2086  # one network id per line
  fund_networks="$(test_tracks_fund_networks $NETWORK_OUTPUT)"
  run_test_schedule "$PLAN" "$SCRIPT_DIR/run-clpr-tests.sh" "$fund_networks" "${GATING[@]}" || exit 1
  failed+=(${TEST_TRACKS_FAILED[@]+"${TEST_TRACKS_FAILED[@]}"})
  GATING=()
fi
if [ ${#GATING[@]} -gt 0 ]; then
  # If the ping-pong round trips (transport/pingpong.test.ts) are among the tests, the tests exit at the first failure.
  # Devs can use the CONTINUE_ON_FAILURE env var to override this behavior and continue past failures.
  BAIL=0
  if [[ "${CONTINUE_ON_FAILURE:-}" == "1" ]]; then
    echo " -- CONTINUE_ON_FAILURE is set; will continue past failures."
  else
    for f in "${GATING[@]}"; do
      [[ "$f" == *transport/pingpong.test.ts ]] && BAIL=1 && echo " -- Found transport/pingpong.test.ts; will exit on first failure." && break
    done
  fi
  for f in "${GATING[@]}"; do
    if ! run_file "$f" "$BAIL"; then
      failed+=("$f")
      [[ "$BAIL" -eq 1 ]] && break
    fi
  done
fi

known_failed=()
if [ ${#NONGATING[@]} -gt 0 ]; then
  for f in "${NONGATING[@]}"; do run_file "$f" 0 non-gating || known_failed+=("$f"); done
fi

echo ""
echo "======================================================================"
if [ ${#known_failed[@]} -ne 0 ]; then
  echo "  KNOWN-ISSUE suites failed as expected (NOT gating): ${known_failed[*]}"
fi
if [ ${#failed[@]} -ne 0 ]; then
  echo "  CLPR suites FAILED: ${failed[*]}"
  echo "======================================================================"
  exit 1
fi
echo "  All gating CLPR suites passed."
echo "======================================================================"
stage_completed_banner "6 (tests)"
