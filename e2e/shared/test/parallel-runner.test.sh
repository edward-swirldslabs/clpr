#!/usr/bin/env bash
# Self-contained test suite for shared/scripts/lib/parallel-runner.sh: what a
# stage reports when it fails.
#
# Requires: bash. Tasks are tiny bash snippets; nothing touches a cluster.
#
# What matters here is that the failure summary points at the culprit. A task the
# runner kills during fail-fast cancellation is a victim and must read
# `cancelled`, never `failed`, and must take its child processes with it. A task
# refused for an unknown dependency is the culprit: it must be the root cause
# candidate, with the reason in its log.
#
# Usage:
#   bash shared/test/parallel-runner.test.sh
#   bash shared/test/parallel-runner.test.sh -v   # verbose
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
RUNNER="$REPO_ROOT/shared/scripts/lib/parallel-runner.sh"

VERBOSE=false
[[ "${1:-}" == "-v" ]] && VERBOSE=true

# ── Helpers ───────────────────────────────────────────────────────────────────

PASS=0; FAIL=0

assert_contains() {
  local desc="$1" haystack="$2" needle="$3"
  if echo "$haystack" | grep -qF -- "$needle"; then
    echo "  ✅  $desc"; ((PASS++)) || true
  else
    echo "  ❌  $desc"
    echo "     output did not contain: $needle"
    $VERBOSE && echo "     full output: $haystack"
    ((FAIL++)) || true
  fi
}

assert_not_contains() {
  local desc="$1" haystack="$2" needle="$3"
  if echo "$haystack" | grep -qF -- "$needle"; then
    echo "  ❌  $desc"
    echo "     output unexpectedly contained: $needle"
    $VERBOSE && echo "     full output: $haystack"
    ((FAIL++)) || true
  else
    echo "  ✅  $desc"; ((PASS++)) || true
  fi
}

# run_stage <dir> <task-spec>... -> the run's exit code, summary and fail-fast
# diagnostics. Each spec is "<id>|<deps>|<bash snippet>". Runs in a subshell so
# every case starts from a fresh runner.
run_stage() {
  local dir="$1"; shift
  (
    # shellcheck source=SCRIPTDIR/../scripts/lib/parallel-runner.sh
    source "$RUNNER"
    export RUN_LOGS_DIR="$dir"
    # Keep the deliberate failures out of the real job summary in CI.
    export GITHUB_STEP_SUMMARY="$dir/step-summary.md"
    parallel_runner_init "stage" 4 "$dir/stage" 1 >/dev/null
    local spec id deps snippet
    for spec in "$@"; do
      IFS='|' read -r id deps snippet <<< "$spec"
      parallel_runner_add_task "$id" "$deps" -- bash -c "$snippet"
    done
    local rc=0
    parallel_runner_run >/dev/null 2>&1 || rc=$?
    echo "run exit $rc"
    parallel_runner_print_summary
    print_failfast_diagnostics "stage"
  )
}

# ── 1. Fail-fast cancellation ─────────────────────────────────────────────────
echo ""
echo "1. A failing task cancels its running sibling, children included"
DIR="$(mktemp -d)"
OUT="$(run_stage "$DIR" \
  "boom||sleep 1; exit 3" \
  "slow||sleep 300 & echo \$! > '$DIR/child.pid'; wait")"
sleep 0.5
assert_not_contains "the run fails"                  "$OUT" "run exit 0"
assert_contains "the failing task reads failed"      "$OUT" "  - boom: failed"
assert_contains "the killed sibling reads cancelled" "$OUT" "  - slow: cancelled"
assert_contains "the culprit is the candidate"       "$OUT" "root cause candidate: boom"
if kill -0 "$(cat "$DIR/child.pid")" 2>/dev/null; then
  echo "  ❌  the cancelled task's child is stopped"; ((FAIL++)) || true
  kill "$(cat "$DIR/child.pid")" 2>/dev/null || true
else
  echo "  ✅  the cancelled task's child is stopped"; ((PASS++)) || true
fi
rm -rf "$DIR"

# ── 2. Unknown dependency ─────────────────────────────────────────────────────
echo ""
echo "2. A task with an unknown dependency is the candidate, with the reason logged"
DIR="$(mktemp -d)"
OUT="$(run_stage "$DIR" \
  "slow||sleep 300" \
  "besu1|prepare_besu_image|true")"
assert_not_contains "the run fails"                    "$OUT" "run exit 0"
assert_contains "the refused task reads failed"        "$OUT" "  - besu1: failed"
assert_contains "the running sibling reads cancelled"  "$OUT" "  - slow: cancelled"
assert_contains "the refused task is the candidate"    "$OUT" "root cause candidate: besu1"
assert_contains "its log names the missing dependency" "$OUT" "depends on unknown task 'prepare_besu_image'"
rm -rf "$DIR"

# ── 3. Success ────────────────────────────────────────────────────────────────
echo ""
echo "3. Tasks that succeed, in dependency order"
DIR="$(mktemp -d)"
OUT="$(run_stage "$DIR" \
  "first||true" \
  "second|first|true")"
assert_contains "the run passes"       "$OUT" "run exit 0"
assert_contains "the first succeeds"   "$OUT" "  - first: success"
assert_contains "the second succeeds"  "$OUT" "  - second: success"
assert_contains "no candidate is named" "$OUT" "No specific failed task could be identified"
rm -rf "$DIR"

# ── Summary ───────────────────────────────────────────────────────────────────

echo ""
echo "════════════════════════════════════════════════════════"
echo " Results: ✅ $PASS passed  ❌ $FAIL failed"
echo "════════════════════════════════════════════════════════"
echo ""

[[ $FAIL -eq 0 ]]
