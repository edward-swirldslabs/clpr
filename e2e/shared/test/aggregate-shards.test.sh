#!/usr/bin/env bash
# Self-contained test suite for .github/scripts/aggregate-shards.sh — the e2e workflow's aggregate job:
# the one result per product it makes from the plan job's and the shard jobs' results, the commit-status
# description, and the summary. No network, no cluster.
#
# Usage:
#   bash shared/test/aggregate-shards.test.sh
set -uo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
SCRIPT="$REPO_ROOT/.github/scripts/aggregate-shards.sh"

PASS=0; FAIL=0
ok()   { echo "  ✅  $1"; PASS=$((PASS+1)); }
bad()  { echo "  ❌  $1"; shift; for l in "$@"; do echo "     $l"; done; FAIL=$((FAIL+1)); }
assert_eq()       { [ "$2" = "$3" ] && ok "$1" || bad "$1" "got:  $2" "want: $3"; }
assert_exit()     { [ "$2" = "$3" ] && ok "$1 (exit $2)" || bad "$1" "exit $2, wanted $3"; }
assert_contains() { echo "$2" | grep -qF -- "$3" && ok "$1" || bad "$1" "output lacked: $3"; }
assert_lacks()    { echo "$2" | grep -qF -- "$3" && bad "$1" "output had: $3" || ok "$1"; }

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

# A run's jobs as the Actions API lists them: the plan job, the shard jobs, and this job.
job() { jq -nc --arg name "$1" --arg c "$2" --arg s "$3" --arg e "$4" --arg url "$5" \
  '{name: $name, conclusion: (if $c == "" then null else $c end), status: "completed", started_at: $s, completed_at: $e, html_url: $url}'; }
JOBS_PASS="$TMP/jobs-pass.json"
jq -s . <(job "e2e-clpr / plan" success 2026-11-03T06:00:00Z 2026-11-03T06:02:00Z https://x/plan) \
  <(job "e2e-clpr / e2e (primary)" success 2026-11-03T06:02:00Z 2026-11-03T06:17:00Z https://x/primary) \
  <(job "e2e-clpr / e2e (full)" success 2026-11-03T06:02:00Z 2026-11-03T06:26:30Z https://x/full) \
  <(job "e2e-clpr / e2e" "" 2026-11-03T06:27:00Z "" https://x/e2e) > "$JOBS_PASS"
JOBS_FULL_FAILED="$TMP/jobs-full-failed.json"
jq '(.[] | select(.name == "e2e-clpr / e2e (full)") | .conclusion) = "failure"' "$JOBS_PASS" > "$JOBS_FULL_FAILED"
echo "not json" > "$TMP/jobs-broken.json"

# Plan files: one with values no shard provides (the planner's `unsatisfiable`, shared/lib/catalog/planner.ts),
# one whose focus found every value, and one from a run with no focus, which has no such field.
PLAN_UNSAT="$TMP/plan-unsat.json"
jq -n '{version: 1, profile: "cross-repo", product: "clpr", shards: [], unsatisfiable: [
  {value: "verifier:qbft@ledgerx", from: ["src/verifiers/x/XVerifier.sol", "src/verifiers/x/Proof.sol"], reason: "no network of clpr provides it"},
  {value: "prover:ledgerx", from: ["--focus"], reason: "only ledgerx1, ledgerx2 provide it, at stage off"}]}' > "$PLAN_UNSAT"
PLAN_REACHED="$TMP/plan-reached.json"
jq '.unsatisfiable = []' "$PLAN_UNSAT" > "$PLAN_REACHED"
PLAN_NO_FOCUS="$TMP/plan-no-focus.json"
jq 'del(.unsatisfiable)' "$PLAN_UNSAT" > "$PLAN_NO_FOCUS"

# run_aggregate <VAR=value>...: the script with the defaults of a green two-shard run, its output in $OUT,
# its exit code in $RC, its outputs in $OUTPUTS and its summary in $SUMMARY.
run_aggregate() {
  local work="$TMP/work-$RANDOM"
  mkdir -p "$work"
  : > "$work/output"; : > "$work/summary"
  OUT="$(env -i PATH="$PATH" HOME="$HOME" \
    PRODUCT_LABEL=CLPR PLAN_RESULT=success SHARDS_RESULT=success RUN=true SHARDS='["primary","full"]' PROFILE=nightly \
    GITHUB_OUTPUT="$work/output" GITHUB_STEP_SUMMARY="$work/summary" "$@" \
    bash "$SCRIPT" 2>&1)"
  RC=$?
  OUTPUTS="$(cat "$work/output")"
  SUMMARY="$(cat "$work/summary")"
}
output_of() { sed -n "s/^$1=//p" <<< "$OUTPUTS"; }

echo "── every shard passed ──"
run_aggregate JOBS_FILE="$JOBS_PASS"
assert_exit "passes" "$RC" 0
assert_eq "success" "$(output_of state)" success
assert_eq "names the shards" "$(output_of description)" "CLPR E2E passed in shards primary, full"
assert_contains "heads the summary" "$SUMMARY" "### CLPR E2E: ✅ passed"
assert_contains "with the profile" "$SUMMARY" "CLPR E2E passed in shards primary, full (profile \`nightly\`)."
assert_contains "a row per shard, linked, with its minutes" "$SUMMARY" "| [\`primary\`](https://x/primary) | success | 15 |"
assert_contains "rounded" "$SUMMARY" "| [\`full\`](https://x/full) | success | 25 |"
assert_lacks "and not the other jobs" "$SUMMARY" "https://x/plan"

run_aggregate SHARDS='["primary"]'
assert_eq "one shard reads singular" "$(output_of description)" "CLPR E2E passed in shard primary"
assert_contains "without the jobs, it lists the shards" "$SUMMARY" "Shards: primary. Their jobs couldn't be read"

run_aggregate JOBS_FILE="$TMP/jobs-broken.json"
assert_eq "unreadable jobs change nothing in the result" "$(output_of state)" success
assert_contains "and the summary says so" "$SUMMARY" "Their jobs couldn't be read"

run_aggregate JOBS_FILE="$JOBS_FULL_FAILED"
assert_eq "the jobs' conclusions never decide: the shard jobs' result does" "$(output_of state)" success

echo "── a shard failed ──"
run_aggregate SHARDS_RESULT=failure JOBS_FILE="$JOBS_FULL_FAILED"
assert_exit "fails" "$RC" 1
assert_eq "failure" "$(output_of state)" failure
assert_eq "names the failed shard" "$(output_of description)" "CLPR E2E failed in shard full"
assert_contains "heads the summary" "$SUMMARY" "### CLPR E2E: ❌ failed"
assert_contains "and its row" "$SUMMARY" "| [\`full\`](https://x/full) | failure | 25 |"

run_aggregate SHARDS_RESULT=failure
assert_eq "without the jobs, names every shard" "$(output_of description)" "CLPR E2E failed in shards primary, full"

run_aggregate SHARDS_RESULT=failure JOBS_FILE="$JOBS_PASS"
assert_eq "and when the jobs disagree, too" "$(output_of description)" "CLPR E2E failed in shards primary, full"

run_aggregate SHARDS_RESULT=failure SHARDS='["primary","full","eth"]' JOBS_FILE="$JOBS_PASS"
assert_eq "a shard with no job failed" "$(output_of description)" "CLPR E2E failed in shard eth"
assert_contains "and reads so" "$SUMMARY" "| \`eth\` | no job | — |"

echo "── the plan ──"
run_aggregate RUN=false SHARDS='[]' SHARDS_RESULT=skipped SKIPPED="the diff doesn't affect clpr" PROFILE=pr
assert_exit "a plan with no shard passes" "$RC" 0
assert_eq "success" "$(output_of state)" success
assert_eq "and says why" "$(output_of description)" "no executions planned: the diff doesn't affect clpr"
assert_lacks "with no shard list" "$SUMMARY" "Shards:"

run_aggregate PLAN_RESULT=failure SHARDS_RESULT=skipped RUN= SHARDS=
assert_exit "a failed plan fails" "$RC" 1
assert_eq "failure" "$(output_of state)" failure
assert_eq "before any cluster" "$(output_of description)" "CLPR E2E plan failed before any cluster started"

run_aggregate PLAN_RESULT=skipped SHARDS_RESULT=skipped RUN= SHARDS=
assert_eq "a plan that didn't run fails" "$(output_of state)" failure

echo "── cancelled ──"
run_aggregate SHARDS_RESULT=cancelled
assert_exit "a cancelled shard" "$RC" 1
assert_eq "is an error, as a commit status reads it" "$(output_of state)" error
assert_eq "cancelled" "$(output_of description)" "CLPR E2E cancelled"
assert_contains "heads the summary" "$SUMMARY" "### CLPR E2E: ⚪ cancelled"

run_aggregate PLAN_RESULT=cancelled SHARDS_RESULT=skipped RUN= SHARDS=
assert_eq "a cancelled plan is an error too" "$(output_of state)" error

echo "── no e2e path ──"
run_aggregate PLAN_FILE="$PLAN_UNSAT" JOBS_FILE="$JOBS_PASS"
assert_exit "a value no shard provides never fails the run" "$RC" 0
assert_eq "success" "$(output_of state)" success
assert_eq "the warning leads the description" "$(output_of description)" \
  "⚠ no e2e path exercises verifier:qbft@ledgerx, prover:ledgerx; CLPR E2E passed in shards primary, full"
assert_contains "the summary has its section" "$SUMMARY" "#### ⚠ No e2e path"
assert_contains "a row per value, with the paths that named it" "$SUMMARY" \
  "| \`verifier:qbft@ledgerx\` | \`src/verifiers/x/XVerifier.sol\`, \`src/verifiers/x/Proof.sol\` | no network of clpr provides it |"
assert_contains "or the focus" "$SUMMARY" "| \`prover:ledgerx\` | \`--focus\` | only ledgerx1, ledgerx2 provide it, at stage off |"
assert_contains "beside the shards' table" "$SUMMARY" "| [\`primary\`](https://x/primary) | success | 15 |"

run_aggregate PLAN_FILE="$PLAN_UNSAT" RUN=false SHARDS='[]' SHARDS_RESULT=skipped SKIPPED="nothing to run"
assert_eq "a plan with no shard warns too" "$(output_of description)" \
  "⚠ no e2e path exercises verifier:qbft@ledgerx, prover:ledgerx; no executions planned: nothing to run"

run_aggregate PLAN_FILE="$PLAN_UNSAT" SHARDS_RESULT=failure JOBS_FILE="$JOBS_FULL_FAILED"
assert_eq "a failure still fails" "$(output_of state)" failure
assert_eq "and its description names the failed shard alone" "$(output_of description)" "CLPR E2E failed in shard full"
assert_contains "while the summary still lists the values" "$SUMMARY" "| \`prover:ledgerx\` | \`--focus\` |"

for plan in "$PLAN_REACHED" "$PLAN_NO_FOCUS" "$TMP/jobs-broken.json" "$TMP/no-such-plan.json"; do
  run_aggregate PLAN_FILE="$plan"
  assert_eq "$(basename "$plan"): no warning" "$(output_of description)" "CLPR E2E passed in shards primary, full"
  assert_lacks "$(basename "$plan"): no section" "$SUMMARY" "No e2e path"
done

echo "── the description ──"
long="$(printf 'shard-%s,' $(seq 1 40) | sed 's/,$//')"
run_aggregate SHARDS="$(jq -c 'split(",")' <<< "\"$long\"")" PRODUCT_LABEL=Product
assert_eq "at most 140 characters" "$(( $(output_of description | wc -c) - 1 <= 140 ))" 1
assert_contains "names the product" "$(output_of description)" "Product E2E passed in shards shard-1, shard-2"

run_aggregate SHARDS="$(jq -c 'split(",")' <<< "\"$long\"")" PLAN_FILE="$PLAN_UNSAT"
assert_eq "with the warning, too" "$(( $(output_of description | wc -c) - 1 <= 140 ))" 1
assert_contains "which survives the cut" "$(output_of description)" "⚠ no e2e path exercises verifier:qbft@ledgerx, prover:ledgerx; "

echo ""
echo "Passed: $PASS  Failed: $FAIL"
[ "$FAIL" -eq 0 ]
