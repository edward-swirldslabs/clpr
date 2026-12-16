#!/usr/bin/env bash
# The e2e workflow's plan step (e2e-report-reusable.yml, job `plan`): plans the run before any
# cluster starts, in the harness directory.
#
#   1. The profile: the dispatch's `profile` input when it names one, else from the event:
#        pull_request -> pr, push -> push, schedule -> nightly, a dispatch -> manual.
#   2. The change, on pull_request and push only (product scoping, catalog/impact.ts): a pull
#      request's files, or a push's diff from the head of this workflow's last push run on the branch
#      that wasn't cancelled, so the paths of a push whose run the next push cancelled still count.
#      When the list can't be had (an API error, a list at the API's cap, no earlier run), the run
#      plans without it: every product, as before scoping.
#   2b. The base of a change to catalog/networks.ts: the pull request's base, or the push's diff
#      base, fetched so the planner can compare the network catalog there (--base). Each network
#      whose entry the change adds or edits runs its probe slice, a shard holding the cases tagged
#      `probe`. A base that can't be fetched plans without probe slices.
#   3. The planner: <product>/scripts/plan.ts --profile, which writes plan.json and the job summary.
#      A harness with no impact rules (catalog/impact.ts) predates the plan step's planner:
#      the run is then the product's presets, unplanned.
#
# Inputs (environment): E2E_PRODUCT, EVENT_NAME, PROFILE (a dispatch's profile input, blank for
# the event's), REPOSITORY (owner/name), BRANCH (the pushed branch), PR_NUMBER, BASE_SHA (the pull
# request's base), HEAD_SHA (the pushed commit),
# TEST_SUITES (comma-separated preset ids), PLAN_ARTIFACT (the name the plan is uploaded as),
# OUT_DIR (where plan.json, summary.md and changed.txt go), GH_TOKEN, GITHUB_OUTPUT and
# GITHUB_STEP_SUMMARY.
#
# Outputs: profile; shards, the plan's shard ids as a JSON array, one e2e job each; run, false when
# the plan holds no shard; skipped, why; plan_artifact, blank when there is no plan file to upload.
# A shard id names jobs and artifacts, so one that isn't lowercase letters and digits with inner
# dashes fails the step.
set -euo pipefail

: "${E2E_PRODUCT:?}" "${EVENT_NAME:?}" "${OUT_DIR:?}" "${GITHUB_OUTPUT:?}"
GITHUB_STEP_SUMMARY="${GITHUB_STEP_SUMMARY:-/dev/null}"
mkdir -p "$OUT_DIR"

# The pull request files endpoint lists at most 3000 files, and compare at most 300.
PR_FILES_CAP=3000
COMPARE_FILES_CAP=300

profile_for_event() {
  case "$EVENT_NAME" in
    pull_request) echo pr ;;
    push) echo push ;;
    schedule) echo nightly ;;
    *) echo manual ;;
  esac
}

# gh_ok <gh api args...>: the call's output if it succeeded, else nothing and a non-zero status. On
# an API error gh writes GitHub's error body to stdout, so its exit status decides, not its output.
gh_ok() { local out; out="$(gh api "$@" 2>/dev/null)" && printf '%s\n' "$out"; }

# Why the change is unknown. Callers run in an `if`, where errexit is off, so each failure returns.
UNKNOWN=""
# The commit the change is against, once the change is known.
BASE=""

# write_paths <tab-separated rows: filename, previous filename> <cap> <what>: each path once, a
# rename's old and new; fails when the list reaches the cap, since it may be cut short there.
write_paths() {
  local rows="$1" cap="$2" what="$3" count
  count="$(printf '%s' "$rows" | grep -c . || true)"
  if [ "$count" -ge "$cap" ]; then
    UNKNOWN="$what lists $count files, the API's cap, so the list may be cut short"
    return 1
  fi
  printf '%s\n' "$rows" | tr '\t' '\n' | { grep -v '^$' || true; } | sort -u > "$OUT_DIR/changed.txt"
}

changed_paths() {
  local rows base
  case "$EVENT_NAME" in
    pull_request)
      [ -n "${PR_NUMBER:-}" ] || { UNKNOWN="the event names no pull request"; return 1; }
      rows="$(gh_ok --paginate "repos/$REPOSITORY/pulls/$PR_NUMBER/files?per_page=100" \
        --jq '.[] | [.filename, (.previous_filename // "")] | @tsv')" \
        || { UNKNOWN="the pull request's files couldn't be read"; return 1; }
      write_paths "$rows" "$PR_FILES_CAP" "the pull request" || return 1
      BASE="${BASE_SHA:-}"
      ;;
    push)
      base="$(gh_ok "repos/$REPOSITORY/actions/workflows/e2e-report-$E2E_PRODUCT.yml/runs?branch=$BRANCH&event=push&status=completed&per_page=50" \
        --jq "[.workflow_runs[] | select(.conclusion != \"cancelled\" and .head_sha != \"$HEAD_SHA\")][0].head_sha // empty")" \
        || { UNKNOWN="this workflow's runs couldn't be read"; return 1; }
      [ -n "$base" ] || { UNKNOWN="no earlier push run of this workflow on $BRANCH completed"; return 1; }
      rows="$(gh_ok "repos/$REPOSITORY/compare/$base...$HEAD_SHA" \
        --jq '.files[] | [.filename, (.previous_filename // "")] | @tsv')" \
        || { UNKNOWN="the diff from ${base:0:12} couldn't be read"; return 1; }
      write_paths "$rows" "$COMPARE_FILES_CAP" "the diff from ${base:0:12}" || return 1
      BASE="$base"
      ;;
    *) return 1 ;;
  esac
}

output() { echo "$1=$2" >> "$GITHUB_OUTPUT"; }

if [ -n "${PROFILE:-}" ]; then
  profile="$PROFILE"
  echo "Profile: $profile (the dispatch's profile input)"
else
  profile="$(profile_for_event)"
  echo "Profile: $profile (event $EVENT_NAME)"
fi
output profile "$profile"

if [ ! -f catalog/impact.ts ]; then
  echo "This harness has no impact rules (catalog/impact.ts), so it doesn't plan by profile: the run takes its presets, unplanned."
  output shards '["primary"]'
  output run true
  output skipped ""
  output plan_artifact ""
  {
    echo "### Plan: not planned"
    echo ""
    echo "This harness predates the plan step (it has no \`catalog/impact.ts\`): the run takes its presets, as before."
  } >> "$GITHUB_STEP_SUMMARY"
  exit 0
fi

args=(--profile "$profile" --out "$OUT_DIR/plan.json" --summary "$OUT_DIR/summary.md" --check warn)
[ -n "${TEST_SUITES:-}" ] && args+=(--scenarios "$TEST_SUITES")
# workflow_dispatch can narrow a live reproduction through env_overrides without changing the profile.
[ -n "${E2E_CASES:-}" ] && args+=(--cases "$E2E_CASES")
scope_note=""
slice_note=""
case "$EVENT_NAME" in
  pull_request|push)
    if changed_paths; then
      args+=(--changed "$OUT_DIR/changed.txt")
      echo "Changed paths: $(grep -c . "$OUT_DIR/changed.txt" || true)"
      if grep -qx 'catalog/networks.ts' "$OUT_DIR/changed.txt"; then
        if [ -z "$BASE" ]; then
          slice_note="Planned without probe slices: the event names no base to compare catalog/networks.ts with."
        elif git fetch --no-tags --quiet --depth=1 origin "$BASE"; then
          args+=(--base "$BASE")
        else
          slice_note="Planned without probe slices: the base ${BASE:0:12} couldn't be fetched."
        fi
        [ -z "$slice_note" ] || echo "::notice title=plan::$slice_note"
      fi
    else
      rm -f "${OUT_DIR:?}/changed.txt"
      scope_note="Planned without product scoping: $UNKNOWN."
      echo "::notice title=plan::$scope_note"
    fi ;;
esac

npx tsx "$E2E_PRODUCT/scripts/plan.ts" "${args[@]}"

shards="$(jq -c '[.shards[].id]' "$OUT_DIR/plan.json")"
skipped="$(jq -r '.skipped // ""' "$OUT_DIR/plan.json")"
# Each shard is a job and a segment of artifact names, which discovery parses with anchored regexes.
bad="$(jq -r '.[] | select(test("^[a-z0-9]+(-[a-z0-9]+)*$") | not)' <<< "$shards")"
if [ -n "$bad" ]; then
  echo "::error::shard ids must be lowercase letters and digits, with dashes only between them: $(echo "$bad" | paste -sd, -)" >&2
  exit 1
fi
output shards "$shards"
output run "$([ "$shards" = "[]" ] && echo false || echo true)"
output skipped "$skipped"
output plan_artifact "${PLAN_ARTIFACT:-}"
{
  cat "$OUT_DIR/summary.md"
  if [ -n "$scope_note" ]; then echo ""; echo "$scope_note"; fi
  if [ -n "$slice_note" ]; then echo ""; echo "$slice_note"; fi
} >> "$GITHUB_STEP_SUMMARY"
