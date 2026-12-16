#!/usr/bin/env bash
# Resolve and export the environment every stage script needs. Sourced (not run).
#
# Reads the user's .env (read-only config); it NEVER writes it. Generated values
# live in the state store ($STATE_FILE). The product is taken from $1 or $PRODUCT.

set -euo pipefail
# Guard clause to prevent multiple sourcing
[[ -n "${_GUARD_SET_ENV_VARS_SOURCED:-}" ]] && echo "set-env-vars.sh already sourced." && return 0
_GUARD_SET_ENV_VARS_SOURCED=1

HELPERS_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=SCRIPTDIR/helpers.sh
source "$HELPERS_DIR/helpers.sh"

# E2E_ENV selects an external environment, already deployed and wired: only the test runners run against one
# (npm run <product>:test -- --env <id>, which sets E2E_ENV_RUNNER). Anything else that sources this file,
# setup's stages first, would deploy or wire with that environment's endpoints and keys, so it stops here.
_E2E_ENV_ID="$(env_selected)" || return 1
if [ -n "$_E2E_ENV_ID" ]; then
  if [ "${E2E_ENV_RUNNER:-}" != "1" ]; then
    echo "Error: E2E_ENV=$_E2E_ENV_ID selects an external environment, which only the test runners run against" \
      "(npm run <product>:test -- --env $_E2E_ENV_ID). Unset E2E_ENV to run this locally." >&2
    return 1
  fi
  export E2E_ENV="$_E2E_ENV_ID"
else
  unset E2E_ENV
fi

export PRODUCT="${1:-${PRODUCT:-clpr}}"
PROJECT_DIR="$(resolve_project_dir)"; export PROJECT_DIR
ENV_FILE="$(resolve_env_file "$PRODUCT")"; export ENV_FILE
STATE_FILE="$(resolve_state_file "$PRODUCT")"; export STATE_FILE
mkdir -p "$(dirname "$STATE_FILE")"
export RUN_LOGS_DIR="${RUN_LOGS_DIR:-$PROJECT_DIR/$PRODUCT/runtime/logs}"
mkdir -p "$RUN_LOGS_DIR"

# Load read-only user config, then bridge generated store values into the env so
# shell steps and child processes (tsx setup scripts) see deployed addresses/ids.
# A run against an external environment (E2E_ENV, from --env <id>) loads only that environment's
# prefixed variables, and no local store: its values are in the .env, and a store left over from
# a local run must not shadow them.
if [ -n "${E2E_ENV:-}" ]; then
  export E2E_ENV
  source_env_scoped "$ENV_FILE" "$E2E_ENV"
else
  source_env "$ENV_FILE"
  source_generated_values "$STATE_FILE"
fi

# The smart contracts and the endpoint are directories of the mono-repo (this directory's parent);
# external siblings are checked out next to the mono-repo. Overridable via the matching env.
MONOREPO_DIR="$(cd "$PROJECT_DIR/../../.." && pwd)"  # the harness is test/e2e/cross-ledger/
PARENT_DIR="$(cd "$MONOREPO_DIR/.." && pwd)"
export CLPR_EVM_ENDPOINT_DIR="${CLPR_EVM_ENDPOINT_DIR:-$MONOREPO_DIR/core/endpoint}"
export HIERO_DIR="${HIERO_DIR:-$PARENT_DIR/hiero-consensus-node}"
export CLPR_SMART_CONTRACTS_DIR="${CLPR_SMART_CONTRACTS_DIR:-$MONOREPO_DIR/ledgers/evm}"

export SHARED_DIR="$PROJECT_DIR/shared"
export SHARED_FIXTURES_DIR="$SHARED_DIR/fixtures"
export SHARED_CHARTS_DIR="$SHARED_DIR/charts"
export SHARED_SCRIPTS_DIR="$SHARED_DIR/scripts"
export SHARED_RUNTIME_DIR="$SHARED_DIR/runtime"
export YAHCLI_DIR="${YAHCLI_DIR:-$SHARED_RUNTIME_DIR/yahcli}"
export CLPR_E2E_WORK_DIR="${CLPR_E2E_WORK_DIR:-$SHARED_RUNTIME_DIR/work-clones}"

export NAMESPACE="${NAMESPACE:-default}"
_E2E_ENV_DEPLOYER_KEY="${DEPLOYER_PRIVATE_KEY:-}"
# The Besu dev deployer (also used as the Hiero operator). A repo default so a
# fresh checkout works; override in .env for a real key.
export DEPLOYER_PRIVATE_KEY="${DEPLOYER_PRIVATE_KEY:-0x4c0883a69102937d6231471b5dbb6204fe512961708279f21a4b6f0aac5e3e5e}"
# An external environment names its own keys: a dev key must not stand in for one it leaves out, so
# the preflight can name the missing variable.
if [ -n "${E2E_ENV:-}" ]; then
  [ -n "${_E2E_ENV_DEPLOYER_KEY:-}" ] || export DEPLOYER_PRIVATE_KEY=""
fi

export CLPR_PARALLEL_MAX_NETWORKS="${CLPR_PARALLEL_MAX_NETWORKS:-5}"
export CLPR_PARALLEL_MAX_COMPONENTS="${CLPR_PARALLEL_MAX_COMPONENTS:-5}"
export CLPR_PARALLEL_MAX_CONNECTIONS="${CLPR_PARALLEL_MAX_CONNECTIONS:-5}"
export CLPR_PARALLEL_MAX_CONNECTIONS_RELAY="${CLPR_PARALLEL_MAX_CONNECTIONS_RELAY:-5}"
export CLPR_PARALLEL_MAX_DEPLOY="${CLPR_PARALLEL_MAX_DEPLOY:-5}"
export CLPR_PARALLEL_MAX_INIT="${CLPR_PARALLEL_MAX_INIT:-5}"

# Print the environment banner once per invocation. The flag is exported so the
# child create-network / stage processes that re-source this file stay quiet.
if [ -z "${E2E_ENV_PRINTED:-}" ]; then
  echo "============================================"
  echo "  CLPR E2E — $PRODUCT environment"
  echo "============================================"
  echo "PROJECT_DIR:                  $PROJECT_DIR"
  echo "ENV_FILE:                     $ENV_FILE  (read-only)"
  echo "STATE_FILE:                   $STATE_FILE"
  echo "CLPR_EVM_ENDPOINT_DIR:        $CLPR_EVM_ENDPOINT_DIR"
  echo "HIERO_DIR:                    $HIERO_DIR"
  echo "CLPR_SMART_CONTRACTS_DIR:     $CLPR_SMART_CONTRACTS_DIR"
  echo "CLPR_E2E_WORK_DIR:            $CLPR_E2E_WORK_DIR"
  echo "NAMESPACE:                    $NAMESPACE"
  echo ""
  export E2E_ENV_PRINTED=1
fi
