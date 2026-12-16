#!/usr/bin/env bash
# Stage-window helpers for setup-scenarios.sh: which of the six pipeline stages
# an invocation runs (--start-at .. --stop-after) and which the whole pipeline
# covers (--pipeline-start .. end). Sourced; defines functions only.

STAGES=(networks components deploy init connections tests)

# stage_index <name> -> position in STAGES (99 when unknown)
stage_index() { local i=0 s; for s in "${STAGES[@]}"; do [ "$s" = "$1" ] && { echo "$i"; return; }; i=$((i+1)); done; echo 99; }

require_valid_stage() {
  local name="$1" s
  for s in "${STAGES[@]}"; do [ "$s" = "$name" ] && return 0; done
  echo "\"$name\" is not a valid stage. Select one among these: ${STAGES[*]}" >&2
  return 1
}

# validate_stage_window <pipeline_start> <start_at> <stop_after>
# Requires pipeline_start <= start_at <= stop_after; an empty stop_after means
# "run to the end".
validate_stage_window() {
  local pipeline_start="$1" start_at="$2" stop_after="$3"
  require_valid_stage "$pipeline_start" || return 1
  require_valid_stage "$start_at" || return 1
  if [ "$(stage_index "$pipeline_start")" -gt "$(stage_index "$start_at")" ]; then
    echo "--pipeline-start ($pipeline_start) must not come after --start-at ($start_at)" >&2
    return 1
  fi
  [ -z "$stop_after" ] && return 0
  require_valid_stage "$stop_after" || return 1
  if [ "$(stage_index "$start_at")" -gt "$(stage_index "$stop_after")" ]; then
    echo "--stop-after ($stop_after) must not come before --start-at ($start_at)" >&2
    return 1
  fi
}

# stage_in_range <stage> <from> [<to>] -> true when from <= stage <= to; an
# empty or omitted <to> means the last stage.
stage_in_range() {
  local idx to_idx=$(( ${#STAGES[@]} - 1 ))
  idx="$(stage_index "$1")"
  [ -n "${3:-}" ] && to_idx="$(stage_index "$3")"
  [ "$idx" -ge "$(stage_index "$2")" ] && [ "$idx" -le "$to_idx" ]
}
