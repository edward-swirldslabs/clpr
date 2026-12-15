#!/usr/bin/env bash
# Runs a command in the background so the workflow steps after it overlap it, and
# joins it in a later step. Used by e2e-report-reusable.yml to hide the toolchain
# install and the setup prerequisites behind the action steps (checkouts, caches).
#
# Why a helper: a process started by a `run:` step keeps running after the step
# ends, but the runner only reads $GITHUB_ENV / $GITHUB_PATH / $GITHUB_OUTPUT
# files of the step that is executing. So the command gets private copies of
# those files, and `wait` replays them into the waiting step's own files.
#
# Usage:
#   bg-task.sh start <name> -- <command> [args...]
#   bg-task.sh wait <name>
#
# Inputs (env):
#   E2E_RUN_DIR   state lives in $E2E_RUN_DIR/bg/<name>/
#   GITHUB_ENV, GITHUB_PATH, GITHUB_OUTPUT   `wait` only: where the replay goes
#
# `wait` streams the task's log, prints "[bg] <name>: ran Ns, waited Ms" (the
# time the join actually blocked, i.e. what the overlap did not hide) and exits
# with the task's exit code.

set -euo pipefail

die() { echo "[bg] $*" >&2; exit 1; }
usage_error() {
  echo "usage: bg-task.sh start <name> -- <command> [args...]" >&2
  echo "       bg-task.sh wait <name>" >&2
  exit 2
}

task_dir() {
  local name="$1"
  [[ "$name" =~ ^[A-Za-z0-9_-]+$ ]] || usage_error
  [ -n "${E2E_RUN_DIR:-}" ] || die "E2E_RUN_DIR must be set"
  echo "$E2E_RUN_DIR/bg/$name"
}

bg_start() {
  local name="${1:-}"
  [ -n "$name" ] || usage_error
  shift
  [ "${1:-}" = "--" ] || usage_error
  shift
  [ "$#" -gt 0 ] || usage_error

  local dir; dir="$(task_dir "$name")"
  [ ! -e "$dir" ] || die "task '$name' was already started"
  mkdir -p "$dir"
  : > "$dir/env"; : > "$dir/path"; : > "$dir/output"; : > "$dir/log"
  date +%s > "$dir/started"

  # The exit file is written last and atomically, so its presence means the
  # command finished and `finished` / the private files are complete.
  GITHUB_ENV="$dir/env" GITHUB_PATH="$dir/path" GITHUB_OUTPUT="$dir/output" \
    nohup bash -c '
      dir="$1"; shift
      set +e
      "$@"
      rc=$?
      date +%s > "$dir/finished"
      echo "$rc" > "$dir/exit.tmp"
      mv "$dir/exit.tmp" "$dir/exit"
    ' bg-task "$dir" "$@" >"$dir/log" 2>&1 </dev/null &
  echo $! > "$dir/pid"
  echo "[bg] $name: started (log: $dir/log)"
}

bg_wait() {
  local name="${1:-}"
  [ -n "$name" ] || usage_error
  local dir; dir="$(task_dir "$name")"
  [ -d "$dir" ] || die "unknown task '$name' (it was never started)"
  [ ! -e "$dir/joined" ] || die "task '$name' was already joined"
  : "${GITHUB_ENV:?GITHUB_ENV must be set to replay the task env}"
  : "${GITHUB_PATH:?GITHUB_PATH must be set to replay the task path}"
  : "${GITHUB_OUTPUT:?GITHUB_OUTPUT must be set to replay the task outputs}"

  local wait_began offset=0
  wait_began="$(date +%s)"

  # Print what the task has logged since the last call.
  stream_log() {
    local size
    size="$(wc -c < "$dir/log" | tr -d ' ')"
    if [ "$size" -gt "$offset" ]; then
      tail -c +$((offset + 1)) "$dir/log" | head -c $((size - offset))
      offset="$size"
    fi
  }

  while [ ! -f "$dir/exit" ]; do
    stream_log
    # Killed (OOM, job cancel) before it could record its exit code.
    if ! kill -0 "$(cat "$dir/pid")" 2>/dev/null && [ ! -f "$dir/exit" ]; then
      stream_log
      die "$name: died without recording an exit code"
    fi
    sleep 0.5
  done
  stream_log

  touch "$dir/joined"
  # Replayed even when the task failed: later always-run steps (diagnostics)
  # still need its PATH and env.
  cat "$dir/env" >> "$GITHUB_ENV"
  cat "$dir/path" >> "$GITHUB_PATH"
  cat "$dir/output" >> "$GITHUB_OUTPUT"

  local code started finished waited_until
  code="$(cat "$dir/exit")"
  started="$(cat "$dir/started")"
  finished="$(cat "$dir/finished")"
  waited_until="$(date +%s)"
  echo "[bg] $name: ran $((finished - started))s, waited $((waited_until - wait_began))s"
  [ "$code" = "0" ] || echo "[bg] $name: failed with exit code $code" >&2
  exit "$code"
}

case "${1:-}" in
  start) shift; bg_start "$@" ;;
  wait)  shift; bg_wait "$@" ;;
  *)     usage_error ;;
esac
