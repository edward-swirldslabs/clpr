#!/usr/bin/env bash
# clpr-relay Helm INSTALL primitives — part of the COMPONENTS phase (stage 2).
#
# This file INSTALLS relay releases: each relay's static shape only — image,
# replica count, its own local-network identity, and its signing Secret — with
# an EMPTY connection list (`connections: []`, the chart default). A relay can be
# stood up before any connection exists; it simply idles until connections are
# added. The CONNECTIONS a relay serves are overlaid later, in the connections
# phase, by connections/wire-relays.lib.sh (helm upgrade --reuse-values) — that step
# does NOT install anything.
#
# Cross-stage data flow (per the pipeline's generated.json state store): the
# relay signing keys this file provisions (RELAY_SIGNING_KEY_HEX for the base
# relay, RELAY_BESU_SIGNING_KEY_HEX and RELAY_BESU2_SIGNING_KEY_HEX for the
# dual-EVM relays, and the key var a generated pair's wiring line names) are written to the store here, so the init/connections-phase scripts read back the SAME key the
# pod was installed with (they fund + register that key's endpoint on-chain).
# Every relay signs with its OWN key, never the deployer: the dual-EVM tests sign
# as the deployer, and a relay sharing that EOA would race the test harness on the
# account nonce (two independent nonce authorities → stuck txs, close never lands).
#
# Sourced (never executed); expects helpers.sh + set-env-vars.sh already sourced
# (NAMESPACE, RUN_LOGS_DIR, CLPR_EVM_ENDPOINT_DIR, STATE_FILE, timeouts).

set -euo pipefail
# Guard clause to prevent multiple sourcing
[[ -n "${_GUARD_RELAYS_UTILS_LIB_SOURCED:-}" ]] && echo "relays-utils.lib.sh already sourced." && return 0
_GUARD_RELAYS_UTILS_LIB_SOURCED=1

# Create/update the k8s Secret holding a relay's signing private key.
create_relay_signing_secret() {
  local secret_name="$1" key_hex="$2"
  kubectl create secret generic "$secret_name" --namespace "$NAMESPACE" \
    --from-literal=signingPrivateKeyHex="${key_hex}" \
    --dry-run=client -o yaml | kubectl apply -f -
}

# Ensure a relay signing private key exists in the generated state store (and is
# exported). Precedence: an already-set env value (e.g. from .env) > a value from
# a prior stage in the store > <default> > a freshly generated random 32-byte
# secp256k1 key. Generating once and persisting keeps the key stable for the run
# so the connections-phase endpoint registration reads back the SAME key this
# relay pod is installed with. Args: <STATE_VAR_NAME> [default_hex].
ensure_relay_signing_key() {
  local var="$1" default="${2:-}"
  # Split from the declaration above: in a single `local`, all words are
  # expanded before any assignment takes effect, so `${!var}` would resolve
  # against an empty name — silently on bash 3.2 (macOS), but a hard
  # "invalid indirect expansion" error on bash 5.x (the Linux runner).
  local current="${!var:-}"
  [ -n "$current" ] || current="$(state_get "$STATE_FILE" ".values.${var}")"
  [ -n "$current" ] || current="$default"
  [ -n "$current" ] || current="0x$(openssl rand -hex 32)"
  state_set_value "$STATE_FILE" "$var" "$current"
}

# install_relay_release <release> <wait_mode: poll|helm-wait> <helm args...>
#
# Bare `helm upgrade --install` for a clpr-relay release from
# $CLPR_EVM_ENDPOINT_DIR/../../deploy/endpoint/charts, plus rollout wait:
#   poll:      settle-sleep + `kubectl rollout status` on
#              deployment/<release>-clpr-evm-endpoint (RELAY_ROLLOUT_TIMEOUT).
#   helm-wait: the caller already passed --wait/--timeout, so helm itself
#              blocks until ready; no extra polling here.
install_relay_release() {
  local release="$1" wait_mode="$2"; shift 2
  # Hiero advertises its HAPI TLS port with a self-signed certificate: dial TLS where the peer
  # speaks it, accepting that certificate by its hash. Without hiero1 there is no hash to pin.
  local tls=() hiero_cert_hash
  hiero_cert_hash="$(state_get "$STATE_FILE" '.values.HIERO_NODE_CERT_HASH' 2>/dev/null || true)"
  if [ -n "$hiero_cert_hash" ] && [ "$hiero_cert_hash" != null ]; then
    tls=(--set grpc.clientTls.mode=auto --set-string "grpc.clientTls.pinnedCertificateHashes[0]=$hiero_cert_hash")
  fi
  helm upgrade --install "$release" "$CLPR_EVM_ENDPOINT_DIR/../../deploy/endpoint/charts" --namespace "$NAMESPACE" ${tls[@]+"${tls[@]}"} "$@"
  if [ "$wait_mode" = "poll" ]; then
    sleep "$RELAY_ROLLOUT_SETTLE_SEC"
    kubectl rollout status "deployment/${release}-clpr-evm-endpoint" --namespace "$NAMESPACE" --timeout="$RELAY_ROLLOUT_TIMEOUT"
  fi
}

# ── Fee settings for relays that submit to the local Besu chains ─────────────
#
# Every relay install below writes `localNetworks` itself, either with --set on an indexed
# element or as a list in a values file. Helm replaces a list wholesale, so the
# clpr-evm-endpoint chart's own fee settings for its default `localNetworks[0]`
# (maxGasPriceCap 20 gwei, gasPriorityFee 1 gwei, gasBufferMultiplier 1.2) never reach the
# relay unless they are passed again. Without them RelayConfigLoader falls back to no
# maxFeePerGas cap and a 2 gwei tip. Local Besu runs --min-gas-price=0 with a base fee of a
# few wei, so the tip is nearly the whole cost of every bundle, and a relay's sender is funded
# once, at init.
#
# The tip is small but must stay positive: the relay re-prices a stuck transaction by
# multiplying its fees by 5/4, and a zero tip never rises.
LOCAL_BESU_RELAY_MAX_GAS_PRICE_CAP="20000000000"  # 20 gwei, the chart's default
LOCAL_BESU_RELAY_GAS_PRIORITY_FEE="1000000"       # 0.001 gwei
LOCAL_BESU_RELAY_GAS_BUFFER_MULTIPLIER="1.2"      # the chart's default

# ── Named relay release profiles (static shape, no connections) ───────────────
# Each installs one relay instance's fixed shape: which image, how many replicas,
# which local network(s) it serves. Connections are added later by wire-relays.lib.sh.

# Base relay release: besu1, QBFT, local id "local".
#
# qbft.maxMessagesPerBundle is set explicitly because RelayConfigLoader defaults it to
# 10, and leaving it unset means the ConfigMap carries no `qbft:` block at all.
# QbftBundleConstructor truncates the bundle to that cap, but buildQueueMetadata still
# reports the connection's FULL nextMessageId, so a receiving node that infers
#   peerAckedMessageId = metadata.nextMessageId() - messages.size() - 1
# overshoots its own receivedMessageId and rejects every later bundle. Once the unacked
# backlog passes 10 the connection wedges permanently: acked frozen, pending climbing,
# and the relay resubmitting forever. A cap of 1000 makes truncation unreachable.
#
# The other QBFT relay releases below are left at the default: no scenario drives them
# hard enough to reach the cap.
install_base_relay_release() {
  ensure_relay_signing_key RELAY_SIGNING_KEY_HEX
  create_relay_signing_secret clpr-relay-signing "${RELAY_SIGNING_KEY_HEX}"
  install_relay_release clpr-relay poll \
    --set replicaCount=1 \
    --set image.registry="" \
    --set image.repository="clpr-relay" \
    --set image.tag="latest" \
    --set image.pullPolicy=Never \
    --set signing.existingSecret=clpr-relay-signing \
    --set-string "localNetworks[0].id=local" \
    --set "localNetworks[0].proofType=QBFT" \
    --set-string "localNetworks[0].evm.jsonRpcUrl=http://besu-rpc:8545" \
    --set "localNetworks[0].evm.chainId=31337" \
    --set-string "localNetworks[0].evm.maxGasPriceCap=${LOCAL_BESU_RELAY_MAX_GAS_PRICE_CAP}" \
    --set-string "localNetworks[0].evm.gasPriorityFee=${LOCAL_BESU_RELAY_GAS_PRIORITY_FEE}" \
    --set-string "localNetworks[0].evm.gasBufferMultiplier=${LOCAL_BESU_RELAY_GAS_BUFFER_MULTIPLIER}" \
    --set "localNetworks[0].qbft.maxMessagesPerBundle=1000"
}

# Port-forward the base relay's gRPC (9545) to the host — required for any peer
# (a Hiero node) that calls back to the relay at 127.0.0.1:9545.
forward_base_relay_grpc() {
  start_port_forward "clpr-relay gRPC" "deployment/clpr-relay-clpr-evm-endpoint" 9545 9545 "$NAMESPACE" \
    "$RUN_LOGS_DIR/relay-pf.log" /tmp/clpr-e2e-relay-pf.pid
}

# Besu2 single-chain relay release. Signs with its OWN dedicated key (not the
# deployer) so it never races the deployer-signed test harness on the besu2 nonce;
# init-core besu2 funds + registers this key as an endpoint on besu2.
install_besu2_relay_release() {
  local besu2_chain_id="$1"
  ensure_relay_signing_key RELAY_BESU2_SIGNING_KEY_HEX
  create_relay_signing_secret clpr-relay-besu2-signing "${RELAY_BESU2_SIGNING_KEY_HEX}"
  install_relay_release clpr-relay-besu2 poll \
    --set replicaCount=1 \
    --set image.registry="" \
    --set image.repository="clpr-relay" \
    --set image.tag="latest" \
    --set image.pullPolicy=Never \
    --set signing.existingSecret=clpr-relay-besu2-signing \
    --set-string "localNetworks[0].id=local" \
    --set "localNetworks[0].proofType=QBFT" \
    --set-string "localNetworks[0].evm.jsonRpcUrl=http://besu2-rpc:8545" \
    --set "localNetworks[0].evm.chainId=${besu2_chain_id}" \
    --set-string "localNetworks[0].evm.maxGasPriceCap=${LOCAL_BESU_RELAY_MAX_GAS_PRICE_CAP}" \
    --set-string "localNetworks[0].evm.gasPriorityFee=${LOCAL_BESU_RELAY_GAS_PRIORITY_FEE}" \
    --set-string "localNetworks[0].evm.gasBufferMultiplier=${LOCAL_BESU_RELAY_GAS_BUFFER_MULTIPLIER}"
}

# A relay of its own for one EVM side of a generated CLPR pair (CLPR_WIRING's `relay` lines,
# clpr/lib/wiring/run.ts): one local network, which it submits the peer's bundles to, a signing key
# of its own, and the base relay's fee settings and bundle cap. An EthereumPOS network also needs its
# beacon API, which shared/charts/eth serves on the JSON-RPC's Service, at port 5052.
# Args: <release> <signing key var> <json-rpc url> <chain id> <proof type> [<QBFT hop cap>].
# A QBFTContractMode network's hop cap goes to its qbftContractMode block, QBFT's to its qbft block.
install_pair_relay() {
  local release="$1" key_var="$2" rpc_url="$3" chain_id="$4" proof_type="$5" hop_cap="${6:-}"
  ensure_relay_signing_key "$key_var"
  create_relay_signing_secret "${release}-signing" "${!key_var}"
  local cap=()
  [ "$proof_type" = QBFT ] && cap=(--set "localNetworks[0].qbft.maxMessagesPerBundle=1000")
  # The network's relayHopCap (catalog/networks.ts): an older relay ignores it.
  [ "$proof_type" = QBFT ] && [ -n "$hop_cap" ] && cap+=(--set "localNetworks[0].qbft.maxHopsPerBundle=${hop_cap}")
  # A contract-mode QBFT network: the relay proves its set from the validator contract's address[] at slot 0
  # (VALIDATOR_CONTRACT_ADDRESS and VALIDATORS_SLOT, shared/lib/qbft-validator-contract.ts).
  if [ "$proof_type" = QBFTContractMode ]; then
    cap=(--set-string "localNetworks[0].qbftContractMode.validatorContractAddress=0x0000000000000000000000000000000000007777"
      --set-string "localNetworks[0].qbftContractMode.arraySlotHex=0x0"
      --set "localNetworks[0].qbftContractMode.maxMessagesPerBundle=1000")
    [ -n "$hop_cap" ] && cap+=(--set "localNetworks[0].qbftContractMode.maxHopsPerBundle=${hop_cap}")
  fi
  [ "$proof_type" = EthereumPOS ] && cap=(--set-string "localNetworks[0].beacon.beaconApiUrl=${rpc_url%:*}:5052")
  install_relay_release "$release" poll \
    --set replicaCount=1 \
    --set image.registry="" \
    --set image.repository="clpr-relay" \
    --set image.tag="latest" \
    --set image.pullPolicy=Never \
    --set signing.existingSecret="${release}-signing" \
    --set-string "localNetworks[0].id=local" \
    --set "localNetworks[0].proofType=${proof_type}" \
    --set-string "localNetworks[0].evm.jsonRpcUrl=${rpc_url}" \
    --set "localNetworks[0].evm.chainId=${chain_id}" \
    --set-string "localNetworks[0].evm.maxGasPriceCap=${LOCAL_BESU_RELAY_MAX_GAS_PRICE_CAP}" \
    --set-string "localNetworks[0].evm.gasPriorityFee=${LOCAL_BESU_RELAY_GAS_PRIORITY_FEE}" \
    --set-string "localNetworks[0].evm.gasBufferMultiplier=${LOCAL_BESU_RELAY_GAS_BUFFER_MULTIPLIER}" \
    ${cap[@]+"${cap[@]}"}
}

# Besu multi-chain relay release (besu1+besu2 local networks in one relay). Signs
# with its OWN dedicated key (not the deployer) — see install_besu2_relay_release
# for why; init-core funds + registers this key as an endpoint on besu1
# AND besu2 (it may submit on either chain). Installed with no connections; the
# connections overlay is a separate `-f` applied by wire-relays.lib.sh.
install_besu_multichain_relay_release() {
  local besu2_chain_id="$1"
  ensure_relay_signing_key RELAY_BESU_SIGNING_KEY_HEX
  create_relay_signing_secret clpr-relay-besu-signing "${RELAY_BESU_SIGNING_KEY_HEX}"
  local base_values="$RUN_LOGS_DIR/relay-besu-base-values.yaml"
  mkdir -p "$(dirname "$base_values")"
  cat > "$base_values" <<EOF
replicaCount: 1
image:
  registry: ""
  repository: clpr-relay
  tag: latest
  pullPolicy: Never
signing:
  existingSecret: clpr-relay-besu-signing
grpc:
  port: 9545
localNetworks:
  - id: besu1
    proofType: QBFT
    evm:
      jsonRpcUrl: "http://besu-rpc:8545"
      chainId: 31337
      maxGasPriceCap: "${LOCAL_BESU_RELAY_MAX_GAS_PRICE_CAP}"
      gasPriorityFee: "${LOCAL_BESU_RELAY_GAS_PRIORITY_FEE}"
      gasBufferMultiplier: "${LOCAL_BESU_RELAY_GAS_BUFFER_MULTIPLIER}"
  - id: besu2
    proofType: QBFT
    evm:
      jsonRpcUrl: "http://besu2-rpc:8545"
      chainId: ${besu2_chain_id}
      maxGasPriceCap: "${LOCAL_BESU_RELAY_MAX_GAS_PRICE_CAP}"
      gasPriorityFee: "${LOCAL_BESU_RELAY_GAS_PRIORITY_FEE}"
      gasBufferMultiplier: "${LOCAL_BESU_RELAY_GAS_BUFFER_MULTIPLIER}"
EOF
  install_relay_release clpr-relay-besu poll -f "$base_values"
}
