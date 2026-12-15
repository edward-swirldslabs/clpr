#!/usr/bin/env bash
# Self-contained test suite for shared/scripts/helpers/wraps.sh (WRAPS key staging).
#
# Requires: bash, curl, tar. The "download" is a file:// URL to a local archive, so nothing
# touches the network.
#
# Usage:
#   bash shared/test/wraps-staging.test.sh
#   bash shared/test/wraps-staging.test.sh -v   # verbose
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"

VERBOSE=false
[[ "${1:-}" == "-v" ]] && VERBOSE=true

PASS=0; FAIL=0

assert_true() {
  local desc="$1"; shift
  if "$@"; then
    echo "  ✅  $desc"; ((PASS++)) || true
  else
    echo "  ❌  $desc"; ((FAIL++)) || true
  fi
}

assert_false() {
  local desc="$1"; shift
  if "$@"; then
    echo "  ❌  $desc"; ((FAIL++)) || true
  else
    echo "  ✅  $desc"; ((PASS++)) || true
  fi
}

assert_contains() {
  local desc="$1" haystack="$2" needle="$3"
  if echo "$haystack" | grep -qF -- "$needle"; then
    echo "  ✅  $desc"; ((PASS++)) || true
  else
    echo "  ❌  $desc"
    echo "     output did not contain: $needle"
    $VERBOSE && echo "     full output: $haystack"
    ((FAIL++)) || true
  fi
}

# new_case <flat|nested> -> a temp dir with an archive of the 4 wraps files (the proving key
# included), either at the top level or under a single top-level directory.
new_case() {
  local layout="$1" dir payload
  dir="$(mktemp -d)"
  payload="$dir/payload"
  mkdir -p "$payload/wraps-v1.0.0"
  for f in decider_pp.bin decider_vp.bin nova_pp.bin nova_vp.bin; do
    echo "$f" > "$payload/wraps-v1.0.0/$f"
  done
  if [ "$layout" = flat ]; then
    tar -czf "$dir/wraps.tar.gz" -C "$payload/wraps-v1.0.0" .
  else
    tar -czf "$dir/wraps.tar.gz" -C "$payload" wraps-v1.0.0
  fi
  echo "$dir"
}

# stage <case dir> -> runs stage_wraps_keys against the case dir, output in $OUT, status in $RC.
stage() {
  local dir="$1"
  RC=0
  OUT="$(
    SHARED_FIXTURES_DIR="$dir/fixtures" \
    SOLO_WRAPS_SOURCE="$dir/source" \
    SOLO_WRAPS_KEY_PATH="$dir/keys" \
    WRAPS_URL="${WRAPS_URL_OVERRIDE:-file://$dir/wraps.tar.gz}" \
    bash -c 'source "$1/shared/scripts/helpers/helpers.sh"; source "$1/shared/scripts/helpers/wraps.sh"; stage_wraps_keys' _ "$REPO_ROOT" 2>&1
  )" || RC=$?
}

keys_complete() {
  local dir="$1" f
  for f in decider_vp.bin nova_pp.bin nova_vp.bin; do
    [ -f "$dir/keys/$f" ] || return 1
  done
}

echo "── fresh state: downloads a flat archive ──"
DIR="$(new_case flat)"
stage "$DIR"
assert_true "succeeds" test "$RC" -eq 0
assert_contains "reports the download" "$OUT" "Downloading wraps-v1.0.0"
assert_true "keys are copied" keys_complete "$DIR"
assert_true "source holds the verification keys" test -f "$DIR/source/decider_vp.bin"
assert_false "no partial dir is left" test -e "$DIR/source.partial"
assert_false "lock is released" test -e "$DIR/source.lock"
rm -rf "$DIR"

echo "── fresh state: strips a single top-level directory ──"
DIR="$(new_case nested)"
stage "$DIR"
assert_true "succeeds" test "$RC" -eq 0
assert_true "source holds the files at its root" test -f "$DIR/source/decider_vp.bin"
assert_true "keys are copied" keys_complete "$DIR"
rm -rf "$DIR"

echo "── complete source: no download ──"
DIR="$(new_case flat)"
stage "$DIR"
rm -rf "$DIR/keys"
WRAPS_URL_OVERRIDE="file://$DIR/missing.tar.gz" stage "$DIR"
assert_true "succeeds with an unreachable archive" test "$RC" -eq 0
assert_false "does not download" grep -qF "Downloading" <<< "$OUT"
assert_true "keys are copied again" keys_complete "$DIR"
rm -rf "$DIR"

echo "── partial source: re-downloads ──"
DIR="$(new_case flat)"
mkdir -p "$DIR/source"
echo partial > "$DIR/source/nova_pp.bin"
stage "$DIR"
assert_true "succeeds" test "$RC" -eq 0
assert_contains "reports the download" "$OUT" "Downloading wraps-v1.0.0"
assert_true "keys are copied" keys_complete "$DIR"
assert_true "the partial file was replaced" grep -qx nova_pp.bin "$DIR/source/nova_pp.bin"
rm -rf "$DIR"

echo "── failed download: fails loudly and releases the lock ──"
DIR="$(new_case flat)"
WRAPS_URL_OVERRIDE="file://$DIR/missing.tar.gz" stage "$DIR"
assert_true "exits non-zero" test "$RC" -ne 0
assert_false "no keys are copied" keys_complete "$DIR"
assert_false "lock is released" test -e "$DIR/source.lock"
rm -rf "$DIR"

echo "── archive without a required file: fails naming it ──"
DIR="$(new_case flat)"
rm -f "$DIR/payload/wraps-v1.0.0/nova_vp.bin"
tar -czf "$DIR/wraps.tar.gz" -C "$DIR/payload/wraps-v1.0.0" .
stage "$DIR"
assert_true "exits non-zero" test "$RC" -ne 0
assert_contains "explains the failure" "$OUT" "lacks a required file"
rm -rf "$DIR"

echo "── proving key: never extracted or copied ──"
DIR="$(new_case flat)"
mkdir -p "$DIR/keys"
echo stale > "$DIR/keys/decider_pp.bin"
stage "$DIR"
assert_true "succeeds" test "$RC" -eq 0
assert_false "proving key is not extracted" test -e "$DIR/source/decider_pp.bin"
assert_false "stale proving key is removed from the key dir" test -e "$DIR/keys/decider_pp.bin"
assert_true "verification keys are copied" keys_complete "$DIR"
rm -rf "$DIR"

echo ""
echo "════════════════════════════════════════════════════════"
echo " Results: ✅ $PASS passed  ❌ $FAIL failed"
echo "════════════════════════════════════════════════════════"
echo ""

[[ $FAIL -eq 0 ]]
