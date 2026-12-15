#!/usr/bin/env bash
# Self-contained test suite for shared/scripts/teardown/teardown.sh: the cluster-deleting
# modes, fast (TEARDOWN_FAST=1) and nuke (TEARDOWN_NUKE=1), and the default mode's sweep of
# what Solo leaves behind (helm, kubectl and solo stubbed too).
#
# Requires: bash, git. Each case runs teardown inside a throwaway git repo with a
# throwaway HOME. `kind`, `docker`, `pkill` and `lsof` stubs on PATH record their
# calls, and an `rm` stub drops the /tmp/clpr-e2e-* pid files teardown names, so a
# live environment on the same machine is never touched.
#
# Nuke is the square-one reset: it must do everything fast does (host-side cleanup
# included) and also remove the built relay image. Neither mode may delete the
# sibling work clones.
#
# Usage:
#   bash shared/test/teardown-reset.test.sh
#   bash shared/test/teardown-reset.test.sh -v   # verbose
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
SCRIPT="$REPO_ROOT/shared/scripts/teardown/teardown.sh"

VERBOSE=false
[[ "${1:-}" == "-v" ]] && VERBOSE=true

unset TEARDOWN_FAST TEARDOWN_NUKE KIND_CLUSTER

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

assert_true() {
  local desc="$1"; shift
  if "$@"; then
    echo "  ✅  $desc"; ((PASS++)) || true
  else
    echo "  ❌  $desc"
    ((FAIL++)) || true
  fi
}

# new_case -> a temp dir holding a git repo (the project teardown resolves), a
# HOME with ~/.solo, generated state, a work clone, and the command stubs. Every stub call is appended to $dir/calls.log.
new_case() {
  local dir; dir="$(mktemp -d)"
  mkdir -p "$dir/bin" "$dir/home/.solo" "$dir/project/clpr/runtime" \
    "$dir/project/shared/runtime/work-clones/hiero-consensus-node"
  : > "$dir/calls.log"
  echo '{}' > "$dir/project/package.json"
  echo '{}' > "$dir/project/clpr/runtime/generated.json"
  touch "$dir/project/shared/runtime/yahcli-key"
  git -C "$dir/project" init --quiet

  cat > "$dir/bin/kind" <<'SH'
#!/usr/bin/env bash
echo "kind $*" >> "$CALLS"
[[ "$1 $2" == "get clusters" ]] && echo solo
exit 0
SH
  local cmd
  for cmd in docker pkill sudo; do
    # shellcheck disable=SC2016  # $* and $CALLS belong to the generated stub
    printf '#!/usr/bin/env bash\necho "%s $*" >> "$CALLS"\n' "$cmd" > "$dir/bin/$cmd"
  done
  printf '#!/usr/bin/env bash\nexit 0\n' > "$dir/bin/lsof"
  cat > "$dir/bin/rm" <<'SH'
#!/usr/bin/env bash
args=()
for a in "$@"; do
  case "$a" in
    /tmp/clpr-e2e-*) echo "rm $a" >> "$CALLS" ;;
    *) args+=("$a") ;;
  esac
done
exec /bin/rm "${args[@]}"
SH
  chmod +x "$dir/bin/"*
  echo "10.96.1.2" > "$dir/loopback-alias"
  echo "$dir"
}

# run_teardown <dir> [env...] -> teardown's combined output
run_teardown() {
  local dir="$1"; shift
  (cd "$dir/project" && env PATH="$dir/bin:$PATH" HOME="$dir/home" CALLS="$dir/calls.log" LOOPBACK_ALIAS_FILE="$dir/loopback-alias" "$@" \
    bash "$SCRIPT" 2>&1)
}

# assert_reset <dir> <output>: the cleanup both cluster-deleting modes share
assert_reset() {
  local dir="$1" out="$2" calls; calls="$(cat "$dir/calls.log")"
  assert_contains "deletes the kind cluster"          "$calls" "kind delete cluster --name solo"
  assert_true     "removes ~/.solo"                   test ! -e "$dir/home/.solo"
  assert_contains "kills the port-forwards"           "$calls" "pkill -f port-forward"
  assert_contains "removes the port-forward pid files" "$calls" "rm /tmp/clpr-e2e-"
  assert_contains "removes the loopback alias"        "$calls" "sudo "
  assert_true     "forgets the loopback alias"        test ! -e "$dir/loopback-alias"
  assert_true     "clears the CLPR generated state"   test ! -e "$dir/project/clpr/runtime"
  assert_true     "clears shared runtime state"       test ! -e "$dir/project/shared/runtime/yahcli-key"
  assert_true     "keeps the sibling work clones"     test -d "$dir/project/shared/runtime/work-clones/hiero-consensus-node"
  assert_contains "exits through the banner"          "$out" "CLPR E2E Environment Torn Down"
}

cleanup_case() {
  /bin/rm -rf "$1"
}

# ── 1. Fast ───────────────────────────────────────────────────────────────────
echo ""
echo "1. Fast (TEARDOWN_FAST=1): deletes the cluster and cleans up the host"
DIR="$(new_case)"
OUT="$(run_teardown "$DIR" TEARDOWN_FAST=1)"
assert_reset "$DIR" "$OUT"
assert_not_contains "keeps the built images" "$(cat "$DIR/calls.log")" "docker image rm"
cleanup_case "$DIR"

# ── 2. Nuke ───────────────────────────────────────────────────────────────────
echo ""
echo "2. Nuke (TEARDOWN_NUKE=1): everything fast does, plus the built relay image"
DIR="$(new_case)"
OUT="$(run_teardown "$DIR" TEARDOWN_NUKE=1)"
assert_reset "$DIR" "$OUT"
assert_contains "removes the relay image" "$(cat "$DIR/calls.log")" "docker image rm -f clpr-relay:latest"
cleanup_case "$DIR"

# ── 3. Default ────────────────────────────────────────────────────────────────
echo ""
echo "3. Default: after Solo deletes the namespace, the MinIO Operator's CRDs go too"
DIR="$(new_case)"
# Every release is gone (`helm status` fails), and the cluster still holds the operator's CRDs beside another one.
cat > "$DIR/bin/helm" <<'SH'
#!/usr/bin/env bash
echo "helm $*" >> "$CALLS"
[[ "$1" == "status" ]] && exit 1
exit 0
SH
cat > "$DIR/bin/kubectl" <<'SH'
#!/usr/bin/env bash
echo "kubectl $*" >> "$CALLS"
if [[ "$1 $2 $3 $4" == "get crd -o name" ]]; then
  printf '%s\n' customresourcedefinition.apiextensions.k8s.io/tenants.minio.min.io \
    customresourcedefinition.apiextensions.k8s.io/policybindings.sts.min.io \
    customresourcedefinition.apiextensions.k8s.io/servicemonitors.monitoring.coreos.com
fi
exit 0
SH
# shellcheck disable=SC2016  # $* and $CALLS belong to the generated stub
printf '#!/usr/bin/env bash\necho "solo $*" >> "$CALLS"\n' > "$DIR/bin/solo"
chmod +x "$DIR/bin/helm" "$DIR/bin/kubectl" "$DIR/bin/solo"
OUT="$(run_teardown "$DIR")"
CALLS_LOG="$(cat "$DIR/calls.log")"
assert_contains     "destroys the consensus network"        "$CALLS_LOG" "solo consensus network destroy"
assert_contains     "deletes the MinIO tenants CRD"         "$CALLS_LOG" "kubectl delete customresourcedefinition.apiextensions.k8s.io/tenants.minio.min.io"
assert_contains     "deletes the MinIO policybindings CRD"  "$CALLS_LOG" "kubectl delete customresourcedefinition.apiextensions.k8s.io/policybindings.sts.min.io"
assert_not_contains "keeps the other CRDs"                  "$CALLS_LOG" "kubectl delete customresourcedefinition.apiextensions.k8s.io/servicemonitors"
assert_true         "deletes them after the namespace"      test "$(grep -n 'solo consensus network destroy' "$DIR/calls.log" | cut -d: -f1)" -lt \
                                                                 "$(grep -n 'kubectl delete .*tenants.minio.min.io' "$DIR/calls.log" | cut -d: -f1)"
assert_not_contains "keeps the kind cluster"                "$CALLS_LOG" "kind delete cluster"
assert_contains     "exits through the banner"              "$OUT" "CLPR E2E Environment Torn Down"
cleanup_case "$DIR"

# ── Summary ───────────────────────────────────────────────────────────────────

echo ""
echo "════════════════════════════════════════════════════════"
echo " Results: ✅ $PASS passed  ❌ $FAIL failed"
echo "════════════════════════════════════════════════════════"
echo ""

[[ $FAIL -eq 0 ]]
