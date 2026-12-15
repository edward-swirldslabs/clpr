#!/usr/bin/env bash
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SCRIPT_ROOT="$(cd "$HERE/.." && pwd)"

TASK_NAME="${1:-}"
if [ -z "$TASK_NAME" ]; then
  echo "usage: run-wire-relay-task.sh <base-clpr|dual-evm|pair <release> <service key> <peer chain id key> <peer proof type> <id key>...>" >&2
  exit 1
fi

# shellcheck source=SCRIPTDIR/../helpers/helpers.sh
source "$SCRIPT_ROOT/helpers/helpers.sh"
# shellcheck source=SCRIPTDIR/../helpers/set-env-vars.sh
source "$SCRIPT_ROOT/helpers/set-env-vars.sh" "${PRODUCT:-clpr}"
# shellcheck source=SCRIPTDIR/../connections/wire-relays.lib.sh
source "$SCRIPT_ROOT/connections/wire-relays.lib.sh"

case "$TASK_NAME" in
  base-clpr)
    wire_base_clpr_relay
    ;;
  dual-evm)
    wire_dual_evm_relay_connections
    ;;
  pair)
    # <release> <service key> <peer chain id key> <peer proof type> <channel id key>...
    wire_pair_relay "${@:2}"
    ;;
  *)
    echo "unknown relay wiring task: $TASK_NAME" >&2
    exit 1
    ;;
esac
