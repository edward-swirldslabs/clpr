#!/usr/bin/env bash
# Self-contained test suite for .github/scripts/run-setup.sh's join of a
# background task (E2E_JOIN_BG_TASK): the task is joined inside the stage, and
# a failed join fails the stage in setup.status and steps.jsonl without running
# setup. The orchestrator is a stub, so no cluster is needed.
#
# Usage:
#   bash shared/test/run-setup.test.sh
set -uo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
RUN_SETUP="$REPO_ROOT/.github/scripts/run-setup.sh"
BG_TASK="$REPO_ROOT/.github/scripts/bg-task.sh"

PASS=0; FAIL=0
ok()   { echo "  ✅  $1"; PASS=$((PASS+1)); }
bad()  { echo "  ❌  $1"; shift; for l in "$@"; do echo "     $l"; done; FAIL=$((FAIL+1)); }
assert_eq()       { [ "$2" = "$3" ] && ok "$1" || bad "$1" "got:  $2" "want: $3"; }
assert_exit()     { [ "$2" = "$3" ] && ok "$1 (exit $2)" || bad "$1" "exit $2, wanted $3"; }
assert_contains() { grep -qF -- "$3" <<< "$2" && ok "$1" || bad "$1" "output lacked: $3"; }
assert_file()     { [ -e "$2" ] && ok "$1" || bad "$1" "missing file: $2"; }
assert_no_file()  { [ ! -e "$2" ] && ok "$1" || bad "$1" "unexpected file: $2"; }

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

# new_case <name> [<stub exit code>]: a project dir whose orchestrator is a stub that records that it ran.
new_case() {
  CASE_DIR="$WORK/$1"
  PROJECT="$CASE_DIR/project"
  mkdir -p "$PROJECT/clpr/scripts"
  cat > "$PROJECT/clpr/scripts/setup-scenarios.sh" <<STUB
#!/usr/bin/env bash
echo "=== Step: Stub setup ==="
echo "stub setup ran"
touch "$CASE_DIR/setup-ran"
exit ${2:-0}
STUB
  export E2E_RUN_DIR="$CASE_DIR/run"
  # What the prerequisites stage leaves for the later stages to append to.
  mkdir -p "$E2E_RUN_DIR"
  : > "$E2E_RUN_DIR/setup.log"; : > "$E2E_RUN_DIR/steps.jsonl"
  for var in ENV PATH OUTPUT; do : > "$CASE_DIR/GITHUB_$var"; done
}
start_task() { bash "$BG_TASK" start "$@" > /dev/null; }
# run_stage [<join task>]: the stage under test; prints its output, returns its exit code.
run_stage() {
  env PROJECT_DIR="$PROJECT" E2E_PRODUCT=clpr SETUP_STAGE=deploy E2E_JOIN_BG_TASK="${1:-}" \
    GITHUB_ENV="$CASE_DIR/GITHUB_ENV" GITHUB_PATH="$CASE_DIR/GITHUB_PATH" GITHUB_OUTPUT="$CASE_DIR/GITHUB_OUTPUT" \
    bash "$RUN_SETUP" 2>&1
}
status() { cat "$E2E_RUN_DIR/setup.status"; }
step_field() { jq -r --arg name "$1" "select(.name == \$name) | .$2" "$E2E_RUN_DIR/steps.jsonl"; }

echo "── a stage without a join ──"
new_case no-join 3
out="$(run_stage)"; rc=$?
assert_exit "exits with setup's code" $rc 3
assert_eq "setup.status holds it" "$(status)" 3
assert_contains "setup's output reaches the console" "$out" "stub setup ran"

echo "── a joined task that succeeds ──"
new_case join-ok
start_task contracts -- bash -c 'echo contracts built'
out="$(run_stage contracts)"; rc=$?
assert_exit "the stage succeeds" $rc 0
assert_eq "setup.status is 0" "$(status)" 0
assert_file "setup ran after the join" "$CASE_DIR/setup-ran"
assert_contains "the task's log reaches the console" "$out" "contracts built"
assert_contains "the join timing line reaches the console" "$out" "[bg] contracts: ran "
assert_eq "the task output is shown once" "$(grep -c 'contracts built' <<< "$out")" 1
assert_eq "the stub's output is shown once" "$(grep -c 'stub setup ran' <<< "$out")" 1
assert_contains "the join is in the stage log" "$(cat "$E2E_RUN_DIR/setup.log")" "contracts built"
assert_eq "the join is a passed step" "$(step_field "Join background task contracts" status)" passed
assert_eq "setup is a passed step" "$(step_field "Stub setup" status)" passed

echo "── a joined task that fails ──"
new_case join-fail
start_task contracts -- bash -c 'echo forge exploded; exit 4'
out="$(run_stage contracts)"; rc=$?
assert_exit "the stage fails with the task's code" $rc 4
assert_eq "setup.status holds it" "$(status)" 4
assert_no_file "setup did not run" "$CASE_DIR/setup-ran"
assert_contains "the task's log reaches the console" "$out" "forge exploded"
assert_eq "the join is the failed step" "$(step_field "Join background task contracts" status)" failed
assert_contains "the failure is in the stage log" "$(cat "$E2E_RUN_DIR/setup.log")" "forge exploded"
assert_eq "exit_code is output for the step" "$(cat "$CASE_DIR/GITHUB_OUTPUT")" "exit_code=4"

echo "── a joined task that was never started ──"
new_case join-unknown
out="$(run_stage contracts)"; rc=$?
assert_exit "the stage fails" $rc 1
assert_no_file "setup did not run" "$CASE_DIR/setup-ran"
assert_contains "the unknown task is named" "$out" "unknown task 'contracts'"
assert_eq "setup.status is failed" "$(status)" 1

echo ""
echo "Passed: $PASS  Failed: $FAIL"
[ "$FAIL" -eq 0 ]
