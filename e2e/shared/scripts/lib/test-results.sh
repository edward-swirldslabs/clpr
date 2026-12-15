#!/usr/bin/env bash
# What stage 6 records under $E2E_RUN_DIR (CI) for .github/scripts/generate-report.ts: one
# tests/<suite>.{json,exit} per suite it runs, tests/<suite>.skipped (the reason) per suite it
# deliberately doesn't, and tests.status for the runner itself. Without E2E_RUN_DIR (a local run)
# nothing is recorded there.
#
# Every suite's wall-clock window also goes to $COVERAGE_INPUTS_DIR/windows.jsonl (CI and local),
# which the API-surface coverage report uses to split what each suite exercised from setup traffic
# (shared/scripts/coverage/).
#
# Sourced by the product test runners and shared/scripts/coverage/collect.sh.

# coverage_inputs_dir <product>: where stage 6 and the coverage collector share raw inputs.
coverage_inputs_dir() {
  if [ -n "${COVERAGE_INPUTS_DIR:-}" ]; then
    echo "$COVERAGE_INPUTS_DIR"
  elif [ -n "${E2E_RUN_DIR:-}" ]; then
    echo "$E2E_RUN_DIR/coverage-inputs"
  else
    echo "$PROJECT_DIR/$1/runtime/coverage-inputs"
  fi
}

# epoch_ms: wall-clock milliseconds. bash 5 has EPOCHREALTIME; macOS's bash 3.2 falls back to perl.
epoch_ms() {
  if [ -n "${EPOCHREALTIME:-}" ]; then
    local t="${EPOCHREALTIME//[.,]/}"
    echo "${t:0:${#t}-3}"
  elif command -v perl >/dev/null 2>&1; then
    perl -MTime::HiRes=time -e 'printf "%d\n", time * 1000'
  else
    echo "$(($(date +%s) * 1000))"
  fi
}

# record_test_window <suite> <start-ms> <exit>: append one windows.jsonl record (no-op unless
# COVERAGE_INPUTS_DIR is set). Parallel tracks append concurrently; each record is one short write.
record_test_window() {
  [ -n "${COVERAGE_INPUTS_DIR:-}" ] || return 0
  mkdir -p "$COVERAGE_INPUTS_DIR"
  printf '{"file":"%s","start_ms":%s,"end_ms":%s,"exit":%s}\n' "$1" "$2" "$(epoch_ms)" "$3" \
    >> "$COVERAGE_INPUTS_DIR/windows.jsonl"
}

# run_reported <suite> <vitest command...>: run the command and return 1 if it failed. With
# E2E_RUN_DIR set, also write the vitest JSON report to tests/<suite>.json and the exit code to
# tests/<suite>.exit, so the report lists the suite whatever it is (a test file, the unit specs, a whole config).
run_reported() {
  local suite="$1" dir ec=0 start
  shift
  start="$(epoch_ms)"
  if [ -z "${E2E_RUN_DIR:-}" ]; then
    "$@" || ec=1
    record_test_window "$suite" "$start" "$ec"
    return "$ec"
  fi
  mkdir -p "$E2E_RUN_DIR/tests"
  # Absolute: a runner may resolve a relative --outputFile from another directory.
  dir="$(cd "$E2E_RUN_DIR/tests" && pwd)"
  "$@" --reporter=verbose --reporter=json "--outputFile=$dir/$suite.json" || ec=1
  echo "$ec" > "$dir/$suite.exit"
  record_test_window "$suite" "$start" "$ec"
  return "$ec"
}

# record_skipped_suite <suite> <reason>: say that the suite is not run, and with E2E_RUN_DIR set
# record why in tests/<suite>.skipped, so the report lists it as skipped instead of omitting it.
# Test files skip themselves with describe.skipIf / runIf, and vitest's JSON report then shows the
# skip. A suite that fails in its globalSetup, before any test runs, can't, and neither can one whose
# files aren't ours to gate. So the runner skips it here.
record_skipped_suite() {
  local suite="$1" reason="$2"
  echo "  SKIPPED: $reason"
  [ -n "${E2E_RUN_DIR:-}" ] || return 0
  mkdir -p "$E2E_RUN_DIR/tests"
  echo "$reason" > "$E2E_RUN_DIR/tests/$suite.skipped"
}

# record_stage_status_on_exit: with E2E_RUN_DIR set, write the runner's exit code to tests.status
# when it exits, so the report also catches a stage 6 that fails outside its suites.
record_stage_status_on_exit() {
  [ -n "${E2E_RUN_DIR:-}" ] || return 0
  mkdir -p "$E2E_RUN_DIR"
  trap 'echo "$?" > "$E2E_RUN_DIR/tests.status"' EXIT
}
