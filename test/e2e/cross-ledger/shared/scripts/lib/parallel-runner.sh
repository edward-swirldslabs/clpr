#!/usr/bin/env bash
# Reusable bounded-concurrency task runner for setup stages.
# Features:
# - Per-task logs
# - Optional dependency gating (comma-separated task ids)
# - Fail-fast cancellation

set -euo pipefail

declare -a PAR_TASK_IDS=()
declare -a PAR_TASK_SCRIPTS=()
declare -a PAR_TASK_DEPS=()
declare -a PAR_TASK_STATUS=()
declare -a PAR_TASK_PIDS=()
declare -a PAR_TASK_START_TS=()
declare -a PAR_TASK_DURATION=()
# 1 once the runner has signalled the task to stop: its exit is then a cancel, not a failure.
declare -a PAR_TASK_CANCELLED_BY_RUNNER=()
declare -a PAR_FAILED_TASKS=()

PAR_STAGE_NAME=""
PAR_LOG_DIR=""
PAR_TASK_DIR=""
PAR_MAX_CONCURRENCY=1
PAR_FAIL_FAST=1
PAR_CANCEL_REQUESTED=0
PAR_FIRST_FAILED_TASK=""
PAR_DEFAULT_HEARTBEAT_INTERVAL_SEC=30
PAR_HEARTBEAT_INTERVAL_SEC="$PAR_DEFAULT_HEARTBEAT_INTERVAL_SEC"
PAR_LAST_HEARTBEAT_TS=0
# The networks stage_task_on has queued a task on; PAR_LAST_ON_<network> holds the last one's id.
PAR_LAST_ON_NETWORKS=""

par_task_index() {
  local wanted="${1:?task id required}" i
  for ((i = 0; i < ${#PAR_TASK_IDS[@]}; i++)); do
    if [ "${PAR_TASK_IDS[$i]}" = "$wanted" ]; then
      echo "$i"
      return
    fi
  done
  echo "-1"
}

par_task_set_status() {
  local idx="${1:?index required}" status="${2:?status required}"
  PAR_TASK_STATUS[idx]="$status"
}

par_task_get_status() {
  local idx="${1:?index required}"
  echo "${PAR_TASK_STATUS[$idx]:-}"
}

parallel_runner_init() {
  local stage_name="${1:?stage name required}"
  local max_concurrency="${2:?max concurrency required}"
  local log_dir="${3:?log dir required}"
  local fail_fast="${4:-1}"
  local heartbeat_sec="${CLPR_PARALLEL_HEARTBEAT_SEC:-$PAR_DEFAULT_HEARTBEAT_INTERVAL_SEC}"

  if ! [[ "$max_concurrency" =~ ^[0-9]+$ ]] || [ "$max_concurrency" -lt 1 ]; then
    echo "parallel_runner_init: max concurrency must be >= 1 (got '$max_concurrency')" >&2
    return 1
  fi

  PAR_STAGE_NAME="$stage_name"
  PAR_MAX_CONCURRENCY="$max_concurrency"
  PAR_LOG_DIR="$log_dir"
  PAR_TASK_DIR="$log_dir/.tasks"
  PAR_FAIL_FAST="$fail_fast"
  PAR_CANCEL_REQUESTED=0
  if [[ "$heartbeat_sec" =~ ^[0-9]+$ ]] && [ "$heartbeat_sec" -ge 1 ]; then
    PAR_HEARTBEAT_INTERVAL_SEC="$heartbeat_sec"
  else
    PAR_HEARTBEAT_INTERVAL_SEC="$PAR_DEFAULT_HEARTBEAT_INTERVAL_SEC"
  fi
  PAR_LAST_HEARTBEAT_TS=0

  PAR_TASK_IDS=()
  PAR_FAILED_TASKS=()
  PAR_FIRST_FAILED_TASK=""
  PAR_TASK_SCRIPTS=()
  PAR_TASK_DEPS=()
  PAR_TASK_STATUS=()
  PAR_TASK_PIDS=()
  PAR_TASK_START_TS=()
  PAR_TASK_DURATION=()
  PAR_TASK_CANCELLED_BY_RUNNER=()
  local net
  for net in $PAR_LAST_ON_NETWORKS; do unset "PAR_LAST_ON_${net}"; done
  PAR_LAST_ON_NETWORKS=""

  mkdir -p "$PAR_LOG_DIR" "$PAR_TASK_DIR"

  echo "=== ${PAR_STAGE_NAME} tasks: live logs ==="
  echo "  log dir: $PAR_LOG_DIR"
  echo "  follow all task logs (bash): tail -n 40 -F \"$PAR_LOG_DIR\"/*.log"
  echo "  heartbeat: every ${PAR_HEARTBEAT_INTERVAL_SEC}s (override with CLPR_PARALLEL_HEARTBEAT_SEC)"
}

parallel_runner_print_progress() {
  local total="${#PAR_TASK_IDS[@]}"
  local success=0 failed=0 cancelled=0 running=0 pending=0 i status
  local running_tasks=() pending_tasks=()

  for ((i = 0; i < ${#PAR_TASK_IDS[@]}; i++)); do
    status="${PAR_TASK_STATUS[$i]:-pending}"
    case "$status" in
      success) success=$((success + 1));;
      failed) failed=$((failed + 1));;
      cancelled) cancelled=$((cancelled + 1));;
      running)
        running=$((running + 1))
        running_tasks+=("${PAR_TASK_IDS[$i]}")
        ;;
      *)
        pending=$((pending + 1))
        pending_tasks+=("${PAR_TASK_IDS[$i]}")
        ;;
    esac
  done

  echo "[${PAR_STAGE_NAME}] progress: total=$total success=$success failed=$failed cancelled=$cancelled running=$running pending=$pending"
  if [ "${#running_tasks[@]}" -gt 0 ]; then
    echo "  running: ${running_tasks[*]}"
  fi
  if [ "${#pending_tasks[@]}" -gt 0 ]; then
    echo "  pending: ${pending_tasks[*]}"
  fi
}

# Add a stage task using the conventional wrapper layout.
# Expects the caller to have set HERE and PRODUCT in its shell environment.
stage_task_add() {
  local task_id="$1" deps="$2"
  shift 2
  parallel_runner_add_task "$task_id" "$deps" -- bash "$HERE/../utils/run-stage-task.sh" "$PRODUCT" -- "$@"
}

# Add a stage task that signs on the given networks (space-separated). It depends on the last task
# queued on each of them, and on `extra_deps` (comma-separated), so two tasks never sign on the
# same network at once.
# Usage: stage_task_on "<networks>" <task_id> <extra_deps> <command...>
stage_task_on() {
  local networks="$1" task_id="$2" deps="$3"
  shift 3
  local net var last
  for net in $networks; do
    var="PAR_LAST_ON_${net}"
    last="${!var:-}"
    case ",$deps," in
      *",$last,"*) ;;
      *) [ -n "$last" ] && deps="${deps:+$deps,}$last" ;;
    esac
  done
  stage_task_add "$task_id" "$deps" "$@"
  for net in $networks; do
    printf -v "PAR_LAST_ON_${net}" '%s' "$task_id"
    case " $PAR_LAST_ON_NETWORKS " in
      *" $net "*) ;;
      *) PAR_LAST_ON_NETWORKS="${PAR_LAST_ON_NETWORKS:+$PAR_LAST_ON_NETWORKS }$net" ;;
    esac
  done
}

print_failfast_diagnostics() {
  local stage_name="$1"
  local first_failed=""
  local i status candidate log_file

  if [ -n "${PAR_FIRST_FAILED_TASK:-}" ]; then
    first_failed="$PAR_FIRST_FAILED_TASK"
  fi

  if [ -z "$first_failed" ]; then
    for ((i = 0; i < ${#PAR_TASK_IDS[@]}; i++)); do
      status="${PAR_TASK_STATUS[$i]:-}"
      if [ "$status" = "failed" ]; then
        first_failed="${PAR_TASK_IDS[$i]}"
        break
      fi
    done
  fi

  if [ -z "$first_failed" ] && [ "${#PAR_FAILED_TASKS[@]}" -gt 0 ]; then
    for candidate in "${PAR_FAILED_TASKS[@]}"; do
      i="$(par_task_index "$candidate")"
      [ "$i" -lt 0 ] && continue
      status="${PAR_TASK_STATUS[$i]:-}"
      if [ "$status" = "failed" ]; then
        first_failed="$candidate"
        break
      fi
    done
  fi

  if [ -z "$first_failed" ]; then
    echo "No specific failed task could be identified for $stage_name diagnostics."
    if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then
      {
        printf '### %s: fail-fast diagnostics\n' "$stage_name"
        printf '%s\n' "No specific failed task could be identified."
      } >> "$GITHUB_STEP_SUMMARY"
    fi
    return 0
  fi

  log_file="$RUN_LOGS_DIR/${stage_name}/${first_failed}.log"
  echo ""
  echo "=== Fail-fast root cause candidate: ${first_failed} ==="
  echo "Log file: ${log_file}"
  if [ -f "$log_file" ]; then
    echo "--- Last 100 lines (${first_failed}) ---"
    tail -n 100 "$log_file" || true
    echo "--- End (${first_failed}) ---"
  else
    echo "Log file not found: ${log_file}"
  fi

  if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then
    {
      printf '### %s: fail-fast diagnostics\n' "$stage_name"
      printf '%s\n' "Primary failed task: ${first_failed}"
      printf '%s\n' "Log file: ${log_file}"
    } >> "$GITHUB_STEP_SUMMARY"
    if [ -f "$log_file" ]; then
      {
        printf '%s\n' ""
        printf '%s\n' "<details><summary>Last 100 lines (${first_failed})</summary>"
        printf '%s\n' ""
        printf '%s\n' '```text'
        tail -n 100 "$log_file" || true
        printf '%s\n' '```'
        printf '%s\n' ""
        printf '%s\n' "</details>"
      } >> "$GITHUB_STEP_SUMMARY"
    fi
  fi
}

parallel_runner_maybe_print_heartbeat() {
  local now
  now="$(date +%s)"
  if [ "$PAR_LAST_HEARTBEAT_TS" -eq 0 ] || [ $((now - PAR_LAST_HEARTBEAT_TS)) -ge "$PAR_HEARTBEAT_INTERVAL_SEC" ]; then
    PAR_LAST_HEARTBEAT_TS="$now"
    parallel_runner_print_progress
  fi
}

# Add a task to the parallel runner. The task is defined by a command (and its arguments) to run in a separate shell. The task is identified by a unique task id and may optionally depend on other tasks (by their ids). Dependencies are specified as a comma-separated list of task ids. A task will not be launched until all its dependencies have completed successfully.
# Parameters:
#   $1: task id (string, unique)
#   $2: comma-separated list of task ids that this task depends on (optional)
#   $3: -- (literal string to separate task id and dependencies from the command)
#   $4...: command and its arguments to run for this task
# Example:
#   parallel_runner_add_task "task1" "" -- echo "Hello from task 1"
#   parallel_runner_add_task "task2" "task1" -- echo "Hello from task 2, after task 1"
parallel_runner_add_task() {
  local task_id="${1:?task id required}"
  local deps_csv="${2:-}"
  shift 2

  if [ "$#" -eq 0 ] || [ "$1" != "--" ]; then
    echo "parallel_runner_add_task: expected '--' before command for task '$task_id'" >&2
    return 1
  fi
  shift

  if [ "$(par_task_index "$task_id")" -ge 0 ]; then
    echo "parallel_runner_add_task: duplicate task id '$task_id'" >&2
    return 1
  fi

  local task_script="$PAR_TASK_DIR/${task_id}.task.sh"
  {
    echo "#!/usr/bin/env bash"
    echo "set -euo pipefail"
    printf '%q ' "$@"
    echo
  } > "$task_script"
  chmod +x "$task_script"

  PAR_TASK_IDS+=("$task_id")
  PAR_TASK_SCRIPTS+=("$task_script")
  PAR_TASK_DEPS+=("$deps_csv")
  PAR_TASK_STATUS+=("pending")
  PAR_TASK_PIDS+=("")
  PAR_TASK_START_TS+=("0")
  PAR_TASK_DURATION+=("0")
  PAR_TASK_CANCELLED_BY_RUNNER+=(0)
}

parallel_runner_cancel_running() {
  local i pid
  for ((i = 0; i < ${#PAR_TASK_IDS[@]}; i++)); do
    if [ "${PAR_TASK_STATUS[$i]:-}" = "running" ]; then
      pid="${PAR_TASK_PIDS[$i]:-}"
      if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then
        # Tasks lead their own process group (setsid, or job control without
        # it), so this terminates the task shell and its descendants. The
        # PID-only kill is a last resort if group signaling fails.
        kill -TERM -- "-$pid" 2>/dev/null || kill -TERM "$pid" 2>/dev/null || true
        PAR_TASK_CANCELLED_BY_RUNNER[i]=1
      fi
    fi
  done
}

parallel_runner_abort() {
  PAR_CANCEL_REQUESTED=1
  parallel_runner_cancel_running
}

parallel_runner_reap_finished() {
  local i task_id pid rc
  for ((i = 0; i < ${#PAR_TASK_IDS[@]}; i++)); do
    if [ "${PAR_TASK_STATUS[$i]:-}" != "running" ]; then
      continue
    fi

    pid="${PAR_TASK_PIDS[$i]:-}"
    if [ -z "$pid" ]; then
      continue
    fi

    if kill -0 "$pid" 2>/dev/null; then
      continue
    fi

    if wait "$pid"; then
      rc=0
    else
      rc=$?
    fi

    PAR_TASK_PIDS[i]=""
    task_id="${PAR_TASK_IDS[$i]}"
    local elapsed=$(( $(date +%s) - ${PAR_TASK_START_TS[$i]:-0} ))
    PAR_TASK_DURATION[i]="$elapsed"
    if [ "$rc" -eq 0 ]; then
      PAR_TASK_STATUS[i]="success"
      printf '[%s] task finished: %s (success in %ds)\n' "$PAR_STAGE_NAME" "$task_id" "$elapsed"
    elif [ "${PAR_TASK_CANCELLED_BY_RUNNER[$i]:-0}" -eq 1 ]; then
      PAR_TASK_STATUS[i]="cancelled"
      PAR_FAILED_TASKS+=("$task_id")
      printf '[%s] task finished: %s (cancelled)\n' "$PAR_STAGE_NAME" "$task_id"
    else
      PAR_TASK_STATUS[i]="failed"
      PAR_FAILED_TASKS+=("$task_id")
      if [ -z "$PAR_FIRST_FAILED_TASK" ]; then
        PAR_FIRST_FAILED_TASK="$task_id"
      fi
      printf '[%s] task finished: %s (failed after %ds, see %s/%s.log)\n' "$PAR_STAGE_NAME" "$task_id" "$elapsed" "$PAR_LOG_DIR" "$task_id"
      if [ "$PAR_FAIL_FAST" -eq 1 ]; then
        PAR_CANCEL_REQUESTED=1
      fi
    fi
  done
}

parallel_runner_running_count() {
  local count=0 i
  for ((i = 0; i < ${#PAR_TASK_IDS[@]}; i++)); do
    [ "${PAR_TASK_STATUS[$i]:-}" = "running" ] && count=$((count + 1))
  done
  echo "$count"
}

parallel_runner_dep_satisfied() {
  local task_id="${1:?task id required}"
  local idx deps_csv dep dep_idx task_status

  idx="$(par_task_index "$task_id")"
  [ "$idx" -ge 0 ] || { echo "parallel_runner: unknown task '$task_id'" >&2; return 2; }
  deps_csv="${PAR_TASK_DEPS[$idx]:-}"

  [ -z "$deps_csv" ] && return 0

  IFS=',' read -r -a dependencies <<< "$deps_csv"
  for dep in "${dependencies[@]}"; do
    dep="${dep//[[:space:]]/}"
    [ -z "$dep" ] && continue
    dep_idx="$(par_task_index "$dep")"
    if [ "$dep_idx" -lt 0 ]; then
      echo "parallel_runner: task '$task_id' depends on unknown task '$dep'" >&2
      return 2
    fi
    task_status="${PAR_TASK_STATUS[$dep_idx]:-pending}"
    if [ "$task_status" != "success" ]; then
      return 1
    fi
  done
  return 0
}

parallel_runner_has_failed_dep() {
  local task_id="${1:?task id required}"
  local idx deps_csv dep dep_idx task_status

  idx="$(par_task_index "$task_id")"
  [ "$idx" -ge 0 ] || return 0
  deps_csv="${PAR_TASK_DEPS[$idx]:-}"

  [ -z "$deps_csv" ] && return 1

  IFS=',' read -r -a dependencies <<< "$deps_csv"
  for dep in "${dependencies[@]}"; do
    dep="${dep//[[:space:]]/}"
    [ -z "$dep" ] && continue
    dep_idx="$(par_task_index "$dep")"
    [ "$dep_idx" -lt 0 ] && continue
    task_status="${PAR_TASK_STATUS[$dep_idx]:-pending}"
    if [ "$task_status" = "failed" ] || [ "$task_status" = "cancelled" ]; then
      return 0
    fi
  done
  return 1
}

parallel_runner_launch_ready_tasks() {
  local running_count task_id log_file dep_rc i picked_idx

  while :; do
    running_count="$(parallel_runner_running_count)"
    [ "$running_count" -lt "$PAR_MAX_CONCURRENCY" ] || break

    local picked=""
    picked_idx="-1"
    for ((i = 0; i < ${#PAR_TASK_IDS[@]}; i++)); do
      task_id="${PAR_TASK_IDS[$i]}"
      if [ "${PAR_TASK_STATUS[$i]:-}" != "pending" ]; then
        continue
      fi

      if parallel_runner_has_failed_dep "$task_id"; then
        PAR_TASK_STATUS[i]="cancelled"
        PAR_FAILED_TASKS+=("$task_id")
        continue
      fi

      if parallel_runner_dep_satisfied "$task_id"; then
        picked="$task_id"
        picked_idx="$i"
        break
      else
        dep_rc=$?
        if [ "$dep_rc" -eq 2 ]; then
          PAR_TASK_STATUS[i]="failed"
          PAR_FAILED_TASKS+=("$task_id")
          [ -n "$PAR_FIRST_FAILED_TASK" ] || PAR_FIRST_FAILED_TASK="$task_id"
          PAR_CANCEL_REQUESTED=1
          # The task never starts, so its log is where the diagnostics look for the reason.
          parallel_runner_dep_satisfied "$task_id" >"$PAR_LOG_DIR/${task_id}.log" 2>&1 || true
        fi
      fi
    done

    [ -n "$picked" ] || break

    log_file="$PAR_LOG_DIR/${picked}.log"
    PAR_TASK_STATUS[picked_idx]="running"
    PAR_TASK_START_TS[picked_idx]="$(date +%s)"
    echo "=== Task: $picked ===" >"$log_file"
    printf '[%s] task started: %s (log: %s)\n' "$PAR_STAGE_NAME" "$picked" "$log_file"
    if command -v setsid >/dev/null 2>&1; then
      setsid bash "${PAR_TASK_SCRIPTS[$picked_idx]}" >>"$log_file" 2>&1 &
    else
      # No setsid (macOS): job control gives the task its own process group, so
      # cancellation reaches its children too. stdin is detached because a
      # background group reading the terminal would stop on SIGTTIN.
      set -m
      bash "${PAR_TASK_SCRIPTS[$picked_idx]}" >>"$log_file" 2>&1 </dev/null &
      set +m
    fi

    PAR_TASK_PIDS[picked_idx]="$!"
  done

  return 0
}

parallel_runner_finalize_pending_after_cancel() {
  local i task_id
  for ((i = 0; i < ${#PAR_TASK_IDS[@]}; i++)); do
    if [ "${PAR_TASK_STATUS[$i]:-}" = "pending" ]; then
      PAR_TASK_STATUS[i]="cancelled"
      task_id="${PAR_TASK_IDS[$i]}"
      PAR_FAILED_TASKS+=("$task_id")
    fi
  done
}

parallel_runner_cleanup_task_scripts() {
  [ -d "$PAR_TASK_DIR" ] && rm -rf "$PAR_TASK_DIR"
}

parallel_runner_print_summary() {
  local i task_id task_status
  echo "=== ${PAR_STAGE_NAME} task summary ==="
  for ((i = 0; i < ${#PAR_TASK_IDS[@]}; i++)); do
    task_id="${PAR_TASK_IDS[$i]}"
    task_status="${PAR_TASK_STATUS[$i]:-unknown}"
    local duration="${PAR_TASK_DURATION[$i]:-0}"
    if [ "$duration" -gt 0 ] 2>/dev/null; then
      printf '  - %s: %s in %ds (log: %s/%s.log)\n' "$task_id" "$task_status" "$duration" "$PAR_LOG_DIR" "$task_id"
    else
      printf '  - %s: %s (log: %s/%s.log)\n' "$task_id" "$task_status" "$PAR_LOG_DIR" "$task_id"
    fi
  done
}

parallel_runner_print_planned_tasks() {
  local i task_id deps_csv
  echo "=== ${PAR_STAGE_NAME} tasks: planned ==="
  for ((i = 0; i < ${#PAR_TASK_IDS[@]}; i++)); do
    task_id="${PAR_TASK_IDS[$i]}"
    deps_csv="${PAR_TASK_DEPS[$i]:-}"
    if [ -n "$deps_csv" ]; then
      printf '  - %s (depends on: %s)\n' "$task_id" "$deps_csv"
    else
      printf '  - %s\n' "$task_id"
    fi
    printf '    tail: tail -n 40 -F "%s/%s.log"\n' "$PAR_LOG_DIR" "$task_id"
  done
}

parallel_runner_run() {
  local total_tasks="${#PAR_TASK_IDS[@]}"
  local finished_count running_count i task_status

  if [ "$total_tasks" -eq 0 ]; then
    return 0
  fi

  parallel_runner_print_planned_tasks

  while :; do
    parallel_runner_reap_finished
    if [ "$PAR_CANCEL_REQUESTED" -eq 1 ]; then
      parallel_runner_cancel_running
    fi

    if [ "$PAR_CANCEL_REQUESTED" -eq 0 ]; then
      parallel_runner_launch_ready_tasks
    fi

    parallel_runner_maybe_print_heartbeat

    finished_count=0
    for ((i = 0; i < ${#PAR_TASK_IDS[@]}; i++)); do
      task_status="${PAR_TASK_STATUS[$i]:-}"
      case "$task_status" in
        success|failed|cancelled) finished_count=$((finished_count + 1));;
      esac
    done

    if [ "$finished_count" -ge "$total_tasks" ]; then
      break
    fi

    running_count="$(parallel_runner_running_count)"
    if [ "$running_count" -eq 0 ]; then
      # No running tasks but unfinished tasks remain: dependency deadlock/cancel.
      parallel_runner_finalize_pending_after_cancel
      break
    fi

    sleep 0.2
  done

  parallel_runner_print_progress

  parallel_runner_cleanup_task_scripts

  if [ "${#PAR_FAILED_TASKS[@]}" -gt 0 ]; then
    return 1
  fi
  return 0
}
