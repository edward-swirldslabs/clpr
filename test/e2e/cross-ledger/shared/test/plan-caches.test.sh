#!/usr/bin/env bash
# Self-contained test suite for .github/scripts/plan-caches.sh — the list of
# caches the e2e workflow hands to the bg-cache action. No cluster needed.
#
# Usage:
#   bash shared/test/plan-caches.test.sh
set -uo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
PLAN="$REPO_ROOT/.github/scripts/plan-caches.sh"

PASS=0; FAIL=0
ok()   { echo "  ✅  $1"; PASS=$((PASS+1)); }
bad()  { echo "  ❌  $1"; shift; for l in "$@"; do echo "     $l"; done; FAIL=$((FAIL+1)); }
assert_eq()       { [ "$2" = "$3" ] && ok "$1" || bad "$1" "got:  $2" "want: $3"; }
assert_exit()     { [ "$2" = "$3" ] && ok "$1 (exit $2)" || bad "$1" "exit $2, wanted $3"; }
assert_contains() { echo "$2" | grep -qF -- "$3" && ok "$1" || bad "$1" "output lacked: $3"; }

CLPR_SIBLINGS='[{"repo":"hiero-consensus-node"}]'

plan() { # <siblings json>
  env -i PATH="$PATH" OS_NAME=Linux SIBLINGS="$1" \
    HIERO_GRADLE_VERSION=9.5.1 GRADLE_DEPS_HASH_HIERO=hashhiero SHA_HIERO=shahiero \
    SHA_CLPR_SMART_CONTRACTS=shasc SMART_CONTRACTS_PATH=clpr/smart-contracts \
    bash "$PLAN"
}
field() { jq -c "$2" <<< "$1"; } # <plan> <jq filter>

echo "── CLPR ──"
clpr="$(plan "$CLPR_SIBLINGS")"
assert_eq "entries" "$(field "$clpr" '[.[].name]')" '["gradle-deps","gradle-build-cache","forge-smart-contracts"]'
assert_eq "deps key" "$(field "$clpr" '.[0].key')" '"Linux-gradle-deps-9.5.1-hashhiero"'
assert_eq "deps restore keys" "$(field "$clpr" '.[0].restoreKeys')" '["Linux-gradle-deps-9.5.1-","Linux-gradle-deps-"]'
assert_eq "deps paths match the children of caches, so the build cache exclusion works" "$(field "$clpr" '.[0].paths')" '["~/.gradle/caches/*","!~/.gradle/caches/build-cache-1","~/.gradle/wrapper"]'
assert_eq "build cache key" "$(field "$clpr" '.[1].key')" '"Linux-gradle-build-cache-shahiero"'
assert_eq "build cache restore keys" "$(field "$clpr" '.[1].restoreKeys')" '["Linux-gradle-build-cache-"]'
assert_eq "build cache path" "$(field "$clpr" '.[1].paths')" '["~/.gradle/caches/build-cache-1"]'
assert_eq "forge key" "$(field "$clpr" '.[2].key')" '"Linux-forge-cache-shasc"'
assert_eq "forge paths" "$(field "$clpr" '.[2].paths')" '["clpr/smart-contracts/cache","clpr/smart-contracts/out"]'
assert_eq "forge restores the newest cache when its own key is new" "$(field "$clpr" '.[2].restoreKeys')" '["Linux-forge-cache-"]'

echo "── siblings that are absent ──"
only_contracts="$(plan '[]')"
assert_eq "no Hiero repo, no Gradle caches" "$(field "$only_contracts" '[.[].name]')" '["forge-smart-contracts"]'
no_forge="$(env -i PATH="$PATH" OS_NAME=Linux SIBLINGS='[]' bash "$PLAN")"
assert_eq "no smart-contracts commit, no forge cache" "$no_forge" '[]'

echo "── missing inputs fail loudly ──"
out="$(env -i PATH="$PATH" OS_NAME=Linux SIBLINGS="$CLPR_SIBLINGS" bash "$PLAN" 2>&1)"; rc=$?
assert_exit "a missing Gradle input fails" $rc 1
assert_contains "the missing input is named" "$out" "HIERO_GRADLE_VERSION"
out="$(env -i PATH="$PATH" SIBLINGS="$CLPR_SIBLINGS" bash "$PLAN" 2>&1)"; rc=$?
assert_exit "a missing OS_NAME fails" $rc 1
assert_contains "OS_NAME is named" "$out" "OS_NAME"

echo ""
echo "Passed: $PASS  Failed: $FAIL"
[ "$FAIL" -eq 0 ]
