#!/usr/bin/env bash
# Self-contained test suite for shared/scripts/lib/test-results.sh: what stage 6 records under
# $E2E_RUN_DIR for the CI report. The suite command is a fake script, so nothing runs vitest.
#
# Usage:
#   bash shared/test/test-results.test.sh
set -uo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
LIB="$REPO_ROOT/shared/scripts/lib/test-results.sh"
# shellcheck source=SCRIPTDIR/../scripts/lib/test-results.sh
source "$LIB"

PASS=0; FAIL=0
ok()   { echo "  ✅  $1"; PASS=$((PASS+1)); }
bad()  { echo "  ❌  $1"; shift; for l in "$@"; do echo "     $l"; done; FAIL=$((FAIL+1)); }
assert_eq()   { [ "$2" = "$3" ] && ok "$1" || bad "$1" "got:  $2" "want: $3"; }
assert_exit() { [ "$2" = "$3" ] && ok "$1 (exit $2)" || bad "$1" "exit $2, wanted $3"; }

DIR="$(mktemp -d)"
trap 'rm -rf "$DIR"' EXIT

# The fake suite command: records its arguments, and exits with $SUITE_EXIT.
SUITE="$DIR/suite.sh"
cat > "$SUITE" <<'EOF'
#!/usr/bin/env bash
printf '%s\n' "$*" > "$ARGS_FILE"
exit "${SUITE_EXIT:-0}"
EOF
chmod +x "$SUITE"
export ARGS_FILE="$DIR/args"

echo "── run_reported, no E2E_RUN_DIR (a local run) ──"
unset E2E_RUN_DIR
SUITE_EXIT=0 run_reported relay "$SUITE" -c cfg.ts relay.test.ts
assert_exit "returns the suite's status" $? 0
assert_eq "runs the command as given" "$(cat "$ARGS_FILE")" "-c cfg.ts relay.test.ts"
SUITE_EXIT=3 run_reported relay "$SUITE" -c cfg.ts relay.test.ts
assert_exit "a failing suite fails" $? 1

echo "── run_reported, E2E_RUN_DIR set (CI) ──"
export E2E_RUN_DIR="$DIR/run"
SUITE_EXIT=0 run_reported unit "$SUITE" -c unit.config.ts
assert_exit "returns the suite's status" $? 0
assert_eq "adds the JSON report for the suite" "$(cat "$ARGS_FILE")" \
  "-c unit.config.ts --reporter=verbose --reporter=json --outputFile=$DIR/run/tests/unit.json"
assert_eq "records exit 0" "$(cat "$DIR/run/tests/unit.exit")" "0"

SUITE_EXIT=1 run_reported example-app-suite "$SUITE" app-a/ app-b/
assert_exit "a failing suite fails" $? 1
assert_eq "records exit 1" "$(cat "$DIR/run/tests/example-app-suite.exit")" "1"

(cd "$DIR" && E2E_RUN_DIR=run SUITE_EXIT=0 run_reported echo "$SUITE" echo.test.ts)
assert_eq "a relative E2E_RUN_DIR still gives an absolute report path (vitest may resolve it from another root)" \
  "$(cat "$ARGS_FILE")" "echo.test.ts --reporter=verbose --reporter=json --outputFile=$DIR/run/tests/echo.json"

echo "── coverage_inputs_dir ──"
assert_eq "an explicit COVERAGE_INPUTS_DIR wins" \
  "$(COVERAGE_INPUTS_DIR=/x E2E_RUN_DIR=/run coverage_inputs_dir clpr)" "/x"
assert_eq "CI: under E2E_RUN_DIR" "$(unset COVERAGE_INPUTS_DIR; E2E_RUN_DIR=/run coverage_inputs_dir clpr)" "/run/coverage-inputs"
assert_eq "local: the product's runtime dir" \
  "$(unset COVERAGE_INPUTS_DIR E2E_RUN_DIR; PROJECT_DIR=/repo coverage_inputs_dir clpr)" "/repo/clpr/runtime/coverage-inputs"

echo "── suite windows for the coverage report ──"
export COVERAGE_INPUTS_DIR="$DIR/cov"
before="$(epoch_ms)"
SUITE_EXIT=0 run_reported relay "$SUITE" relay.test.ts
SUITE_EXIT=1 run_reported echo "$SUITE" echo.test.ts
after="$(epoch_ms)"
assert_eq "one record per suite" "$(wc -l < "$DIR/cov/windows.jsonl" | tr -d ' ')" "2"
assert_eq "records name and exit code" \
  "$(jq -r '"\(.file):\(.exit)"' "$DIR/cov/windows.jsonl" | paste -sd, -)" "relay:0,echo:1"
assert_eq "start <= end, both inside the run" \
  "$(jq -s --argjson b "$before" --argjson a "$after" 'all(.[]; .start_ms >= $b and .start_ms <= .end_ms and .end_ms <= $a)' "$DIR/cov/windows.jsonl")" "true"
unset COVERAGE_INPUTS_DIR
rm -rf "$DIR/cov"
SUITE_EXIT=0 run_reported relay "$SUITE" relay.test.ts
assert_eq "no record without COVERAGE_INPUTS_DIR" "$([ -e "$DIR/cov" ] && echo written || echo none)" "none"
assert_eq "epoch_ms is milliseconds" "$(epoch_ms | grep -Ec '^[0-9]{13}$')" "1"

echo "── record_stage_status_on_exit ──"
rm -f "$DIR/run/tests.status"
(E2E_RUN_DIR="$DIR/run"; record_stage_status_on_exit; exit 4)
assert_eq "records a failing runner's exit code" "$(cat "$DIR/run/tests.status")" "4"
(E2E_RUN_DIR="$DIR/run"; record_stage_status_on_exit; true)
assert_eq "records a clean end" "$(cat "$DIR/run/tests.status")" "0"
rm -f "$DIR/run/tests.status"
(unset E2E_RUN_DIR; record_stage_status_on_exit; exit 2)
assert_eq "writes nothing on a local run" "$([ -e "$DIR/run/tests.status" ] && echo written || echo none)" "none"

echo "── record_skipped_suite ──"
export E2E_RUN_DIR="$DIR/skip-run"
out="$(record_skipped_suite example-app-suite "waiting for a fix")"
assert_eq "says the suite is skipped and why" "$out" "  SKIPPED: waiting for a fix"
assert_eq "records the reason for the report" "$(cat "$DIR/skip-run/tests/example-app-suite.skipped")" "waiting for a fix"
assert_eq "records no exit code: the suite did not run" \
  "$([ -e "$DIR/skip-run/tests/example-app-suite.exit" ] && echo written || echo none)" "none"
unset E2E_RUN_DIR
out="$(record_skipped_suite example-app-suite "waiting for a fix")"
assert_eq "still says it on a local run" "$out" "  SKIPPED: waiting for a fix"

echo ""
echo "Passed: $PASS  Failed: $FAIL"
[ "$FAIL" -eq 0 ]
