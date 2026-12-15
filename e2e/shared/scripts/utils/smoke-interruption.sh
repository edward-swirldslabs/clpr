#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
RUNNER_LIB="$ROOT_DIR/shared/scripts/lib/parallel-runner.sh"

if [ ! -f "$RUNNER_LIB" ]; then
  echo "Missing parallel runner: $RUNNER_LIB" >&2
  exit 1
fi

MARKER="clpr-int-smoke-$RANDOM-$$-$(date +%s)"
PID_FILE="/tmp/${MARKER}.pid"
rm -f "$PID_FILE"

# Build a deterministic smoke for interruption semantics:
# one task fails quickly, fail-fast cancels a long-running sibling, and no
# marker process remains alive afterward.
# shellcheck source=SCRIPTDIR/../lib/parallel-runner.sh
source "$RUNNER_LIB"
parallel_runner_init "interrupt-smoke" 4 "/tmp/clpr-interrupt-smoke-logs" 1
parallel_runner_add_task "boom" "" -- bash -lc "sleep 1; exit 3"
parallel_runner_add_task "slow" "" -- bash -lc "sleep 300 & child=\$!; echo \$child > '$PID_FILE'; wait \$child"

set +e
parallel_runner_run
rc=$?
set -e

if [ "$rc" -eq 0 ]; then
  echo "Smoke failed: expected non-zero from fail-fast cancellation." >&2
  exit 1
fi

sleep 0.5
if [ ! -f "$PID_FILE" ]; then
  echo "Smoke failed: missing child pid marker file ($PID_FILE)." >&2
  exit 1
fi

slow_pid="$(cat "$PID_FILE" 2>/dev/null || true)"
if [ -z "$slow_pid" ]; then
  echo "Smoke failed: child pid marker is empty." >&2
  exit 1
fi

if kill -0 "$slow_pid" 2>/dev/null; then
  echo "Smoke failed: cancelled child process is still running (pid=$slow_pid)." >&2
  kill -TERM "$slow_pid" 2>/dev/null || true
  exit 1
fi

rm -f "$PID_FILE"

echo "Interruption smoke passed: fail-fast cancelled sibling child tasks cleanly."
