#!/usr/bin/env bash
# Relay connection WIRING — part of the CONNECTIONS phase (stage 5). Sourced by
# the orchestrator. This file does NOT install relays: the relay releases are
# stood up (static shape + signing Secret, no clprServices) earlier, in the
# components phase (components/relays-utils.lib.sh). Here we only OVERLAY the
# ClprService(s) each already-installed relay serves — serviceAddress +
# predefinedChannels (and discoverChannels where discovery is used) — onto
# the running release and roll it so the new config is picked up.
#
# The overlay is a `helm upgrade --reuse-values` that carries ONLY the
# clprServices values: it reuses the release's stored static shape (localNetworks,
# signing) and merges the services on top (the chart's ConfigMap re-renders, so a
# rollout restart is needed to reload). All connection ids / service addresses come
# from the environment, bridged from the generated.json state store by
# set-env-vars.sh / the per-topology setup-*.ts scripts.
#
# A connection's peerProofType is NOT set here: the relay resolves it from the
# connection's on-chain peer chainId via RelayConfig.DEFAULT_PEER_PROOF_TYPES
# (eip155:31337/31338 -> QBFT, hiero:localnet -> Hiero, ...), so no explicit mapping is needed for
# the topologies below. The commitment level is fixed at LATEST by the relay.
#
# Sourced (never executed); expects helpers.sh + set-env-vars.sh already sourced
# (NAMESPACE, RUN_LOGS_DIR, CLPR_EVM_ENDPOINT_DIR, timeouts, generated values).

# helm upgrade an already-installed relay release with ONLY a clprServices overlay
# (never its static shape). Args: <release> <helm service args/-f ...>.
_overlay_relay_connections() {
  local release="$1"; shift
  helm upgrade "$release" "$CLPR_EVM_ENDPOINT_DIR/../../deploy/endpoint/charts" --namespace "$NAMESPACE" --reuse-values "$@"
}

# Roll a relay deployment so a freshly-overlaid clprServices list is reloaded.
_roll_relay() {
  local deployment="$1"
  kubectl rollout restart "deployment/${deployment}" --namespace "$NAMESPACE"
  kubectl rollout status "deployment/${deployment}" --namespace "$NAMESPACE" --timeout="$RELAY_ROLLOUT_RESTART_TIMEOUT"
}

# Base relay connection: besu1 <-> hiero1 (peer proof Hiero). The base relay
# (clpr-relay) is already installed by the components phase.
# Args: <connection_id> [peer_proof_type=Hiero] [peer_chain_id] [extra_channel_id ...]
#
# Any trailing extra channel ids are appended to predefinedChannels. Discovery is on,
# so the relay serves every channel of its ClprService, as it must: the manifest
# lists every relay for every channel, and a relay that ignores a channel it is
# asked to sync answers empty, which the dialer counts as a success.
#
# Schema note: clpr-evm-endpoint chart 0.6.0 replaced the flat
# `connections[]` list with `clprServices[]` (connections grouped under their
# ClprService, listed in `predefinedChannels`) plus a top-level `peerProofTypes`
# map (peer CAIP-2 chainId -> proof type) that supersedes the old per-connection
# `peerProofType`. `commitmentLevel` is gone. The signing key is unchanged — the
# chart sources SIGNING_KEY_<serviceAddress> from the same global
# signing.existingSecret (clpr-relay-signing) under key `signingPrivateKeyHex`.
#
# The caller passes the peer chainId, and its proof type is set explicitly.
wire_base_relay_connection() {
  local connection_id="$1" peer_proof_type="${2:-Hiero}" peer_chain_id="${3:-}"
  shift $(( $# < 3 ? $# : 3 ))
  [ -n "${CLPR_SERVICE_ADDRESS:-}" ] || { echo "Error: CLPR_SERVICE_ADDRESS not set" >&2; return 1; }
  [ -n "$connection_id" ] || { echo "Error: base relay connection id empty" >&2; return 1; }

  echo "=== Step: Wire base CLPR relay connection ==="
  echo "=== Connection ID: ${connection_id} ==="
  local conn_values="$RUN_LOGS_DIR/clpr-relay-connections-values.yaml"
  mkdir -p "$(dirname "$conn_values")"
  cat > "$conn_values" <<EOF
clprServices:
  - serviceAddress: "${CLPR_SERVICE_ADDRESS}"
    localNetwork: local
    discoverChannels: true
    predefinedChannels:
      - "${connection_id}"
EOF
  local extra
  for extra in "$@"; do
    [ -n "$extra" ] || continue
    echo "=== Extra channel ID: ${extra} ==="
    echo "      - \"${extra}\"" >> "$conn_values"
  done
  if [ -n "$peer_chain_id" ]; then
    cat >> "$conn_values" <<EOF
peerProofTypes:
  "${peer_chain_id}": ${peer_proof_type}
EOF
  fi
  _overlay_relay_connections clpr-relay -f "$conn_values"
  _roll_relay clpr-relay-clpr-evm-endpoint

  # The roll above replaced the relay pod, which drops the gRPC port-forward the
  # components stage bound to the old pod (forward_base_relay_grpc). Its
  # supervisor auto-recovers once the new pod is Ready, but re-establish it here
  # explicitly so 127.0.0.1:9545 is back immediately when the tests start —
  # otherwise a peer that calls back to the relay's gRPC (the Hiero consensus
  # node) hits "Connection refused: /127.0.0.1:9545" and messages never get
  # delivered. start_port_forward retires the old supervisor first, so this
  # cleanly replaces it rather than fighting it.
  start_port_forward "clpr-relay gRPC" "deployment/clpr-relay-clpr-evm-endpoint" 9545 9545 "$NAMESPACE" \
    "$RUN_LOGS_DIR/relay-pf.log" /tmp/clpr-e2e-relay-pf.pid
}

# CLPR's base relay: the channels the run opens on besu1↔hiero1 (wired_channels, from
# CLPR_WIRING), main first.
wire_base_clpr_relay() {
  local ids
  ids="$(wired_channels besu1 hiero1 | awk '{ print $2 }')"
  # shellcheck disable=SC2046 # one word per channel id
  wire_base_relay_connection "$(printf '%s\n' "$ids" | head -n 1)" "Hiero" "${HIERO_CAIP_CHAIN_ID:-hiero:localnet}" \
    $(printf '%s\n' "$ids" | tail -n +2)
}

# A generated pair's relay (CLPR_WIRING's `relay` lines): one ClprService, its own chain's, serving
# every channel of it (discovery), the pair's listed first. Its peer's
# proof type is always set: the relay reads a peer it doesn't map (Hiero under an eip155 id, say) as QBFT.
# Args: <release> <service key> <peer chain id key> <peer proof type> <channel id key>...
wire_pair_relay() {
  local release="$1" service_key="$2" peer_chain_key="$3" peer_proof="$4" key values
  shift 4
  [ -n "${!service_key:-}" ] || { echo "Error: ${service_key} not set (${release})" >&2; return 1; }
  [ -n "${!peer_chain_key:-}" ] || { echo "Error: ${peer_chain_key} not set (${release})" >&2; return 1; }
  echo "=== Step: Wire ${release} ==="
  values="$RUN_LOGS_DIR/${release}-connections-values.yaml"
  mkdir -p "$(dirname "$values")"
  cat > "$values" <<EOF
clprServices:
  - serviceAddress: "${!service_key}"
    localNetwork: local
    discoverChannels: true
    predefinedChannels:
EOF
  for key in "$@"; do
    [ -n "${!key:-}" ] || { echo "Error: ${key} not set (${release})" >&2; return 1; }
    echo "      - \"${!key}\"" >> "$values"
  done
  cat >> "$values" <<EOF
peerProofTypes:
  "${!peer_chain_key}": ${peer_proof}
EOF
  _overlay_relay_connections "$release" -f "$values"
  _roll_relay "${release}-clpr-evm-endpoint"
}

# Besu1 <-> Besu2 relay connections (dual-EVM): overlay clprServices onto the
# already-installed besu2 single-chain relay and the besu1+besu2 multi-chain
# relay, for the channels the run opens on besu1↔besu2 (wired_channels, from
# CLPR_WIRING). Their ids come from connect besu1 besu2 via the generated store.
wire_dual_evm_relay_connections() {
  local channels name id single
  channels="$(wired_channels besu1 besu2)"
  if [ -z "${CLPR_SERVICE_BESU2_ADDRESS:-}" ] || [ -z "$channels" ]; then
    echo "Error: dual-EVM env not set (CLPR_SERVICE_BESU2_ADDRESS, or no recorded id for a besu1↔besu2 channel CLPR_WIRING names)." >&2
    return 1
  fi
  single="$(printf '%s\n' "$channels" | awk '$1 == "single-relay" { print $2 }')"
  echo "=== Step: Wire Besu<->Besu relay connections (dual-EVM) ==="

  # besu2 single-chain relay: one ClprService on the besu2 contract, with
  # discovery enabled, serving every channel but the single-relay one, which the
  # multi-chain relay serves on both sides.
  local besu2_values="$RUN_LOGS_DIR/relay-besu2-connections-values.yaml"
  mkdir -p "$(dirname "$besu2_values")"
  cat > "$besu2_values" <<EOF
clprServices:
  - serviceAddress: "${CLPR_SERVICE_BESU2_ADDRESS}"
    localNetwork: local
    discoverChannels: true
    predefinedChannels:
EOF
  while read -r name id; do
    if [ "$name" != "single-relay" ]; then echo "      - \"${id}\"" >> "$besu2_values"; fi
  done <<< "$channels"
  _overlay_relay_connections clpr-relay-besu2 -f "$besu2_values"
  _roll_relay clpr-relay-besu2-clpr-evm-endpoint

  # besu1+besu2 multi-chain relay: one ClprService per local network. The besu1
  # service enables discovery and serves every channel; the besu2 service exists
  # only for the single-relay channel, predefined-only. The profile's own
  # localNetworks are reused from the components-phase install.
  local conn_values="$RUN_LOGS_DIR/relay-besu-connections-values.yaml"
  mkdir -p "$(dirname "$conn_values")"
  cat > "$conn_values" <<EOF
clprServices:
  - serviceAddress: "${CLPR_SERVICE_ADDRESS}"
    localNetwork: besu1
    discoverChannels: true
    predefinedChannels:
EOF
  while read -r name id; do
    echo "      - \"${id}\"" >> "$conn_values"
  done <<< "$channels"
  if [ -n "$single" ]; then
    cat >> "$conn_values" <<EOF
  - serviceAddress: "${CLPR_SERVICE_BESU2_ADDRESS}"
    localNetwork: besu2
    predefinedChannels:
      - "${single}"
EOF
  fi
  # With discovery on, this relay also serves the channels besu1 has with hiero1 (every channel of its
  # ClprService), so it needs the peer's proof type too: an `eip155:` peer it doesn't map is read as its
  # own network's type (QBFT), and it then fails to parse every Hiero bundle sent to it.
  if [ -n "$(wired_channels besu1 hiero1)" ] && [ -n "${HIERO_CAIP_CHAIN_ID:-}" ]; then
    cat >> "$conn_values" <<EOF
peerProofTypes:
  "${HIERO_CAIP_CHAIN_ID}": Hiero
EOF
  fi
  _overlay_relay_connections clpr-relay-besu -f "$conn_values"
  _roll_relay clpr-relay-besu-clpr-evm-endpoint
}
