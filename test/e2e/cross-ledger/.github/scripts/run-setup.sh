#!/usr/bin/env bash
# Runs scripts/setup.sh under instrumentation and writes machine-readable
# step records to $E2E_RUN_DIR/steps.jsonl. Used by the e2e-report workflow.
#
# Why this exists: setup.sh prints human-readable `=== Step N: <name> ===`
# markers but exits on the first failure with no per-step metadata. We tee
# its output, parse the markers, and time each step. The report generator
# then renders these as a status table with clickable log excerpts.
#
# Inputs (env):
#   E2E_RUN_DIR   directory to write artifacts into (default: ./.e2e-run)
#   PROJECT_DIR   clpr-e2e checkout root (defaults to script's grandparent)
#   SETUP_STAGE   per-stage mode: "prereqs" or one pipeline stage; empty runs
#                 the whole setup in one invocation
#   E2E_JOIN_BG_TASK  a bg-task.sh task this stage depends on: it is joined
#                 first, inside this run, so that its failure is recorded as this
#                 stage's failure (setup.status, steps.jsonl)
#   GITHUB_OUTPUT when set, receives exit_code=<setup exit code>
#
# Output files:
#   $E2E_RUN_DIR/setup.log        full setup.sh stdout+stderr
#   $E2E_RUN_DIR/steps.jsonl      one JSON object per step
#   $E2E_RUN_DIR/setup.status     overall exit code ("0" or nonzero)
#   $E2E_RUN_DIR/setup-<stage>.log  per-stage mode only: this stage's output

set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_DIR="${PROJECT_DIR:-$(cd "$SCRIPT_DIR/../.." && pwd)}"
E2E_RUN_DIR="${E2E_RUN_DIR:-$PROJECT_DIR/.e2e-run}"

mkdir -p "$E2E_RUN_DIR"
# Pessimistic until setup finishes: a step killed mid-run (timeout, cancel)
# must not leave the previous stage's "0" behind for the report to read.
echo 1 > "$E2E_RUN_DIR/setup.status"
SETUP_LOG="$E2E_RUN_DIR/setup.log"
STEPS_JSONL="$E2E_RUN_DIR/steps.jsonl"
# Truncate the accumulation files on the first per-workflow invocation:
# - single-invocation mode (SETUP_STAGE empty): always
# - per-stage mode: only for the "prereqs" step (which runs first)
if [[ -z "${SETUP_STAGE:-}" || "${SETUP_STAGE:-}" == "prereqs" ]]; then
  : > "$SETUP_LOG"
  : > "$STEPS_JSONL"
fi

# In per-stage mode each invocation writes to its own stage log so the Python
# parser reads only new lines. The stage log is appended to setup.log afterward
# so collect-diagnostics.sh sees the full run log.
if [[ -n "${SETUP_STAGE:-}" ]]; then
  STAGE_LOG="$E2E_RUN_DIR/setup-${SETUP_STAGE}.log"
  : > "$STAGE_LOG"
else
  STAGE_LOG="$SETUP_LOG"
fi

# Records the stage's outcome for the report and exits with it.
finish_stage() {
  local setup_exit="${1:-1}" line_offset=0
  echo "$setup_exit" > "$E2E_RUN_DIR/setup.status"
  if [[ -n "${GITHUB_OUTPUT:-}" ]]; then
    echo "exit_code=$setup_exit" >> "$GITHUB_OUTPUT"
  fi
  if [[ -n "${SETUP_STAGE:-}" ]]; then
    # Lines already in setup.log, so this stage's step records point into it.
    line_offset=$(wc -l < "$SETUP_LOG")
    # Append the stage log to setup.log so collect-diagnostics.sh sees the full run.
    cat "$STAGE_LOG" >> "$SETUP_LOG"
  fi
  # Parse the step markers into steps.jsonl (see parse-setup-steps.py).
  python3 "$SCRIPT_DIR/parse-setup-steps.py" "$STAGE_LOG" "$STEPS_JSONL" "$setup_exit" "$line_offset"
  exit "$setup_exit"
}

# Join the background task this stage needs. Its output joins the stage log (the
# report and the step parser read it there) and the "Step" marker makes a failed
# join the stage's failing step. Setup itself doesn't start when the join fails.
if [[ -n "${E2E_JOIN_BG_TASK:-}" ]]; then
  join_exit=0
  {
    echo "=== Step: Join background task ${E2E_JOIN_BG_TASK} ==="
    bash "$SCRIPT_DIR/bg-task.sh" wait "$E2E_JOIN_BG_TASK"
  } 2>&1 | tee -a "$STAGE_LOG"
  join_exit=${PIPESTATUS[0]}
  [[ "$join_exit" -eq 0 ]] || finish_stage "$join_exit"
fi
# What the console has already shown: the mirror below starts after it.
STAGE_LOG_SHOWN_LINES=$(wc -l < "$STAGE_LOG")

# Run setup.sh with its merged output redirected straight to a regular file
# (not a pipe). We don't use `set -e` here because we want to keep parsing
# markers even after setup exits nonzero.
#
# Why a file and not `... | tee`: setup.sh spawns long-lived background
# processes (port-forwards, relays) that inherit this
# wrapper's descriptors. A pipe stays open until EVERY descendant holding its
# write end exits, so a single leaked child kept `tee` — and therefore this
# script — blocked indefinitely after setup.sh had already failed, until the
# job timeout or a manual cancel. A regular-file descriptor held open by a
# leaked child never blocks a reader, so redirecting to the file and `wait`ing
# only on the direct child makes a failed run fail fast regardless of what
# setup.sh leaves running.
# Product + scenario selection come from the workflow. Setup only (tests run in
# a later workflow step via run-<product>-tests.sh).
E2E_PRODUCT="${E2E_PRODUCT:-clpr}"
if [[ "${SETUP_STAGE:-}" == "prereqs" ]]; then
  # Prereqs-only: run the shared preamble script directly, not setup-scenarios.sh.
  (
    cd "$PROJECT_DIR" && PRODUCT="$E2E_PRODUCT" exec bash shared/scripts/setup-prereqs.sh
  ) </dev/null >>"$STAGE_LOG" 2>&1 &
else
  STAGE_ARGS=()
  # Per-stage: run only this stage and skip the preamble (prereqs step already
  # handled it). --pipeline-start tells each stage the whole run started at
  # networks, so stage 1 still hoists the stage 2/3 builds.
  [[ -n "${SETUP_STAGE:-}" ]] && STAGE_ARGS=(--pipeline-start networks --start-at "$SETUP_STAGE" --stop-after "$SETUP_STAGE" --skip-preamble)
  (
    cd "$PROJECT_DIR" && exec bash "${E2E_PRODUCT}/scripts/setup-scenarios.sh" \
      ${E2E_SCENARIOS:+--scenarios "$E2E_SCENARIOS"} ${STAGE_ARGS[@]+"${STAGE_ARGS[@]}"} --no-run-tests
  ) </dev/null >>"$STAGE_LOG" 2>&1 &
fi
SETUP_PID=$!

# Mirror the log to the console so the workflow still shows live progress.
# `--pid` makes tail self-terminate once setup.sh exits, after printing what is
# left; we kill it below only if it hasn't (a platform's tail without --pid).
tail -n +$((STAGE_LOG_SHOWN_LINES + 1)) -f "$STAGE_LOG" --pid="$SETUP_PID" 2>/dev/null &
TAIL_PID=$!

# `wait` returns setup.sh's real exit status and only ever waits for this one
# direct child — leaked grandchildren are irrelevant, so this never hangs.
wait "$SETUP_PID"
SETUP_EXIT=$?
# Killing tail at once would drop the output of a setup that ends faster than
# tail starts, and the last lines of any other.
for _ in $(seq 20); do
  kill -0 "$TAIL_PID" 2>/dev/null || break
  sleep 0.25
done
kill "$TAIL_PID" 2>/dev/null || true

finish_stage "${SETUP_EXIT:-1}"
