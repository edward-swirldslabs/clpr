#!/usr/bin/env bash
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SCRIPT_ROOT="$(cd "$HERE/.." && pwd)"

PRODUCT_ARG="${1:-}"
if [ -z "$PRODUCT_ARG" ]; then
  echo "usage: run-stage-task.sh <product> -- <command> [args...]" >&2
  exit 1
fi
shift

if [ "$#" -eq 0 ] || [ "$1" != "--" ]; then
  echo "run-stage-task.sh: expected '--' before command" >&2
  exit 1
fi
shift

# shellcheck source=SCRIPTDIR/../helpers/helpers.sh
source "$SCRIPT_ROOT/helpers/helpers.sh"
# shellcheck source=SCRIPTDIR/../helpers/set-env-vars.sh
source "$SCRIPT_ROOT/helpers/set-env-vars.sh" "$PRODUCT_ARG"

cd "$PROJECT_DIR"
exec "$@"
