#!/usr/bin/env bash
#
# timeouts.sh — single source of truth for every timeout / sleep / poll
# interval the bash stage scripts use. Sourced by helpers.sh, so every script
# that sources helpers.sh picks these up automatically. Every value stays
# overridable via its env var — this file only fixes the *defaults*.

set -euo pipefail
# Guard clause to prevent multiple sourcing
[[ -n "${_GUARD_TIMEOUTS_SOURCED:-}" ]] && echo "timeouts.sh already sourced." && return 0
_GUARD_TIMEOUTS_SOURCED=1

# ── Helm chart install readiness (create-network-besu) ──────────────────────
HELM_WAIT_TIMEOUT="${HELM_WAIT_TIMEOUT:-300s}"
HELM_WAIT_RETRY_TIMEOUT="${HELM_WAIT_RETRY_TIMEOUT:-600s}"

# ── Ethereum devnet (eth1) readiness ────────────────────────────────────────
# Pod start: the genesis init container (genesis + keystores) and geth init.
ETH_WAIT_TIMEOUT="${ETH_WAIT_TIMEOUT:-600s}"
# First Gloas block: genesis is startupMarginSec (60 s) after the genesis init container, then Gloas at epoch 1.
ETH_FIRST_BLOCK_TIMEOUT_SEC="${ETH_FIRST_BLOCK_TIMEOUT_SEC:-300}"

# ── Besu / besu2 block-production poll ──────────────────────────────────────
BESU_BLOCK_POLL_INTERVAL_SEC="${BESU_BLOCK_POLL_INTERVAL_SEC:-2}"
BESU_BLOCK_POLL_MAX_ATTEMPTS="${BESU_BLOCK_POLL_MAX_ATTEMPTS:-150}"

# ── Relay Helm deploy settle-before-rollout-status ──────────────────────────
RELAY_ROLLOUT_SETTLE_SEC="${RELAY_ROLLOUT_SETTLE_SEC:-3}"
RELAY_ROLLOUT_TIMEOUT="${RELAY_ROLLOUT_TIMEOUT:-300s}"
RELAY_ROLLOUT_RESTART_TIMEOUT="${RELAY_ROLLOUT_RESTART_TIMEOUT:-120s}"

# ── kubectl port-forward settle (helpers.sh start_port_forward) ─────────────
PORT_FORWARD_SETTLE_SEC="${PORT_FORWARD_SETTLE_SEC:-3}"
# Delay before the port-forward supervisor relaunches kubectl after it exits
# (pod roll, idle drop, error). Short enough to reconnect quickly once the new
# pod is Ready, long enough to avoid a tight respawn loop on a persistent error.
PORT_FORWARD_RESTART_SEC="${PORT_FORWARD_RESTART_SEC:-2}"

# ── Solo Hiero bring-up (create-network-hiero) ──────────────────────────────
HIERO_NODE_READY_TIMEOUT="${HIERO_NODE_READY_TIMEOUT:-300s}"
HIERO_MIRROR_REST_READY_TIMEOUT="${HIERO_MIRROR_REST_READY_TIMEOUT:-300s}"
HIERO_RELAY_READY_TIMEOUT="${HIERO_RELAY_READY_TIMEOUT:-180s}"
HIERO_MINIO_ROLLOUT_TIMEOUT="${HIERO_MINIO_ROLLOUT_TIMEOUT:-60s}"
HIERO_MIRROR_DATA_POLL_INTERVAL_SEC="${HIERO_MIRROR_DATA_POLL_INTERVAL_SEC:-2}"
HIERO_MIRROR_DATA_POLL_MAX_ATTEMPTS="${HIERO_MIRROR_DATA_POLL_MAX_ATTEMPTS:-150}"
HIERO_RELAY_GAS_PRICE_POLL_INTERVAL_SEC="${HIERO_RELAY_GAS_PRICE_POLL_INTERVAL_SEC:-2}"
HIERO_RELAY_GAS_PRICE_POLL_MAX_ATTEMPTS="${HIERO_RELAY_GAS_PRICE_POLL_MAX_ATTEMPTS:-60}"
