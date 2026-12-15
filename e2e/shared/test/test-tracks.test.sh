#!/usr/bin/env bash
# Self-contained test suite for shared/scripts/lib/test-tracks.sh: how stage 6 runs a planner
# schedule (phases one after another, the tracks of a phase concurrently). `npx` is stubbed and the
# product runner is a fake script, so nothing touches a chain or the planner.
#
# Usage:
#   bash shared/test/test-tracks.test.sh
set -uo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
# shellcheck source=SCRIPTDIR/../scripts/lib/test-tracks.sh
source "$REPO_ROOT/shared/scripts/lib/test-tracks.sh"
set +e

PASS=0; FAIL=0
ok()   { echo "  ✅  $1"; PASS=$((PASS+1)); }
bad()  { echo "  ❌  $1"; shift; for l in "$@"; do echo "     $l"; done; FAIL=$((FAIL+1)); }
assert_eq()       { [ "$2" = "$3" ] && ok "$1" || bad "$1" "got:  $2" "want: $3"; }
assert_exit()     { [ "$2" = "$3" ] && ok "$1 (exit $2)" || bad "$1" "exit $2, wanted $3"; }
assert_contains() { echo "$2" | grep -qF -- "$3" && ok "$1" || bad "$1" "output lacked: $3"; }
assert_lacks()    { echo "$2" | grep -qF -- "$3" && bad "$1" "output had: $3" || ok "$1"; }

DIR="$(mktemp -d)"
trap 'rm -rf "$DIR"' EXIT
export RUN_LOGS_DIR="$DIR/logs" GITHUB_STEP_SUMMARY="$DIR/step-summary.md" E2E_TEST_POOL_SIZE=2

# The fake product runner: records how a track invoked it (start and end, around a short sleep, so
# the order file shows which tracks overlapped), and fails when a file named *fail* is in it.
RUNNER="$DIR/runner.sh"
cat > "$RUNNER" <<'EOF'
#!/usr/bin/env bash
echo "start sender=${E2E_TX_SENDER_ID:-unset} yahcli=${YAHCLI_LOG_DIR:-unset} args=$*" >> "$ORDER_FILE"
sleep 0.3
echo "end args=$*" >> "$ORDER_FILE"
[[ "$*" != *fail* ]]
EOF
export ORDER_FILE="$DIR/order"

# Stubbed npx: `schedule` prints $SCHEDULE (or fails when SCHEDULE_FAILS=1); funding is recorded.
npx() {
  case "$*" in
    "tsx plan.ts schedule"*) [ "${SCHEDULE_FAILS:-0}" = 1 ] && return 1; printf '%s' "$SCHEDULE" ;;
    *fund-tx-senders.ts*) echo "fund $*" >> "$DIR/funding" ;;
    *) echo "unexpected npx $*" >&2; return 1 ;;
  esac
}

reset_run() { rm -rf "$RUN_LOGS_DIR" "$ORDER_FILE" "$DIR/funding"; mkdir -p "$RUN_LOGS_DIR/tests"; }
# line_of <pattern>: the first line number of the order file matching <pattern>.
line_of() { grep -nF -- "$1" "$ORDER_FILE" | head -1 | cut -d: -f1; }

echo "── test_tracks_load ──"
test_tracks_load "phase unit
track unit none u.config.ts
phase main
track pair deployer x.test.ts y.test.ts
track solo own z.test.ts
"
assert_exit "accepts a schedule" $? 0
assert_eq "phases, in order" "${TEST_PHASE_IDS[*]}" "unit main"
assert_eq "track ids, in order" "${TEST_TRACK_IDS[*]}" "unit pair solo"
assert_eq "each track knows its phase" "${TEST_TRACK_PHASES[*]}" "0 1 1"
assert_eq "track senders" "${TEST_TRACK_SENDERS[*]}" "none deployer own"
assert_eq "a track keeps its files in order" "${TEST_TRACK_FILES[1]}" "x.test.ts y.test.ts"
assert_eq "the tracks of a phase" "$(test_tracks_of_phase 1)" "1 2"

test_tracks_load ""
assert_exit "accepts an empty schedule" $? 0
assert_eq "an empty schedule has no phases" "${#TEST_PHASE_IDS[@]}" 0

out="$(test_tracks_load "middle m.test.ts" 2>&1)"; rc=$?
assert_exit "rejects an unknown line" $rc 1
assert_contains "names the unknown line" "$out" "unknown schedule line: middle m.test.ts"
out="$(test_tracks_load "track l own x.test.ts" 2>&1)"; rc=$?
assert_exit "rejects a track before any phase" $rc 1
assert_contains "names the stray track" "$out" "track line before any phase: l own x.test.ts"
out="$(test_tracks_load "phase main
track l root x.test.ts" 2>&1)"; rc=$?
assert_exit "rejects an unknown sender" $rc 1
assert_contains "names the track and sender" "$out" "track 'l' has an unknown sender 'root'"
out="$(test_tracks_load "phase main
track l own" 2>&1)"; rc=$?
assert_exit "rejects a track without files" $rc 1
assert_contains "names the empty track" "$out" "track 'l' has no files"
out="$(test_tracks_load "phase empty
phase main
track l own x.test.ts" 2>&1)"; rc=$?
assert_exit "rejects a phase without tracks" $rc 1
assert_contains "names the empty phase" "$out" "phase 'empty' has no tracks"

echo "── test_tracks_fund_networks ──"
assert_eq "keeps every fundable network, in order" "$(test_tracks_fund_networks besu1 hiero1 besu2 besu3 eth1 besu4)" "besu1,hiero1,besu2,besu3,eth1,besu4"
assert_eq "drops the networks fund-tx-senders can't fund" "$(test_tracks_fund_networks ledgerx besu1 ledgery)" "besu1"
assert_eq "nothing to fund" "$(test_tracks_fund_networks hiero2)" ""

echo "── run_test_schedule ──"
reset_run
touch "$RUN_LOGS_DIR/tests/stale.lock"
SCHEDULE="phase unit
track checks none u.config.ts
phase main
track pair deployer x.test.ts y.test.ts
track solo own z.test.ts
phase late
track alone deployer a-fail.test.ts
track other own o.test.ts
"
out="$(run_test_schedule plan.ts "$RUNNER" besu1,hiero1 f1 f2 2>&1; echo "failed=${TEST_TRACKS_FAILED[*]}")"
assert_lacks "runs past failures" "$out" "Error:"
assert_eq "every track ran once" "$(grep -c '^start ' "$ORDER_FILE")" 5
assert_eq "the first phase runs first" "$(head -1 "$ORDER_FILE")" \
  "start sender=unset yahcli=$RUN_LOGS_DIR/tests/checks-yahcli args=--track-file u.config.ts"
end_unit="$(line_of "end args=--track-file u.config.ts")"
start_pair="$(line_of "start sender=unset yahcli=$RUN_LOGS_DIR/tests/pair-yahcli")"
start_solo="$(line_of "start sender=solo")"
end_pair="$(line_of "end args=--track-file x.test.ts")"
end_solo="$(line_of "end args=--track-file z.test.ts")"
start_alone="$(line_of "start sender=unset yahcli=$RUN_LOGS_DIR/tests/alone-yahcli")"
start_other="$(line_of "start sender=other")"
[ "$end_unit" -lt "$start_pair" ] && [ "$end_unit" -lt "$start_solo" ] \
  && ok "a phase starts only after the previous one has finished" || bad "a phase starts only after the previous one has finished" "$(cat "$ORDER_FILE")"
[ "$start_solo" -lt "$end_pair" ] && [ "$start_pair" -lt "$end_solo" ] \
  && ok "the tracks of a phase overlap" || bad "the tracks of a phase overlap" "$(cat "$ORDER_FILE")"
[ "$end_pair" -lt "$start_alone" ] && [ "$end_solo" -lt "$start_other" ] \
  && ok "the last phase waits for the middle one" || bad "the last phase waits for the middle one" "$(cat "$ORDER_FILE")"
assert_contains "a track gets its files in order" "$(cat "$ORDER_FILE")" "args=--track-file x.test.ts --track-file y.test.ts"
assert_contains "an own-sender track sends from its own key, with its own yahcli logs" "$(cat "$ORDER_FILE")" \
  "start sender=solo yahcli=$RUN_LOGS_DIR/tests/solo-yahcli args=--track-file z.test.ts"
assert_contains "a deployer track gets no sender key, but its own yahcli logs" "$(cat "$ORDER_FILE")" \
  "start sender=unset yahcli=$RUN_LOGS_DIR/tests/pair-yahcli args=--track-file x.test.ts"
assert_eq "funds every own-sender track once, across phases" "$(cat "$DIR/funding")" \
  "fund tsx shared/scripts/tests/fund-tx-senders.ts --networks besu1,hiero1 solo other"
assert_contains "reports the failed track with its files" "$out" "failed=track alone (a-fail.test.ts)"
assert_contains "prints each phase's wall time" "$out" "[tests/main] phase wall time:"
[ -e "$RUN_LOGS_DIR/tests/stale.lock" ] && bad "clears a lock left by a killed run" || ok "clears a lock left by a killed run"

reset_run
SCHEDULE="phase first
track broken own fail.test.ts
phase second
track fine deployer ok.test.ts
"
out="$(run_test_schedule plan.ts "$RUNNER" besu1 f 2>&1; echo "failed=${TEST_TRACKS_FAILED[*]}")"
assert_contains "a failed track doesn't stop the next phase" "$(cat "$ORDER_FILE")" "start sender=unset yahcli=$RUN_LOGS_DIR/tests/fine-yahcli args=--track-file ok.test.ts"
assert_contains "reports only the failed track" "$out" "failed=track broken (fail.test.ts)"
assert_lacks "a passing track is not reported" "$out" "track fine ("

reset_run
SCHEDULE="phase only
track shared deployer x.test.ts
"
run_test_schedule plan.ts "$RUNNER" besu1 f >/dev/null 2>&1
[ -e "$DIR/funding" ] && bad "funds nothing without an own-sender track" || ok "funds nothing without an own-sender track"

reset_run
SCHEDULE="phase only
track solo own x.test.ts
"
run_test_schedule plan.ts "$RUNNER" "" f >/dev/null 2>&1
[ -e "$DIR/funding" ] && bad "funds nothing without a fundable network" || ok "funds nothing without a fundable network"

reset_run
SCHEDULE_FAILS=1
out="$(run_test_schedule plan.ts "$RUNNER" besu1 f 2>&1)"; rc=$?
SCHEDULE_FAILS=0
assert_exit "fails when the planner can't schedule" $rc 1
assert_contains "says so" "$out" "failed to schedule the test suites"
[ -e "$ORDER_FILE" ] && bad "runs nothing after a planner failure" || ok "runs nothing after a planner failure"

echo ""
echo "Passed: $PASS  Failed: $FAIL"
[ "$FAIL" -eq 0 ]
