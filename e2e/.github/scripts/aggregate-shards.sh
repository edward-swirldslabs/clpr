#!/usr/bin/env bash
# The e2e workflow's aggregate job (e2e-report-reusable.yml, job `e2e`): one result per product from the
# plan job and the shard jobs, for the run's one stable check and the commit status a triggering sibling
# sees. Every shard gates.
#
# The result, from the jobs' results alone:
#   - the plan failed (or didn't run)          -> failure
#   - the plan or a shard job was cancelled    -> error
#   - the plan holds no shard                  -> success, "no executions planned: <why>"
#   - a shard job didn't succeed               -> failure
#   - otherwise                                -> success
# The shard jobs' own conclusions, durations and links (JOBS_FILE, the run's jobs as the Actions API
# lists them) only add detail: which shards failed, and the summary's table. Without them the result
# is the same.
#
# A run with a focus (a sibling's change, or --focus) can name capability values no shard provides:
# the plan file's `unsatisfiable` records (shared/lib/catalog/planner.ts). Then a success description
# starts "⚠ no e2e path exercises <values>; " and the summary lists each value, the paths that named
# it and why, whatever the state. The run never fails for such a gap in this harness, and a plan file
# that is missing, unreadable or has no such field adds nothing.
#
# Inputs (environment): PRODUCT_LABEL (CLPR), PLAN_RESULT and SHARDS_RESULT (the `needs`
# results of the plan job and the shard jobs), RUN (the plan's `run` output), SHARDS (its shard ids, a
# JSON array), SKIPPED (why it holds no shard), PROFILE, JOBS_FILE (optional: a JSON array of
# {name, conclusion, started_at, completed_at, html_url}), PLAN_FILE (optional: the plan's plan.json),
# GITHUB_OUTPUT and GITHUB_STEP_SUMMARY.
#
# Outputs: state (success, failure or error, as a commit status takes it) and description (at most 140
# characters). Exits 1 unless the state is success.
set -euo pipefail

: "${PRODUCT_LABEL:?}" "${PLAN_RESULT:?}" "${GITHUB_OUTPUT:?}"
GITHUB_STEP_SUMMARY="${GITHUB_STEP_SUMMARY:-/dev/null}"
SHARDS="${SHARDS:-[]}"
[ -n "$SHARDS" ] || SHARDS='[]'

# Each shard's job, from the run's jobs: a shard job is named "e2e (<shard>)", after the caller's
# "<caller job> / " in the API. One TSV row per shard: id, result, minutes, link.
rows=""
if [ -n "${JOBS_FILE:-}" ] && jq -e 'type == "array"' "$JOBS_FILE" >/dev/null 2>&1; then
  rows="$(jq -r --argjson shards "$SHARDS" '
    . as $jobs
    | $shards[]
    | . as $id
    | ([$jobs[] | select(.name | test("(^|/ )e2e \\(" + $id + "\\)$"))] | last) as $job
    | [ $id,
        ($job.conclusion // $job.status // "no job"),
        (if ($job.started_at // "") != "" and ($job.completed_at // "") != ""
           then ((($job.completed_at | fromdateiso8601) - ($job.started_at | fromdateiso8601)) / 60 | round | tostring)
           else "" end),
        ($job.html_url // "") ]
    | @tsv' "$JOBS_FILE")"
fi
shard_list="$(jq -r 'join(", ")' <<< "$SHARDS")"
shard_count="$(jq 'length' <<< "$SHARDS")"
failed=""
[ -z "$rows" ] || failed="$(awk -F'\t' '$2 != "success" { print $1 }' <<< "$rows" | paste -sd, - | sed 's/,/, /g')"
plural() { [ "$1" = 1 ] && echo "shard" || echo "shards"; }

# The plan's values no e2e path exercises, as {value, from, reason} records: [] unless the plan names some.
unsatisfiable='[]'
if [ -n "${PLAN_FILE:-}" ] && [ -f "$PLAN_FILE" ]; then
  unsatisfiable="$(jq -c '.unsatisfiable // [] | if type == "array" then [.[] | select(.value | type == "string")] else [] end' \
    "$PLAN_FILE" 2>/dev/null)" || unsatisfiable='[]'
fi
unsatisfiable_list="$(jq -r '[.[].value] | join(", ")' <<< "$unsatisfiable")"

if [ "$PLAN_RESULT" = cancelled ] || [ "${SHARDS_RESULT:-}" = cancelled ]; then
  state=error
  description="${PRODUCT_LABEL} E2E cancelled"
elif [ "$PLAN_RESULT" != success ]; then
  state=failure
  description="${PRODUCT_LABEL} E2E plan failed before any cluster started"
elif [ "${RUN:-}" != true ]; then
  state=success
  description="no executions planned: ${SKIPPED:-the plan holds no shard}"
elif [ "${SHARDS_RESULT:-}" = success ]; then
  state=success
  description="${PRODUCT_LABEL} E2E passed in $(plural "$shard_count") ${shard_list}"
else
  state=failure
  if [ -n "$failed" ]; then
    description="${PRODUCT_LABEL} E2E failed in $(plural "$(tr ',' '\n' <<< "$failed" | grep -c .)") ${failed}"
  else
    description="${PRODUCT_LABEL} E2E failed in $(plural "$shard_count") ${shard_list}"
  fi
fi
[ "$state" != success ] || [ -z "$unsatisfiable_list" ] || description="⚠ no e2e path exercises ${unsatisfiable_list}; ${description}"
description="${description:0:140}"

echo "state=${state}" >> "$GITHUB_OUTPUT"
echo "description=${description}" >> "$GITHUB_OUTPUT"
echo "${state}: ${description}"

case "$state" in
  success) mark="✅ passed" ;;
  error)   mark="⚪ cancelled" ;;
  *)       mark="❌ failed" ;;
esac
{
  echo "### ${PRODUCT_LABEL} E2E: ${mark}"
  echo ""
  echo "${description}${PROFILE:+ (profile \`${PROFILE}\`)}."
  if [ "$shard_count" -gt 0 ]; then
    echo ""
    if [ -n "$rows" ]; then
      echo "| Shard | Result | Minutes |"
      echo "|---|---|---|"
      while IFS=$'\t' read -r id result minutes url; do
        name="\`${id}\`"
        [ -z "$url" ] || name="[${name}](${url})"
        echo "| ${name} | ${result} | ${minutes:-—} |"
      done <<< "$rows"
    else
      echo "Shards: ${shard_list}. Their jobs couldn't be read, so this lists no result per shard: see the jobs above."
    fi
  fi
  if [ -n "$unsatisfiable_list" ]; then
    echo ""
    echo "#### ⚠ No e2e path"
    echo ""
    echo "The change names values that no shard of this plan provides, so no test exercised them. A gap in this harness doesn't fail the run."
    echo ""
    echo "| Value | From | Why |"
    echo "|---|---|---|"
    jq -r '.[] | "| `\(.value)` | \((.from // []) | map("`" + . + "`") | join(", ")) | \(.reason // "") |"' <<< "$unsatisfiable"
  fi
} >> "$GITHUB_STEP_SUMMARY"

[ "$state" = success ]
