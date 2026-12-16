#!/usr/bin/env bash
# Stage 6's concurrent mode (E2E_TEST_POOL_SIZE > 1): run test files as tracks inside one environment.
#
# The schedule comes from the planner (`plan.ts schedule <file>...`), which reads each suite's
# declared placement (SUITE_PLACEMENT and TEST_PHASES in <product>/scenarios.ts). Phases run one
# after another; the tracks of a phase run concurrently through parallel-runner.sh, and a track runs
# its files in order in one runner task. A track whose sender is "own" sends its transactions from
# its own funded key (E2E_TX_SENDER_ID, shared/lib/tx-sender.ts). Every track writes its yahcli logs
# to its own directory (YAHCLI_LOG_DIR), so one track's induced faults never reach another's
# rejection watcher.
#
# Sourced by the product test runners; expects helpers.sh + set-env-vars.sh already sourced.

# shellcheck source=SCRIPTDIR/parallel-runner.sh
source "$(dirname "${BASH_SOURCE[0]}")/parallel-runner.sh"
set +e  # parallel-runner.sh turns on -e; the test runners continue past failing suites

TEST_TRACKS_FAILED=()
# Phase p: id TEST_PHASE_IDS[p]. Track i: phase index TEST_TRACK_PHASES[i], id TEST_TRACK_IDS[i],
# sender TEST_TRACK_SENDERS[i], files TEST_TRACK_FILES[i] (space-separated; repo paths have no
# spaces). Parallel arrays: bash 3.2 has no associative arrays.
TEST_PHASE_IDS=()
TEST_TRACK_PHASES=()
TEST_TRACK_IDS=()
TEST_TRACK_SENDERS=()
TEST_TRACK_FILES=()

# test_tracks_load <schedule>: fill the arrays above from the planner's lines
# (`phase <id>`, then `track <id> <own|deployer|none> <file>...` for each of its tracks).
test_tracks_load() {
  local kind rest id sender files p
  TEST_PHASE_IDS=(); TEST_TRACK_PHASES=(); TEST_TRACK_IDS=(); TEST_TRACK_SENDERS=(); TEST_TRACK_FILES=()
  while read -r kind rest; do
    case "$kind" in
      "") ;;
      phase)
        if [ -z "$rest" ]; then echo "Error: a phase line has no id." >&2; return 1; fi
        TEST_PHASE_IDS+=("$rest")
        ;;
      track)
        if [ ${#TEST_PHASE_IDS[@]} -eq 0 ]; then echo "Error: track line before any phase: $rest" >&2; return 1; fi
        read -r id sender files <<< "$rest"
        case "$sender" in
          own|deployer|none) ;;
          *) echo "Error: track '$id' has an unknown sender '$sender'." >&2; return 1 ;;
        esac
        if [ -z "$files" ]; then echo "Error: track '$id' has no files." >&2; return 1; fi
        TEST_TRACK_PHASES+=($((${#TEST_PHASE_IDS[@]} - 1)))
        TEST_TRACK_IDS+=("$id"); TEST_TRACK_SENDERS+=("$sender"); TEST_TRACK_FILES+=("$files")
        ;;
      *) echo "Error: unknown schedule line: $kind $rest" >&2; return 1 ;;
    esac
  done <<< "$1"
  for p in ${TEST_PHASE_IDS[@]+"${!TEST_PHASE_IDS[@]}"}; do
    if [ -z "$(test_tracks_of_phase "$p")" ]; then
      echo "Error: phase '${TEST_PHASE_IDS[$p]}' has no tracks." >&2
      return 1
    fi
  done
}

# test_tracks_of_phase <phase index>: the indexes of that phase's tracks, space-separated.
test_tracks_of_phase() {
  local i out=""
  for i in ${TEST_TRACK_IDS[@]+"${!TEST_TRACK_IDS[@]}"}; do
    [ "${TEST_TRACK_PHASES[$i]}" = "$1" ] && out="${out:+$out }$i"
  done
  echo "$out"
}

# test_tracks_fund_networks <network>...: the given networks that fund-tx-senders.ts can fund
# (its TARGETS), comma-separated. Every network a track sends on must be funded: a track's derived
# sender has no account on a network it wasn't funded on.
test_tracks_fund_networks() {
  local net out=""
  for net in "$@"; do
    case "$net" in besu1|besu2|hiero1|besu3|eth1|besu4) out="${out:+$out,}$net" ;; esac
  done
  echo "$out"
}

# test_tracks_fund <fund-networks-csv>: fund every "own" track's sender, once, before the first phase.
# No fundable network (an empty list) funds nothing.
test_tracks_fund() {
  local i sender_ids=()
  for i in ${TEST_TRACK_IDS[@]+"${!TEST_TRACK_IDS[@]}"}; do
    [ "${TEST_TRACK_SENDERS[$i]}" = "own" ] && sender_ids+=("${TEST_TRACK_IDS[$i]}")
  done
  [ ${#sender_ids[@]} -gt 0 ] && [ -n "$1" ] || return 0
  if ! npx tsx shared/scripts/tests/fund-tx-senders.ts --networks "$1" "${sender_ids[@]}"; then
    echo "Error: failed to fund the track senders." >&2
    return 1
  fi
}

# run_test_phase <runner-script> <phase index>: run that phase's tracks, E2E_TEST_POOL_SIZE at a
# time, re-invoking <runner-script> --track-file <f>... per track. Appends each failed track to
# TEST_TRACKS_FAILED.
run_test_phase() {
  local runner="$1" phase="$2" log_dir="$RUN_LOGS_DIR/tests" i f track track_env track_args start=$SECONDS
  local phase_id="${TEST_PHASE_IDS[$phase]}" tracks
  tracks="$(test_tracks_of_phase "$phase")"

  echo ""
  echo " -- Phase $phase_id (tracks, ${E2E_TEST_POOL_SIZE} at a time):"
  for i in $tracks; do
    echo "      ${TEST_TRACK_IDS[$i]} (sender: ${TEST_TRACK_SENDERS[$i]}): ${TEST_TRACK_FILES[$i]}"
  done
  parallel_runner_init "tests/$phase_id" "$E2E_TEST_POOL_SIZE" "$log_dir" 0
  for i in $tracks; do
    track="${TEST_TRACK_IDS[$i]}"
    track_env=("YAHCLI_LOG_DIR=$log_dir/$track-yahcli")
    [ "${TEST_TRACK_SENDERS[$i]}" = "own" ] && track_env+=("E2E_TX_SENDER_ID=$track")
    track_args=()
    for f in ${TEST_TRACK_FILES[$i]}; do track_args+=(--track-file "$f"); done
    parallel_runner_add_task "$track" "" -- env "${track_env[@]}" bash "$runner" "${track_args[@]}"
  done
  parallel_runner_run
  echo "[tests/$phase_id] phase wall time: $((SECONDS - start))s"
  for i in $tracks; do
    track="${TEST_TRACK_IDS[$i]}"
    echo ""; echo "----- output of track $track -----"; cat "$log_dir/$track.log"
    [ "$(par_task_get_status "$(par_task_index "$track")")" = "success" ] \
      || TEST_TRACKS_FAILED+=("track $track (${TEST_TRACK_FILES[$i]})")
  done
}

# run_test_schedule <plan-script> <runner-script> <fund-networks-csv> <file>...
# The concurrent stage 6 for the given gating files: the planner's phases, one after another.
# Fills TEST_TRACKS_FAILED with every failed track; returns non-zero only if the run couldn't start.
run_test_schedule() {
  local plan="$1" runner="$2" fund_networks="$3" schedule p
  shift 3
  TEST_TRACKS_FAILED=()
  if ! schedule="$(npx tsx "$plan" schedule "$@")"; then
    echo "Error: failed to schedule the test suites." >&2
    return 1
  fi
  test_tracks_load "$schedule" || return 1
  echo " -- Phases, in run order: ${TEST_PHASE_IDS[*]:-none}"
  test_tracks_fund "$fund_networks" || return 1
  # Sender locks (shared/lib/locked-signer.ts) left behind by a killed run would block every track.
  rm -rf "$RUN_LOGS_DIR/tests"/*.lock
  for p in ${TEST_PHASE_IDS[@]+"${!TEST_PHASE_IDS[@]}"}; do
    run_test_phase "$runner" "$p"
  done
}
