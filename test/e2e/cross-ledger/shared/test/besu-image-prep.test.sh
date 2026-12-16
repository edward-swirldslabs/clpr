#!/usr/bin/env bash
# Self-contained test suite for the Besu image preparation step of
# shared/scripts/networks/create-network-besu-single-node.sh (--remote-image --image-only).
#
# Requires: bash. No Docker or kind cluster — `docker` and `kind` stubs on PATH
# record every call, so nothing is pulled or loaded.
#
# Offline the step must not touch a registry: it loads the image an earlier
# online run left in the local Docker store, and fails naming the image when
# there is none, instead of leaving the Besu pod to pull it.
#
# Usage:
#   bash shared/test/besu-image-prep.test.sh
#   bash shared/test/besu-image-prep.test.sh -v   # verbose
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
SCRIPT="$REPO_ROOT/shared/scripts/networks/create-network-besu-single-node.sh"
BESU_IMAGE="docker.io/hyperledger/besu:test"

VERBOSE=false
[[ "${1:-}" == "-v" ]] && VERBOSE=true

unset OFFLINE_MODE

# ── Helpers ───────────────────────────────────────────────────────────────────

PASS=0; FAIL=0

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

assert_not_contains() {
  local desc="$1" haystack="$2" needle="$3"
  if echo "$haystack" | grep -qF -- "$needle"; then
    echo "  ❌  $desc"
    echo "     output unexpectedly contained: $needle"
    $VERBOSE && echo "     full output: $haystack"
    ((FAIL++)) || true
  else
    echo "  ✅  $desc"; ((PASS++)) || true
  fi
}

# new_case -> a temp dir with `docker` and `kind` stubs that append each call to
# $dir/calls.log. `docker image inspect` succeeds only when $dir/local-image exists.
new_case() {
  local dir; dir="$(mktemp -d)"
  mkdir -p "$dir/bin" "$dir/logs"
  : > "$dir/calls.log"
  cat > "$dir/bin/docker" <<'SH'
#!/usr/bin/env bash
echo "docker $*" >> "$CALLS"
[[ "$1 $2" == "image inspect" ]] && { [[ -f "$CASE_DIR/local-image" ]]; exit; }
exit 0
SH
  cat > "$dir/bin/kind" <<'SH'
#!/usr/bin/env bash
echo "kind $*" >> "$CALLS"
SH
  chmod +x "$dir/bin/docker" "$dir/bin/kind"
  echo "$dir"
}

# run_prep <dir> [env...] -> the script's combined output; its exit code in $dir/rc
run_prep() {
  local dir="$1"; shift
  local rc=0
  env PATH="$dir/bin:$PATH" CALLS="$dir/calls.log" CASE_DIR="$dir" \
    BESU_IMAGE="$BESU_IMAGE" RUN_LOGS_DIR="$dir/logs" "$@" \
    bash "$SCRIPT" --remote-image --image-only 2>&1 || rc=$?
  echo "$rc" > "$dir/rc"
}

# ── 1. Online ─────────────────────────────────────────────────────────────────
echo ""
echo "1. Online: pulls the image, then loads it into kind"
DIR="$(new_case)"
run_prep "$DIR" > /dev/null
CALLS="$(cat "$DIR/calls.log")"
assert_contains "exits 0"                 "exit $(cat "$DIR/rc")" "exit 0"
assert_contains "pulls the chart's image" "$CALLS" "docker pull $BESU_IMAGE"
assert_contains "loads it into kind"      "$CALLS" "kind load docker-image $BESU_IMAGE"
rm -rf "$DIR"

# ── 2. Offline, image present ─────────────────────────────────────────────────
echo ""
echo "2. Offline with the image in the local store: loads it without a registry"
DIR="$(new_case)"
touch "$DIR/local-image"
run_prep "$DIR" OFFLINE_MODE=1 > /dev/null
CALLS="$(cat "$DIR/calls.log")"
assert_contains "exits 0"                    "exit $(cat "$DIR/rc")" "exit 0"
assert_not_contains "does not pull"          "$CALLS" "docker pull"
assert_not_contains "does not rebuild"       "$CALLS" "docker buildx"
assert_contains "loads the local image"      "$CALLS" "kind load docker-image $BESU_IMAGE"
rm -rf "$DIR"

# ── 3. Offline, image missing ─────────────────────────────────────────────────
echo ""
echo "3. Offline without the image: fails naming it"
DIR="$(new_case)"
OUT="$(run_prep "$DIR" OFFLINE_MODE=1)"
CALLS="$(cat "$DIR/calls.log")"
assert_not_contains "exits non-zero"    "exit $(cat "$DIR/rc")" "exit 0"
assert_contains "names the image"       "$OUT" "$BESU_IMAGE"
assert_contains "names OFFLINE_MODE"    "$OUT" "OFFLINE_MODE=1"
assert_not_contains "does not pull"     "$CALLS" "docker pull"
assert_not_contains "loads nothing"     "$CALLS" "kind load"
rm -rf "$DIR"

# ── Summary ───────────────────────────────────────────────────────────────────

echo ""
echo "════════════════════════════════════════════════════════"
echo " Results: ✅ $PASS passed  ❌ $FAIL failed"
echo "════════════════════════════════════════════════════════"
echo ""

[[ $FAIL -eq 0 ]]
