#!/usr/bin/env bash
# Self-contained test suite for the external-environment helpers of shared/scripts/helpers/helpers.sh
# (env_prefix, scoped_env_lines, source_env_scoped, resolve_state_file) and for prepare_external_run's
# guards (shared/scripts/lib/external-env.sh). They mirror shared/lib/env-scope.ts. No cluster needed.
#
# Usage:
#   bash shared/test/env-scope.test.sh
set -uo pipefail

# Physical, as resolve_project_dir's `git rev-parse --show-toplevel` is: a checkout reached through a symlink would differ.
REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd -P)"
# shellcheck source=SCRIPTDIR/../scripts/helpers/helpers.sh
source "$REPO_ROOT/shared/scripts/helpers/helpers.sh"
# shellcheck source=SCRIPTDIR/../scripts/lib/external-env.sh
source "$REPO_ROOT/shared/scripts/lib/external-env.sh"
set +e  # helpers.sh turns on -e; this suite asserts on failing calls

PASS=0; FAIL=0
ok()   { echo "  ✅  $1"; PASS=$((PASS+1)); }
bad()  { echo "  ❌  $1"; shift; for l in "$@"; do echo "     $l"; done; FAIL=$((FAIL+1)); }
assert_eq()       { [ "$2" = "$3" ] && ok "$1" || bad "$1" "got:  $2" "want: $3"; }
assert_exit()     { [ "$2" = "$3" ] && ok "$1 (exit $2)" || bad "$1" "exit $2, wanted $3"; }
assert_contains() { echo "$2" | grep -qF -- "$3" && ok "$1" || bad "$1" "output lacked: $3"; }

TMP="$(mktemp -d)"; trap 'rm -rf "$TMP"' EXIT
cat > "$TMP/.env" <<'DOTENV'
DEPLOYER_PRIVATE_KEY=0xlocal
BESU_RPC_URL=http://localhost:8545
export STAGING_DEPLOYER_PRIVATE_KEY=0xstaging
  STAGING_HIERO1_RPC_URL=https://staging.example
STAGING_="bare prefix"
TESTNET_DEPLOYER_PRIVATE_KEY=0xtestnet
# STAGING_COMMENTED=1
DOTENV

echo "── env_prefix ──"
assert_eq "upper-cases the id" "$(env_prefix staging)" "STAGING_"
assert_eq "turns dashes into underscores" "$(env_prefix testnet-eu)" "TESTNET_EU_"
out="$(env_prefix Bad_Id 2>&1)"; rc=$?
assert_exit "rejects an id that can't make a prefix" $rc 1
assert_contains "says why" "$out" 'invalid environment id "Bad_Id"'

echo "── scoped_env_lines ──"
lines="$(scoped_env_lines "$TMP/.env" staging)"
assert_eq "keeps only staging's assignments, prefix stripped, indent and export kept" "$lines" \
  "$(printf 'export DEPLOYER_PRIVATE_KEY=0xstaging\n  HIERO1_RPC_URL=https://staging.example')"
assert_eq "an absent file gives nothing" "$(scoped_env_lines "$TMP/none" staging)" ""

echo "── source_env_scoped ──"
out="$(STAGING_NAMESPACE=ns DEPLOYER_PRIVATE_KEY=0xshell bash -c '
  source "$1/shared/scripts/helpers/helpers.sh"
  source_env_scoped "$2" staging
  echo "$DEPLOYER_PRIVATE_KEY|$HIERO1_RPC_URL|$NAMESPACE|${BESU_RPC_URL:-unset}"' _ "$REPO_ROOT" "$TMP/.env")"
assert_eq "the prefixed values, over the shell's unprefixed ones, and nothing unprefixed from the file" "$out" \
  "0xstaging|https://staging.example|ns|unset"

echo "── source_env (a local run) ──"
out="$(STAGING_FROM_SHELL=kept bash -c '
  source "$1/shared/scripts/helpers/helpers.sh"
  export STAGING_FROM_SHELL
  source_env "$2"
  echo "$DEPLOYER_PRIVATE_KEY|${STAGING_DEPLOYER_PRIVATE_KEY:-unset}|${TESTNET_DEPLOYER_PRIVATE_KEY:-unset}|${STAGING_HIERO1_RPC_URL:-unset}|$STAGING_FROM_SHELL"' _ "$REPO_ROOT" "$TMP/.env")"
# No environment is registered (docs/scenario-catalog/environments/ holds no *.env.example), so no prefix is held back.
assert_eq "loads the .env's values, keeping the shell's own" "$out" \
  "0xlocal|0xstaging|0xtestnet|https://staging.example|kept"
printf 'MULTI="a\nb"\nSTAGING_MULTI="c\nd"\n' > "$TMP/multi.env"
out="$(bash -c 'source "$1/shared/scripts/helpers/helpers.sh"; source_env "$2"; printf "%s|%s" "$MULTI" "${STAGING_MULTI:-unset}"' _ "$REPO_ROOT" "$TMP/multi.env")"
assert_eq "still reads a multi-line value" "$out" "$(printf 'a\nb|c\nd')"

printf 'E2E_ENV=testnet\nBESU_RPC_URL=http://localhost:8545\nTESTNET_BESU_RPC_URL=https://testnet.example\n' > "$TMP/selector.env"
out="$(E2E_ENV= ENV_FILE="$TMP/selector.env" GENERATED_STATE_FILE="$TMP/state.json" RUN_LOGS_DIR="$TMP/logs" \
  bash -c 'source "$1/shared/scripts/helpers/set-env-vars.sh" clpr >/dev/null && echo "${E2E_ENV:-unset}|$BESU_RPC_URL|${TESTNET_BESU_RPC_URL:-unset}"' _ "$REPO_ROOT" 2>&1)"
assert_eq "an E2E_ENV in the .env selects nothing, so setup stays local" "$out" "unset|http://localhost:8545|https://testnet.example"
out="$(bash -c 'source "$1/shared/scripts/helpers/helpers.sh"; E2E_ENV=staging; export E2E_ENV; source_env_scoped "$2" staging; echo "$E2E_ENV"' _ "$REPO_ROOT" <(printf 'STAGING_E2E_ENV=testnet\n'))"
assert_eq "nor does a prefixed one: the run stays on the environment it was given" "$out" "staging"

echo "── env_selected ──"
assert_eq "unset is a local run" "$(E2E_ENV= env_selected)" ""
assert_eq "blank is a local run" "$(E2E_ENV="  " env_selected)" ""
assert_eq "trims the id" "$(E2E_ENV=" staging " env_selected)" "staging"
E2E_ENV="../x" env_selected >/dev/null 2>&1; assert_exit "rejects an id that isn't one, before it reaches a path" $? 1

echo "── set-env-vars.sh refuses an environment outside the test runners ──"
out="$(E2E_ENV=staging E2E_ENV_RUNNER= ENV_FILE="$TMP/.env" GENERATED_STATE_FILE="$TMP/state.json" RUN_LOGS_DIR="$TMP/logs" \
  bash -c 'source "$1/shared/scripts/helpers/set-env-vars.sh" clpr && echo SOURCED' _ "$REPO_ROOT" 2>&1)"; rc=$?
assert_exit "stops, so setup never deploys with an environment's endpoints and keys" $rc 1
assert_contains "says how to run against it" "$out" "npm run <product>:test -- --env staging"
out="$(E2E_ENV=staging E2E_ENV_RUNNER=1 ENV_FILE="$TMP/.env" GENERATED_STATE_FILE="$TMP/state.json" RUN_LOGS_DIR="$TMP/logs" \
  bash -c 'source "$1/shared/scripts/helpers/set-env-vars.sh" clpr >/dev/null && echo "$DEPLOYER_PRIVATE_KEY"' _ "$REPO_ROOT" 2>&1)"
assert_eq "lets a test runner load the environment's variables" "$out" "0xstaging"

echo "── resolve_state_file ──"
assert_eq "a local run keeps its store" "$(E2E_ENV= GENERATED_STATE_FILE= resolve_state_file clpr)" "$REPO_ROOT/clpr/runtime/generated.json"
assert_eq "an environment run has a store of its own" "$(E2E_ENV=staging GENERATED_STATE_FILE= resolve_state_file clpr)" "$REPO_ROOT/clpr/runtime/env-staging/generated.json"
assert_eq "GENERATED_STATE_FILE still wins" "$(E2E_ENV=staging GENERATED_STATE_FILE=/x.json resolve_state_file clpr)" "/x.json"
E2E_ENV="../x" GENERATED_STATE_FILE= resolve_state_file clpr >/dev/null 2>&1; assert_exit "builds no path from an invalid id" $? 1

echo "── prepare_external_run ──"
out="$(prepare_external_run clpr clpr/scripts/plan.ts 2 2>&1)"; rc=$?
assert_exit "refuses --scenarios beside --env" $rc 1
assert_contains "says to use one" "$out" "--scenarios and --env both select what runs"

echo ""
echo "Passed: $PASS  Failed: $FAIL"
[ "$FAIL" -eq 0 ]
