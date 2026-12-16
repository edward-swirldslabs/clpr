#!/usr/bin/env bash
# Self-contained test suite for .github/scripts/parse-setup-steps.py — the
# setup.log → steps.jsonl parser behind the e2e report's step table.
#
# Requires: bash, python3, jq. No cluster needed: the inputs are fixture logs.
#
# Usage:
#   bash shared/test/parse-setup-steps.test.sh
set -uo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
PARSER="$REPO_ROOT/.github/scripts/parse-setup-steps.py"

PASS=0; FAIL=0
ok()   { echo "  ✅  $1"; PASS=$((PASS+1)); }
bad()  { echo "  ❌  $1"; shift; for l in "$@"; do echo "     $l"; done; FAIL=$((FAIL+1)); }
assert_eq()   { [ "$2" = "$3" ] && ok "$1" || bad "$1" "got:  $2" "want: $3"; }
assert_exit() { [ "$2" = "$3" ] && ok "$1 (exit $2)" || bad "$1" "exit $2, wanted $3"; }

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

# parse <log> <setup_exit> <line_offset> — appends to $WORK/steps.jsonl.
parse() { python3 "$PARSER" "$1" "$WORK/steps.jsonl" "$2" "$3" 2>/dev/null; }
# step_field <record index> <jq path>
step_field() { jq -sr ".[$1]$2" "$WORK/steps.jsonl"; }

cat > "$WORK/networks.log" <<'LOG'
=== ⭐ STAGE 1 (networks): Setup networks (clpr)
[networks] task started: besu1 (log: /logs/networks/besu1.log)
=== networks task summary ===
  - besu1: success in 42s (log: /logs/networks/besu1.log)
  - hiero1: success (log: /logs/networks/hiero1.log)
  - besu2: failed in 7s (log: /logs/networks/besu2.log)
LOG

cat > "$WORK/components.log" <<'LOG'
=== ⭐ STAGE 2 (components): Relays
=== components task summary ===
  - relay-a: success in 3s (log: /logs/components/relay-a.log)
=== Step: Wire relays ===
done
LOG

echo "── task summary lines ──"
: > "$WORK/steps.jsonl"
parse "$WORK/networks.log" 0 0; assert_exit "parses a stage log" $? 0
assert_eq "one step record"                  "$(jq -s length "$WORK/steps.jsonl")" 1
assert_eq "step id from the stage banner"    "$(step_field 0 .id)" "1 (networks)"
assert_eq "all three summary lines parsed"   "$(step_field 0 .task_summary_count)" 3
assert_eq "summary stage captured"           "$(step_field 0 '.task_summaries[0].stage')" "networks"
assert_eq "'success in Ns' → success"        "$(step_field 0 '.task_summaries[0].status')" "success"
assert_eq "'success in Ns' keeps the log"    "$(step_field 0 '.task_summaries[0].log')" "/logs/networks/besu1.log"
assert_eq "plain 'success' → success"        "$(step_field 0 '.task_summaries[1].status')" "success"
assert_eq "'failed in Ns' → failed"          "$(step_field 0 '.task_summaries[2].status')" "failed"
assert_eq "'failed in Ns' keeps the task id" "$(step_field 0 '.task_summaries[2].task_id')" "besu2"
assert_eq "task_failed_count counts failures" "$(step_field 0 .task_failed_count)" 1

echo "── setup_exit ──"
: > "$WORK/steps.jsonl"
parse "$WORK/networks.log" 1 0
assert_eq "last step fails when setup_exit != 0" "$(step_field 0 .status)" "failed"
: > "$WORK/steps.jsonl"
parse "$WORK/networks.log" 0 0
assert_eq "last step passes when setup_exit == 0" "$(step_field 0 .status)" "passed"

echo "── line_offset ──"
: > "$WORK/steps.jsonl"
parse "$WORK/components.log" 0 0
assert_eq "no offset: first step starts at line 1" "$(step_field 0 .line_start)" 1
assert_eq "no offset: first step ends at line 3"   "$(step_field 0 .line_end)" 3
assert_eq "no offset: second step starts at line 4" "$(step_field 1 .line_start)" 4
: > "$WORK/steps.jsonl"
parse "$WORK/components.log" 0 6
assert_eq "offset shifts line_start" "$(step_field 0 .line_start)" 7
assert_eq "offset shifts line_end"   "$(step_field 0 .line_end)" 9
assert_eq "offset shifts every step" "$(step_field 1 .line_end)" 11

echo "── append mode ──"
: > "$WORK/steps.jsonl"
parse "$WORK/networks.log" 0 0
parse "$WORK/components.log" 1 6
assert_eq "second invocation appends"         "$(jq -s length "$WORK/steps.jsonl")" 3
assert_eq "first invocation's record kept"    "$(step_field 0 .id)" "1 (networks)"
assert_eq "appended records follow in order"  "$(step_field 1 .id)" "2 (components)"
assert_eq "only the appended run's last step fails" "$(step_field 2 .status)" "failed"

# ── run-setup.sh around the parser, with the setup scripts stubbed ──────────
# Each stub prints one step marker, the args it received and the setup.status
# it sees mid-run, then exits with $STUB_EXIT.
PROJ="$WORK/proj"; RUN="$WORK/run"
mkdir -p "$PROJ/clpr/scripts" "$PROJ/shared/scripts"
for stub in clpr/scripts/setup-scenarios.sh shared/scripts/setup-prereqs.sh; do
  cat > "$PROJ/$stub" <<'STUB'
echo "=== Step: stub ==="
echo "args: $*"
echo "status mid-run: $(cat "$E2E_RUN_DIR/setup.status")"
exit "${STUB_EXIT:-0}"
STUB
done
# run_setup <stage or ""> <stub exit>
run_setup() {
  env -u SETUP_STAGE ${1:+SETUP_STAGE="$1"} STUB_EXIT="$2" PROJECT_DIR="$PROJ" E2E_RUN_DIR="$RUN" \
    E2E_PRODUCT=clpr E2E_SCENARIOS="" GITHUB_OUTPUT="$WORK/gh-output" \
    bash "$REPO_ROOT/.github/scripts/run-setup.sh" >/dev/null 2>&1
}
run_field() { jq -sr ".[$1]$2" "$RUN/steps.jsonl"; }

echo "── run-setup.sh per-stage mode ──"
: > "$WORK/gh-output"
run_setup prereqs 0; assert_exit "prereqs step" $? 0
run_setup networks 0; assert_exit "networks step" $? 0
assert_eq "exit_code emitted per step" "$(cat "$WORK/gh-output")" "exit_code=0
exit_code=0"
assert_eq "stage args forwarded" "$(sed -n 5p "$RUN/setup.log")" \
  "args: --pipeline-start networks --start-at networks --stop-after networks --skip-preamble --no-run-tests"
assert_eq "steps accumulate across steps" "$(jq -s length "$RUN/steps.jsonl")" 2
assert_eq "second step's line_start points into setup.log" "$(run_field 1 .line_start)" 4
assert_eq "setup.log has the marker at that line" "$(sed -n 4p "$RUN/setup.log")" "=== Step: stub ==="
assert_eq "no per-stage status files" "$(find "$RUN" -name 'setup-*.status' | wc -l | tr -d ' ')" 0

run_setup components 3; assert_exit "failing step propagates its exit code" $? 3
assert_eq "failing step's exit_code emitted" "$(tail -n1 "$WORK/gh-output")" "exit_code=3"
assert_eq "setup.status holds the failure" "$(cat "$RUN/setup.status")" 3
assert_eq "failing step recorded as failed" "$(run_field 2 .status)" "failed"
assert_eq "failing step's line_start" "$(run_field 2 .line_start)" 7
assert_eq "setup.status pessimistic mid-run after a green step" \
  "$(sed -n 3p "$RUN/setup-components.log")" "status mid-run: 1"

echo "── run-setup.sh single-invocation mode ──"
run_setup "" 0; assert_exit "single invocation" $? 0
assert_eq "no stage args (empty STAGE_ARGS under set -u)" "$(sed -n 2p "$RUN/setup.log")" "args: --no-run-tests"
assert_eq "steps.jsonl truncated" "$(jq -s length "$RUN/steps.jsonl")" 1
assert_eq "setup.status reset to success" "$(cat "$RUN/setup.status")" 0

echo ""
echo "Passed: $PASS  Failed: $FAIL"
[ "$FAIL" -eq 0 ]
