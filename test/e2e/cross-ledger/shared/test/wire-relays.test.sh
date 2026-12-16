#!/usr/bin/env bash
# Self-contained test suite for the relay overlays in shared/scripts/connections/: which channels
# each relay serves for the channels the run opens (CLPR_WIRING). helm, kubectl and the port-forward are
# replaced by recorders, so nothing touches a cluster; the test reads the values files they are handed.
#
# Usage:
#   bash shared/test/wire-relays.test.sh
set -uo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"

PASS=0; FAIL=0
ok()  { echo "  ✅  $1"; PASS=$((PASS+1)); }
bad() { echo "  ❌  $1"; shift; for l in "$@"; do echo "     $l"; done; FAIL=$((FAIL+1)); }
assert_eq() { [ "$2" = "$3" ] && ok "$1" || bad "$1" "got:" "$2" "want:" "$3"; }

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

# overlay <CLPR_WIRING> <command...>: run the command with the relay library sourced and the cluster
# stubbed, then print each relay it overlaid, followed by the values file it passed.
overlay() {
  local wiring="$1"; shift
  (
    # shellcheck source=SCRIPTDIR/../scripts/helpers/helpers.sh
    source "$REPO_ROOT/shared/scripts/helpers/helpers.sh"
    # shellcheck source=SCRIPTDIR/../scripts/connections/wire-relays.lib.sh
    source "$REPO_ROOT/shared/scripts/connections/wire-relays.lib.sh"
    RUN_LOGS_DIR="$tmp/$RANDOM" NAMESPACE=default CLPR_EVM_ENDPOINT_DIR=/charts
    CLPR_WIRING="$wiring"
    CLPR_SERVICE_ADDRESS=0xS1 CLPR_SERVICE_BESU2_ADDRESS=0xS2 HIERO_CAIP_CHAIN_ID=hiero:localnet
    CONNECTION_ID=0xMAIN BESU_HIERO_CLOSE_FROM_HIERO_CHANNEL_ID=0xCH BESU_HIERO_CLOSE_FROM_BESU_CHANNEL_ID=0xCB
    BESU_BESU2_CONNECTION_ID=0xBB BESU_BESU2_SINGLE_CONNECTION_ID=0xSINGLE BESU_BESU2_LIFECYCLE_CONNECTION_ID=0xLC
    helm() { local release="$2"; shift 2; echo "== $release"; while [ $# -gt 0 ]; do [ "$1" = -f ] && cat "$2"; shift; done; }
    kubectl() { :; }
    start_port_forward() { :; }
    "$@"
  ) 2>&1 | grep -v '^==='
}

wiring_besu_besu() { echo "pair besu1 besu2 main=BESU_BESU2_CONNECTION_ID${1:+,$1}"; }

echo "── besu1↔besu2 ──"
assert_eq "without single-relay: both relays serve every channel, and the multi-chain relay has no besu2 service" \
  "$(overlay "$(wiring_besu_besu lifecycle=BESU_BESU2_LIFECYCLE_CONNECTION_ID)" wire_dual_evm_relay_connections)" \
  '== clpr-relay-besu2
clprServices:
  - serviceAddress: "0xS2"
    localNetwork: local
    discoverChannels: true
    predefinedChannels:
      - "0xBB"
      - "0xLC"
== clpr-relay-besu
clprServices:
  - serviceAddress: "0xS1"
    localNetwork: besu1
    discoverChannels: true
    predefinedChannels:
      - "0xBB"
      - "0xLC"'

assert_eq "with single-relay: the multi-chain relay serves it on both sides, besu2's own relay doesn't" \
  "$(overlay "$(wiring_besu_besu single-relay=BESU_BESU2_SINGLE_CONNECTION_ID)" wire_dual_evm_relay_connections)" \
  '== clpr-relay-besu2
clprServices:
  - serviceAddress: "0xS2"
    localNetwork: local
    discoverChannels: true
    predefinedChannels:
      - "0xBB"
== clpr-relay-besu
clprServices:
  - serviceAddress: "0xS1"
    localNetwork: besu1
    discoverChannels: true
    predefinedChannels:
      - "0xBB"
      - "0xSINGLE"
  - serviceAddress: "0xS2"
    localNetwork: besu2
    predefinedChannels:
      - "0xSINGLE"'

assert_eq "a channel the run doesn't open is never served, even with its id still recorded" \
  "$(overlay "$(wiring_besu_besu)" wire_dual_evm_relay_connections | grep -c '0xSINGLE\|0xLC')" \
  "0"

assert_eq "the multi-chain relay maps the Hiero peer when the run also opens besu1↔hiero1, so it parses what it is sent" \
  "$(overlay "$(wiring_besu_besu)"$'\n'"pair besu1 hiero1 main=CONNECTION_ID" wire_dual_evm_relay_connections | sed -n '/^== clpr-relay-besu$/,$p' | tail -2)" \
  'peerProofTypes:
  "hiero:localnet": Hiero'

assert_eq "without besu1↔hiero1 the multi-chain relay maps no peer" \
  "$(overlay "$(wiring_besu_besu)" wire_dual_evm_relay_connections | grep -c peerProofTypes)" \
  "0"

echo "── besu1↔hiero1 ──"
assert_eq "the base relay serves main, then each other channel the run opens" \
  "$(overlay "pair besu1 hiero1 main=CONNECTION_ID,close-from-hiero=BESU_HIERO_CLOSE_FROM_HIERO_CHANNEL_ID" wire_base_clpr_relay)" \
  '== clpr-relay
clprServices:
  - serviceAddress: "0xS1"
    localNetwork: local
    discoverChannels: true
    predefinedChannels:
      - "0xMAIN"
      - "0xCH"
peerProofTypes:
  "hiero:localnet": Hiero'

grep -qx '    wire_base_clpr_relay' "$REPO_ROOT/shared/scripts/connections/run-wire-relay-task.sh" \
  && ok "run-wire-relay-task.sh's base-clpr task is wire_base_clpr_relay" \
  || bad "run-wire-relay-task.sh's base-clpr task is wire_base_clpr_relay"

echo "── a generated pair's relay ──"
assert_eq "serves its own chain's service and every channel of it (the pair's listed first), reading its peer by the peer's proof" \
  "$(overlay "" wire_pair_relay clpr-relay-besu2-hiero1 CLPR_SERVICE_BESU2_ADDRESS HIERO_CAIP_CHAIN_ID Hiero BESU_BESU2_CONNECTION_ID BESU_BESU2_LIFECYCLE_CONNECTION_ID)" \
  '== clpr-relay-besu2-hiero1
clprServices:
  - serviceAddress: "0xS2"
    localNetwork: local
    discoverChannels: true
    predefinedChannels:
      - "0xBB"
      - "0xLC"
peerProofTypes:
  "hiero:localnet": Hiero'
assert_eq "refuses a channel whose id isn't recorded" \
  "$(overlay "" wire_pair_relay clpr-relay-besu2-hiero1 CLPR_SERVICE_BESU2_ADDRESS HIERO_CAIP_CHAIN_ID Hiero MISSING_CONNECTION_ID; echo "exit $?")" \
  "Error: MISSING_CONNECTION_ID not set (clpr-relay-besu2-hiero1)
exit 1"
assert_eq "refuses a peer whose chain ID isn't recorded" \
  "$(overlay "" wire_pair_relay clpr-relay-besu2-hiero1 CLPR_SERVICE_BESU2_ADDRESS MISSING_CAIP_CHAIN_ID Hiero BESU_BESU2_CONNECTION_ID; echo "exit $?")" \
  "Error: MISSING_CAIP_CHAIN_ID not set (clpr-relay-besu2-hiero1)
exit 1"

echo ""
echo "Passed: $PASS  Failed: $FAIL"
[ "$FAIL" -eq 0 ]
