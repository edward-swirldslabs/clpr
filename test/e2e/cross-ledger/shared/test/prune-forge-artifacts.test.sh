#!/usr/bin/env bash
# Self-contained test suite for shared/scripts/build/prune-forge-artifacts.sh — dropping the
# out/ artifacts a restored forge cache holds for sources the ref under test deleted.
# The fixture cases need only jq; the last case runs forge itself when it is on PATH.
#
# Usage:
#   bash shared/test/prune-forge-artifacts.test.sh
set -uo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
PRUNE="$REPO_ROOT/shared/scripts/build/prune-forge-artifacts.sh"

PASS=0; FAIL=0
ok()   { echo "  ✅  $1"; PASS=$((PASS+1)); }
bad()  { echo "  ❌  $1"; shift; for l in "$@"; do echo "     $l"; done; FAIL=$((FAIL+1)); }
assert_eq()   { [ "$2" = "$3" ] && ok "$1" || bad "$1" "got:  $2" "want: $3"; }
assert_exit() { [ "$2" = "$3" ] && ok "$1 (exit $2)" || bad "$1" "exit $2, wanted $3"; }

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

# files <dir>: the files under <dir>/out, relative to it, on one line.
files() { (cd "$1/out" && find . -type f | sed 's|^\./||' | LC_ALL=C sort | tr '\n' ' '); }

# project <name> <cache file json>: out/ as a cache restored from a commit that still had
# QBFTVerifier.sol, next to the cache file the build at the new commit wrote.
project() {
  local dir="$WORK/$1"
  mkdir -p "$dir/cache" "$dir/out/ClprService.sol" "$dir/out/QBFTVerifier.sol" "$dir/out/build-info"
  echo '{}' > "$dir/out/ClprService.sol/ClprService.json"
  echo '{}' > "$dir/out/QBFTVerifier.sol/QBFTVerifier.json"
  echo '{}' > "$dir/out/build-info/old.json"
  [ -z "$2" ] || echo "$2" > "$dir/cache/solidity-files-cache.json"
  echo "$dir"
}

echo "── a restored cache's artifact of a deleted source ──"
# The shape forge 1.4 writes: artifacts nested by contract, solc version and profile.
dir="$(project current '{"files":{"src/ClprService.sol":{"artifacts":{"ClprService":{"0.8.30":{"default":{"path":"ClprService.sol/ClprService.json","build_id":"b1"}}}}}}}')"
bash "$PRUNE" "$dir" > /dev/null; rc=$?
assert_exit "prunes" "$rc" 0
assert_eq "QBFTVerifier's artifact and its dir are gone; the live artifact and build-info stay" \
  "$(files "$dir")" "ClprService.sol/ClprService.json build-info/old.json "

echo "── an older forge's cache format ──"
dir="$(project older '{"files":{"src/ClprService.sol":{"artifacts":{"ClprService":{"0.8.30":"ClprService.sol/ClprService.json"}}}}}')"
bash "$PRUNE" "$dir" > /dev/null
assert_eq "reads the flat version -> path map too" "$(files "$dir")" "ClprService.sol/ClprService.json build-info/old.json "

echo "── what it can't read, it leaves alone ──"
dir="$(project no-cache '')"
bash "$PRUNE" "$dir" > /dev/null 2>&1; rc=$?
assert_exit "no cache file fails" "$rc" 1
assert_eq "and keeps out/" "$(files "$dir")" "ClprService.sol/ClprService.json QBFTVerifier.sol/QBFTVerifier.json build-info/old.json "
dir="$(project unknown-format '{"files":{"src/ClprService.sol":{"artifacts":{}}}}')"
bash "$PRUNE" "$dir" > /dev/null 2>&1; rc=$?
assert_exit "a cache listing no artifacts fails" "$rc" 1
assert_eq "and keeps out/" "$(files "$dir")" "ClprService.sol/ClprService.json QBFTVerifier.sol/QBFTVerifier.json build-info/old.json "

echo "── forge itself: a restored cache, then a commit that deletes a contract ──"
if ! command -v forge > /dev/null; then
  echo "  (forge not on PATH; skipped)"
else
  contract() { printf '// SPDX-License-Identifier: MIT\npragma solidity ^0.8.20;\ncontract %s {}\n' "$2" > "$1/src/$2.sol"; }
  old="$WORK/forge-old" new="$WORK/forge-new"
  for d in "$old" "$new"; do
    mkdir -p "$d/src"
    printf '[profile.default]\nsrc = "src"\nout = "out"\nlibs = []\n' > "$d/foundry.toml"
    contract "$d" ClprService
  done
  contract "$old" QBFTVerifier
  (cd "$old" && forge build -q) > /dev/null 2>&1
  cp -R "$old/cache" "$old/out" "$new/" # what the restore key brings back
  (cd "$new" && forge build -q) > /dev/null 2>&1; rc=$?
  assert_exit "forge builds the new commit" "$rc" 0
  # This is the bug: forge keeps the artifact of the source it no longer has.
  assert_eq "forge alone keeps QBFTVerifier's artifact" "$([ -f "$new/out/QBFTVerifier.sol/QBFTVerifier.json" ] && echo kept)" kept
  bash "$PRUNE" "$new" > /dev/null
  assert_eq "pruning drops it" "$([ -e "$new/out/QBFTVerifier.sol" ] && echo kept || echo gone)" gone
  assert_eq "and keeps the live one" "$([ -f "$new/out/ClprService.sol/ClprService.json" ] && echo kept)" kept
fi

echo ""
echo "Passed: $PASS  Failed: $FAIL"
[ "$FAIL" -eq 0 ]
