#!/usr/bin/env bash
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=SCRIPTDIR/../helpers/helpers.sh
source "$HERE/../helpers/helpers.sh"

PRODUCT="${PRODUCT:-clpr}"
TASK="${1:-}"
if [ -z "$TASK" ]; then
  echo "usage: run-component-task.sh <task>" >&2
  exit 1
fi

# shellcheck source=SCRIPTDIR/../helpers/set-env-vars.sh
source "$HERE/../helpers/set-env-vars.sh" "$PRODUCT"
# shellcheck source=SCRIPTDIR/relays-utils.lib.sh
source "$HERE/relays-utils.lib.sh"
# shellcheck source=SCRIPTDIR/hiero-components.lib.sh
source "$HERE/hiero-components.lib.sh"

case "$TASK" in
  install-base-relay)
    install_base_relay_release
    ;;
  forward-base-relay)
    forward_base_relay_grpc
    ;;
  install-besu2-relay)
    install_besu2_relay_release "${BESU2_CHAIN_ID:-31338}"
    ;;
  install-besu-multichain-relay)
    install_besu_multichain_relay_release "${BESU2_CHAIN_ID:-31338}"
    ;;
  install-pair-relay)
    # <release> <signing key var> <json-rpc url> <chain id> <proof type>
    install_pair_relay "${@:2}"
    ;;
  install-mirror-node)
    install_mirror_node
    ;;
  install-json-rpc-relay)
    install_json_rpc_relay
    ;;
  *)
    echo "unknown component task: $TASK" >&2
    exit 1
    ;;
esac
