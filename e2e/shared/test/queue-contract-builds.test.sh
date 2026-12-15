#!/usr/bin/env bash
# Self-contained test suite for shared/scripts/build/queue-contract-builds.sh —
# which forge builds are queued. The parallel
# runner is replaced by a recorder, so nothing is built.
#
# Usage:
#   bash shared/test/queue-contract-builds.test.sh
set -uo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"

PASS=0; FAIL=0
ok()   { echo "  ✅  $1"; PASS=$((PASS+1)); }
bad()  { echo "  ❌  $1"; shift; for l in "$@"; do echo "     $l"; done; FAIL=$((FAIL+1)); }
assert_eq()       { [ "$2" = "$3" ] && ok "$1" || bad "$1" "got:  $2" "want: $3"; }
assert_contains() { grep -qF -- "$3" <<< "$2" && ok "$1" || bad "$1" "output lacked: $3"; }

# queued [NETWORKS]: one line per queued task: "<id> <script basename>", then the output.
queued() {
  (
    # shellcheck source=SCRIPTDIR/../scripts/helpers/helpers.sh
    source "$REPO_ROOT/shared/scripts/helpers/helpers.sh"
    # shellcheck source=SCRIPTDIR/../scripts/build/queue-contract-builds.sh
    source "$REPO_ROOT/shared/scripts/build/queue-contract-builds.sh"
    PRODUCT=clpr PROJECT_DIR="$REPO_ROOT" NETWORKS="${1:-}"
    parallel_runner_add_task() { # <id> <deps> -- env PRODUCT=.. bash <script>
      local id="$1"
      shift 3
      echo "TASK $id $(basename "${*: -1}")"
    }
    queue_contract_builds "/logs"
  )
}
tasks() { grep '^TASK ' <<< "$1" | tr '\n' ';'; }

echo "── CLPR ──"
out="$(queued "besu1 hiero1")"
assert_eq "only the clpr-smart-contracts + fixtures build" "$(tasks "$out")" "TASK prepare_clpr_contracts_build build-clpr-contracts.sh;"
assert_contains "the log path is announced" "$out" "(log: /logs/prepare_clpr_contracts_build.log)"

echo ""
echo "Passed: $PASS  Failed: $FAIL"
[ "$FAIL" -eq 0 ]
