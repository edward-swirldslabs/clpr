#!/usr/bin/env bash
# Self-contained test suite for .github/scripts/bg-task.sh — the helper that runs
# a workflow command in the background and joins it in a later step. No cluster
# needed.
#
# Usage:
#   bash shared/test/bg-task.test.sh
set -uo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
BG_TASK="$REPO_ROOT/.github/scripts/bg-task.sh"

PASS=0; FAIL=0
ok()   { echo "  ✅  $1"; PASS=$((PASS+1)); }
bad()  { echo "  ❌  $1"; shift; for l in "$@"; do echo "     $l"; done; FAIL=$((FAIL+1)); }
assert_eq()       { [ "$2" = "$3" ] && ok "$1" || bad "$1" "got:  $2" "want: $3"; }
assert_exit()     { [ "$2" = "$3" ] && ok "$1 (exit $2)" || bad "$1" "exit $2, wanted $3"; }
assert_contains() { echo "$2" | grep -qF -- "$3" && ok "$1" || bad "$1" "output lacked: $3"; }
assert_empty()    { [ ! -s "$2" ] && ok "$1" || bad "$1" "$2 was not empty: $(cat "$2")"; }

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

# Each case gets its own run dir plus a distinct set of GITHUB_* files for the
# starting step and for the waiting step.
new_case() {
  CASE_DIR="$WORK/$1"
  mkdir -p "$CASE_DIR"
  export E2E_RUN_DIR="$CASE_DIR/run"
  for kind in start wait; do
    for var in ENV PATH OUTPUT; do : > "$CASE_DIR/$kind.$var"; done
  done
}
start_task() {
  GITHUB_ENV="$CASE_DIR/start.ENV" GITHUB_PATH="$CASE_DIR/start.PATH" GITHUB_OUTPUT="$CASE_DIR/start.OUTPUT" \
    bash "$BG_TASK" start "$@"
}
wait_task() {
  GITHUB_ENV="$CASE_DIR/wait.ENV" GITHUB_PATH="$CASE_DIR/wait.PATH" GITHUB_OUTPUT="$CASE_DIR/wait.OUTPUT" \
    bash "$BG_TASK" wait "$@"
}
wait_for_exit_file() {
  local file="$E2E_RUN_DIR/bg/$1/exit" tries=0
  while [ ! -f "$file" ] && [ "$tries" -lt 100 ]; do sleep 0.1; tries=$((tries+1)); done
  [ -f "$file" ]
}

echo "── exit code ──"
new_case exit-ok
start_task t -- true >/dev/null
wait_task t >/dev/null 2>&1; assert_exit "a succeeding command joins with 0" $? 0

new_case exit-fail
start_task t -- bash -c 'exit 7' >/dev/null
out="$(wait_task t 2>&1)"; rc=$?
assert_exit "a failing command's code is propagated" $rc 7
assert_contains "the failure is named" "$out" "[bg] t: failed with exit code 7"

echo "── log ──"
new_case log
start_task t -- bash -c 'echo first line; echo to stderr >&2' >/dev/null
out="$(wait_task t 2>&1)"
assert_contains "stdout reaches the wait output" "$out" "first line"
assert_contains "stderr reaches the wait output" "$out" "to stderr"
assert_contains "the timing line is printed" "$out" "[bg] t: ran "

new_case log-live
start_task t -- bash -c 'sleep 1; echo late line' >/dev/null
out="$(wait_task t 2>&1)"
assert_contains "wait blocks until the command finishes" "$out" "late line"

echo "── env, path and output replay ──"
new_case replay
start_task t -- bash -c 'echo FOO=bar >> "$GITHUB_ENV"; echo /x/bin >> "$GITHUB_PATH"; echo k=v >> "$GITHUB_OUTPUT"' >/dev/null
wait_for_exit_file t
assert_empty "nothing reaches the waiting step's env before the wait" "$CASE_DIR/wait.ENV"
assert_empty "nothing reaches the waiting step's path before the wait" "$CASE_DIR/wait.PATH"
wait_task t >/dev/null 2>&1
assert_eq "env is replayed into the waiting step" "$(cat "$CASE_DIR/wait.ENV")" "FOO=bar"
assert_eq "path is replayed into the waiting step" "$(cat "$CASE_DIR/wait.PATH")" "/x/bin"
assert_eq "output is replayed into the waiting step" "$(cat "$CASE_DIR/wait.OUTPUT")" "k=v"
assert_empty "the starting step's env file is never written" "$CASE_DIR/start.ENV"
assert_empty "the starting step's path file is never written" "$CASE_DIR/start.PATH"
assert_empty "the starting step's output file is never written" "$CASE_DIR/start.OUTPUT"

new_case replay-on-failure
start_task t -- bash -c 'echo FOO=bar >> "$GITHUB_ENV"; exit 3' >/dev/null
wait_task t >/dev/null 2>&1
assert_eq "env is replayed even when the command failed" "$(cat "$CASE_DIR/wait.ENV")" "FOO=bar"

echo "── already finished ──"
new_case finished
start_task t -- bash -c 'echo already done' >/dev/null
wait_for_exit_file t
out="$(wait_task t 2>&1)"; rc=$?
assert_exit "joining a finished task succeeds" $rc 0
assert_contains "its whole log is still printed" "$out" "already done"

echo "── misuse fails loudly ──"
new_case unknown
out="$(wait_task nope 2>&1)"; rc=$?
assert_exit "waiting on an unknown task fails" $rc 1
assert_contains "the unknown task is named" "$out" "unknown task 'nope'"

new_case twice-start
start_task t -- true >/dev/null
out="$(start_task t -- true 2>&1)"; rc=$?
assert_exit "starting a task twice fails" $rc 1
assert_contains "the duplicate is named" "$out" "task 't' was already started"

new_case twice-wait
start_task t -- true >/dev/null
wait_task t >/dev/null 2>&1
out="$(wait_task t 2>&1)"; rc=$?
assert_exit "joining a task twice fails" $rc 1
assert_contains "the double join is named" "$out" "task 't' was already joined"

new_case no-command
out="$(start_task t 2>&1)"; rc=$?
assert_exit "starting without a command fails" $rc 2
assert_contains "usage is printed" "$out" "usage:"

new_case bad-name
out="$(start_task 'a/b' -- true 2>&1)"; rc=$?
assert_exit "a path-like task name fails" $rc 2

new_case no-run-dir
out="$(env -u E2E_RUN_DIR bash "$BG_TASK" start t -- true 2>&1)"; rc=$?
assert_exit "a missing E2E_RUN_DIR fails" $rc 1
assert_contains "E2E_RUN_DIR is named" "$out" "E2E_RUN_DIR"

echo "── a killed task ──"
new_case killed
start_task t -- bash -c 'kill -9 $PPID' >/dev/null
out="$(wait_task t 2>&1)"; rc=$?
assert_exit "a task killed before recording its exit code fails" $rc 1
assert_contains "the missing exit code is named" "$out" "[bg] t: died without recording an exit code"

echo ""
echo "Passed: $PASS  Failed: $FAIL"
[ "$FAIL" -eq 0 ]
