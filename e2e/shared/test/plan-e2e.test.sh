#!/usr/bin/env bash
# Self-contained test suite for .github/scripts/plan-e2e.sh — the e2e workflow's plan step: the
# profile it picks per event, the changed paths it hands the planner, its fallbacks, and its outputs.
# gh, git and npx are stubs on PATH: gh answers each call with a fixture through the call's own --jq
# filter, git logs what it is asked to fetch, and npx stands in for the planner. No network, no cluster.
#
# Usage:
#   bash shared/test/plan-e2e.test.sh
set -uo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
SCRIPT="$REPO_ROOT/.github/scripts/plan-e2e.sh"

PASS=0; FAIL=0
ok()   { echo "  ✅  $1"; PASS=$((PASS+1)); }
bad()  { echo "  ❌  $1"; shift; for l in "$@"; do echo "     $l"; done; FAIL=$((FAIL+1)); }
assert_eq()       { [ "$2" = "$3" ] && ok "$1" || bad "$1" "got:  $2" "want: $3"; }
assert_exit()     { [ "$2" = "$3" ] && ok "$1 (exit $2)" || bad "$1" "exit $2, wanted $3"; }
assert_contains() { echo "$2" | grep -qF -- "$3" && ok "$1" || bad "$1" "output lacked: $3"; }
assert_lacks()    { echo "$2" | grep -qF -- "$3" && bad "$1" "output had: $3" || ok "$1"; }

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
BIN="$TMP/bin"
mkdir -p "$BIN"

# gh api [--paginate] <endpoint> --jq <filter>: the fixture for the endpoint, through the filter.
# A fixture of FAIL fails the call the way gh does, with the error body on stdout.
cat > "$BIN/gh" <<'EOF'
#!/usr/bin/env bash
endpoint="" filter="."
while [ $# -gt 0 ]; do
  case "$1" in
    api|--paginate) shift ;;
    --jq) filter="$2"; shift 2 ;;
    *) endpoint="$1"; shift ;;
  esac
done
echo "$endpoint" >> "$GH_LOG"
case "$endpoint" in
  */pulls/*/files*) fixture="${GH_PULL_FILES:-[]}" ;;
  */actions/workflows/*/runs*) fixture="${GH_RUNS:-{\"workflow_runs\":[]\}}" ;;
  */compare/*) fixture="${GH_COMPARE:-{\"files\":[]\}}" ;;
  *) fixture=FAIL ;;
esac
if [ "$fixture" = FAIL ]; then echo '{"message":"Not Found"}'; exit 1; fi
jq -r "$filter" <<< "$fixture"
EOF

# npx tsx <product>/scripts/plan.ts <args>: logs the args, and writes $NPX_PLAN to --out and a
# summary to --summary.
cat > "$BIN/npx" <<'EOF'
#!/usr/bin/env bash
echo "$*" >> "$NPX_LOG"
out="" summary=""
while [ $# -gt 0 ]; do
  case "$1" in
    --out) out="$2"; shift 2 ;;
    --summary) summary="$2"; shift 2 ;;
    *) shift ;;
  esac
done
[ "${NPX_EXIT:-0}" = 0 ] || exit "$NPX_EXIT"
echo "$NPX_PLAN" > "$out"
echo "### Plan: stub" > "$summary"
EOF
# git <args>: logs them, and fails when GIT_EXIT says so.
cat > "$BIN/git" <<'EOF'
#!/usr/bin/env bash
echo "$*" >> "$GIT_LOG"
exit "${GIT_EXIT:-0}"
EOF
chmod +x "$BIN/gh" "$BIN/npx" "$BIN/git"

ONE_SHARD='{"version":1,"profile":"pr","product":"clpr","shards":[{"id":"primary","networks":[],"executions":[]}]}'
SKIPPED='{"version":1,"profile":"pr","product":"clpr","skipped":"the diff doesn'"'"'t affect clpr","shards":[]}'

# run_plan <VAR=value>...: the script in a fresh checkout (with catalog/impact.ts unless
# NO_IMPACT=1), its output in $OUT, its exit code in $RC, what it wrote in $OUTPUTS, $SUMMARY,
# $NPX_ARGS, $GH_CALLS, $GIT_CALLS and $CHANGED.
run_plan() {
  local work="$TMP/work-$RANDOM"
  mkdir -p "$work/catalog" "$work/plan"
  local no_impact=0 arg
  for arg in "$@"; do [ "$arg" = NO_IMPACT=1 ] && no_impact=1; done
  [ "$no_impact" = 1 ] || touch "$work/catalog/impact.ts"
  : > "$work/output"; : > "$work/summary"; : > "$work/npx.log"; : > "$work/gh.log"; : > "$work/git.log"
  OUT="$(cd "$work" && env -i PATH="$BIN:$PATH" HOME="$HOME" \
    E2E_PRODUCT=clpr REPOSITORY=my-org/clpr BRANCH=main HEAD_SHA=headsha PR_NUMBER=7 \
    OUT_DIR="$work/plan" PLAN_ARTIFACT=e2e-plan-123 GITHUB_OUTPUT="$work/output" GITHUB_STEP_SUMMARY="$work/summary" \
    NPX_LOG="$work/npx.log" GH_LOG="$work/gh.log" GIT_LOG="$work/git.log" NPX_PLAN="$ONE_SHARD" "$@" \
    bash "$SCRIPT" 2>&1)"
  RC=$?
  OUTPUTS="$(cat "$work/output")"
  SUMMARY="$(cat "$work/summary")"
  NPX_ARGS="$(cat "$work/npx.log")"
  GH_CALLS="$(cat "$work/gh.log")"
  GIT_CALLS="$(cat "$work/git.log")"
  CHANGED="$(cat "$work/plan/changed.txt" 2>/dev/null || true)"
}
output_of() { sed -n "s/^$1=//p" <<< "$OUTPUTS"; }

echo "── the profile, per event ──"
for row in "pull_request:pr" "push:push" "schedule:nightly" "workflow_dispatch:manual"; do
  run_plan EVENT_NAME="${row%%:*}" GH_RUNS='{"workflow_runs":[{"conclusion":"success","head_sha":"base"}]}'
  assert_eq "${row%%:*} plans ${row##*:}" "$(output_of profile)" "${row##*:}"
  assert_contains "${row%%:*} hands the planner the profile" "$NPX_ARGS" "tsx clpr/scripts/plan.ts --profile ${row##*:} "
done
run_plan EVENT_NAME=workflow_dispatch
assert_eq "a dispatch reads no change" "$GH_CALLS" ""
assert_lacks "a dispatch plans without --changed" "$NPX_ARGS" "--changed"
run_plan EVENT_NAME=workflow_dispatch PROFILE=nightly
assert_eq "a dispatch's profile input names the profile" "$(output_of profile)" nightly
assert_contains "and the planner plans it" "$NPX_ARGS" "--profile nightly "

run_plan EVENT_NAME=workflow_dispatch TEST_SUITES=clpr-happy-besu-hiero E2E_CASES=area:clpr/pingpong,area:clpr/hiero-compact-proof
assert_contains "a focused live run selects its provisioning preset" "$NPX_ARGS" "--scenarios clpr-happy-besu-hiero"
assert_contains "and keeps both case selectors in the --cases argument" "$NPX_ARGS" "--cases area:clpr/pingpong,area:clpr/hiero-compact-proof"

echo "── a pull request's change ──"
run_plan EVENT_NAME=pull_request GH_PULL_FILES='[{"filename":"clpr/test/a.test.ts"},{"filename":"shared/lib/new.ts","previous_filename":"clpr/lib/old.ts"},{"filename":"clpr/test/a.test.ts"}]'
assert_exit "plans" "$RC" 0
assert_eq "asks for the pull request's files" "$GH_CALLS" "repos/my-org/clpr/pulls/7/files?per_page=100"
assert_eq "each path once, a rename's old and new" "$CHANGED" "$(printf 'clpr/lib/old.ts\nclpr/test/a.test.ts\nshared/lib/new.ts')"
assert_contains "hands the planner the change" "$NPX_ARGS" "--changed "
assert_contains "warns on a plan-time check gap, not fails" "$NPX_ARGS" "--check warn"
assert_eq "outputs the shards" "$(output_of shards)" '["primary"]'
assert_eq "runs" "$(output_of run)" true
assert_eq "names the artifact" "$(output_of plan_artifact)" e2e-plan-123
assert_contains "summarizes the plan" "$SUMMARY" "### Plan: stub"

run_plan EVENT_NAME=pull_request GH_PULL_FILES="$(jq -nc '[range(3000) | {filename: "f\(.)"}]')"
assert_lacks "at the API's cap, plans without the change" "$NPX_ARGS" "--changed"
assert_contains "and says why" "$OUT" "::notice title=plan::Planned without product scoping: the pull request lists 3000 files, the API's cap"
assert_contains "in the summary too" "$SUMMARY" "Planned without product scoping"

run_plan EVENT_NAME=pull_request GH_PULL_FILES=FAIL
assert_lacks "an API error plans without the change" "$NPX_ARGS" "--changed"
assert_contains "and says why" "$OUT" "the pull request's files couldn't be read"

run_plan EVENT_NAME=pull_request GH_PULL_FILES='[]'
assert_contains "an empty change is a change: the planner scopes it" "$NPX_ARGS" "--changed "
assert_eq "with no path" "$CHANGED" ""

echo "── a push's change ──"
RUNS='{"workflow_runs":[{"conclusion":null,"head_sha":"headsha"},{"conclusion":"cancelled","head_sha":"cancelledsha"},{"conclusion":"failure","head_sha":"basesha"},{"conclusion":"success","head_sha":"oldsha"}]}'
run_plan EVENT_NAME=push GH_RUNS="$RUNS" GH_COMPARE='{"files":[{"filename":"clpr/x.ts"}]}'
assert_eq "diffs from the last push run that wasn't cancelled" "$(tail -1 <<< "$GH_CALLS")" "repos/my-org/clpr/compare/basesha...headsha"
assert_contains "of this workflow, on the branch" "$GH_CALLS" "repos/my-org/clpr/actions/workflows/e2e-report-clpr.yml/runs?branch=main&event=push&status=completed"
assert_eq "hands over its paths" "$CHANGED" "clpr/x.ts"

run_plan EVENT_NAME=push GH_RUNS='{"workflow_runs":[{"conclusion":"cancelled","head_sha":"x"}]}'
assert_lacks "with no earlier run, plans without the change" "$NPX_ARGS" "--changed"
assert_contains "and says why" "$OUT" "no earlier push run of this workflow on main completed"

run_plan EVENT_NAME=push GH_RUNS="$RUNS" GH_COMPARE="$(jq -nc '{files: [range(300) | {filename: "f\(.)"}]}')"
assert_lacks "at compare's cap, plans without the change" "$NPX_ARGS" "--changed"

run_plan EVENT_NAME=push GH_RUNS=FAIL
assert_lacks "when the runs can't be read, plans without the change" "$NPX_ARGS" "--changed"

echo "── a change to the network catalog ──"
NETWORKS_PR='[{"filename":"catalog/networks.ts"},{"filename":"docs/x.md"}]'
run_plan EVENT_NAME=pull_request BASE_SHA=prbase GH_PULL_FILES="$NETWORKS_PR"
assert_eq "fetches the pull request's base" "$GIT_CALLS" "fetch --no-tags --quiet --depth=1 origin prbase"
assert_contains "and hands it to the planner, for the probe slices" "$NPX_ARGS" "--base prbase"

run_plan EVENT_NAME=pull_request BASE_SHA=prbase GH_PULL_FILES='[{"filename":"catalog/profiles.ts"}]'
assert_eq "a change that leaves it alone fetches nothing" "$GIT_CALLS" ""
assert_lacks "and names no base" "$NPX_ARGS" "--base"

run_plan EVENT_NAME=push GH_RUNS="$RUNS" GH_COMPARE='{"files":[{"filename":"catalog/networks.ts"}]}'
assert_eq "a push compares with its diff's base" "$GIT_CALLS" "fetch --no-tags --quiet --depth=1 origin basesha"
assert_contains "and hands it over" "$NPX_ARGS" "--base basesha"

run_plan EVENT_NAME=pull_request BASE_SHA=prbase GIT_EXIT=1 GH_PULL_FILES="$NETWORKS_PR"
assert_exit "a base it can't fetch still plans" "$RC" 0
assert_lacks "without probe slices" "$NPX_ARGS" "--base"
assert_contains "and says why" "$OUT" "::notice title=plan::Planned without probe slices: the base prbase couldn't be fetched."
assert_contains "in the summary too" "$SUMMARY" "Planned without probe slices"

run_plan EVENT_NAME=pull_request GH_PULL_FILES="$NETWORKS_PR"
assert_lacks "an event with no base plans without probe slices" "$NPX_ARGS" "--base"
assert_contains "and says why" "$OUT" "the event names no base"

run_plan EVENT_NAME=pull_request BASE_SHA=prbase GH_PULL_FILES=FAIL
assert_eq "with the change unknown, nothing is fetched" "$GIT_CALLS" ""

echo "── the plan ──"
run_plan EVENT_NAME=pull_request NPX_PLAN="$SKIPPED"
assert_eq "an empty plan has no shard" "$(output_of shards)" "[]"
assert_eq "and doesn't run" "$(output_of run)" false
assert_eq "and says why" "$(output_of skipped)" "the diff doesn't affect clpr"

TWO_SHARDS='{"version":1,"profile":"nightly","product":"clpr","shards":[{"id":"primary","networks":[],"executions":[]},{"id":"full","networks":[],"executions":[]}]}'
run_plan EVENT_NAME=schedule NPX_PLAN="$TWO_SHARDS"
assert_eq "outputs every shard, one job each" "$(output_of shards)" '["primary","full"]'

for id in Eth "eth_1" "-eth" "eth-" "eth--1"; do
  run_plan EVENT_NAME=schedule NPX_PLAN="$(jq -c --arg id "$id" '.shards[1].id = $id' <<< "$TWO_SHARDS")"
  assert_exit "refuses the shard id '$id', which can't name a job's artifacts" "$RC" 1
  assert_contains "and names it" "$OUT" "::error::shard ids must be lowercase letters and digits, with dashes only between them: $id"
done
run_plan EVENT_NAME=schedule NPX_PLAN="$(jq -c '.shards[1].id = "eth-2"' <<< "$TWO_SHARDS")"
assert_exit "takes a dashed shard id" "$RC" 0

run_plan EVENT_NAME=workflow_dispatch TEST_SUITES="clpr-a,clpr-b"
assert_contains "hands the planner the run's presets" "$NPX_ARGS" "--scenarios clpr-a,clpr-b"

run_plan EVENT_NAME=pull_request NPX_EXIT=1
assert_exit "fails when the planner does" "$RC" 1

run_plan EVENT_NAME=pull_request NO_IMPACT=1 PROFILE=nightly
assert_exit "a harness without impact rules" "$RC" 0
assert_eq "runs its presets as one shard" "$(output_of shards)" '["primary"]'
assert_eq "runs" "$(output_of run)" true
assert_eq "with no plan to upload" "$(output_of plan_artifact)" ""
assert_eq "without planning" "$NPX_ARGS" ""
assert_contains "and says so" "$SUMMARY" "predates the plan step"

echo ""
echo "Passed: $PASS  Failed: $FAIL"
[ "$FAIL" -eq 0 ]
