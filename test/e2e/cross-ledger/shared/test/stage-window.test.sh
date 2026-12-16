#!/usr/bin/env bash
# Self-contained test suite for shared/scripts/lib/stage-window.sh — the stage
# window setup-scenarios.sh derives from --pipeline-start / --start-at /
# --stop-after. No cluster needed.
#
# Usage:
#   bash shared/test/stage-window.test.sh
set -uo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
# shellcheck source=SCRIPTDIR/../scripts/lib/stage-window.sh
source "$REPO_ROOT/shared/scripts/lib/stage-window.sh"

PASS=0; FAIL=0
ok()   { echo "  ✅  $1"; PASS=$((PASS+1)); }
bad()  { echo "  ❌  $1"; shift; for l in "$@"; do echo "     $l"; done; FAIL=$((FAIL+1)); }
assert_eq()       { [ "$2" = "$3" ] && ok "$1" || bad "$1" "got:  $2" "want: $3"; }
assert_exit()     { [ "$2" = "$3" ] && ok "$1 (exit $2)" || bad "$1" "exit $2, wanted $3"; }
assert_contains() { echo "$2" | grep -qF -- "$3" && ok "$1" || bad "$1" "output lacked: $3"; }

echo "── require_valid_stage ──"
for stage in networks components deploy init connections tests; do
  require_valid_stage "$stage"; assert_exit "accepts $stage" $? 0
done
out="$(require_valid_stage bogus 2>&1)"; rc=$?
assert_exit "rejects an unknown stage" $rc 1
assert_contains "names the bad stage" "$out" '"bogus" is not a valid stage'
assert_contains "lists the valid stages" "$out" "networks components deploy init connections tests"
require_valid_stage "" 2>/dev/null; assert_exit "rejects an empty stage" $? 1

echo "── stage_index ──"
assert_eq "first stage is 0" "$(stage_index networks)" 0
assert_eq "last stage is 5"  "$(stage_index tests)" 5

echo "── validate_stage_window ──"
validate_stage_window networks networks ""; assert_exit "default window" $? 0
validate_stage_window networks deploy deploy; assert_exit "single-stage window" $? 0
validate_stage_window networks networks tests; assert_exit "full window, explicit stop" $? 0
validate_stage_window deploy deploy ""; assert_exit "resume window" $? 0

out="$(validate_stage_window networks deploy networks 2>&1)"; rc=$?
assert_exit "rejects --stop-after before --start-at" $rc 1
assert_contains "explains the stop/start order" "$out" "--stop-after (networks) must not come before --start-at (deploy)"

out="$(validate_stage_window init deploy "" 2>&1)"; rc=$?
assert_exit "rejects --pipeline-start after --start-at" $rc 1
assert_contains "explains the pipeline/start order" "$out" "--pipeline-start (init) must not come after --start-at (deploy)"

out="$(validate_stage_window networks nope "" 2>&1)"; rc=$?
assert_exit "rejects an invalid --start-at" $rc 1
assert_contains "names the invalid --start-at" "$out" '"nope" is not a valid stage'
validate_stage_window networks deploy nope 2>/dev/null; assert_exit "rejects an invalid --stop-after" $? 1
validate_stage_window nope deploy "" 2>/dev/null; assert_exit "rejects an invalid --pipeline-start" $? 1

echo "── stage_in_range ──"
stage_in_range deploy components init; assert_exit "inside the window" $? 0
stage_in_range components components init; assert_exit "at the lower edge" $? 0
stage_in_range init components init; assert_exit "at the upper edge" $? 0
stage_in_range networks components init; assert_exit "just below the window" $? 1
stage_in_range connections components init; assert_exit "just above the window" $? 1
stage_in_range tests deploy ""; assert_exit "empty upper bound runs to the end" $? 0
stage_in_range tests deploy; assert_exit "omitted upper bound runs to the end" $? 0
stage_in_range components deploy; assert_exit "omitted upper bound keeps the lower edge" $? 1

echo ""
echo "Passed: $PASS  Failed: $FAIL"
[ "$FAIL" -eq 0 ]
