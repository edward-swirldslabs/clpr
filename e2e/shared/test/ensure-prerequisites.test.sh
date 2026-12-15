#!/usr/bin/env bash
# Self-contained test suite for the Foundry block of
# shared/scripts/helpers/ensure-prerequisites.sh.
#
# The installer (`curl -L https://foundry.paradigm.xyz | bash`) and foundryup
# both resolve their base dir as ${XDG_CONFIG_HOME:-$HOME}/.foundry (verified
# against the real installer script and a sandboxed foundryup run), so the
# PATH entry the block appends must follow the same rule: $HOME/.foundry/bin
# alone is only where things land when the variable is unset or empty. A
# desktop that exports XDG_CONFIG_HOME (e.g. XFCE) installs everything under
# $XDG_CONFIG_HOME/.foundry, and the run died with `foundryup: command not
# found`.
#
# Requires: bash. No network, no real installs — `curl` (the installer),
# `foundryup`, `forge` and every other tool the script checks are stubs on
# PATH, and the fake installer emulates the real one's base-dir rule.
#
# Usage:
#   bash shared/test/ensure-prerequisites.test.sh
#   bash shared/test/ensure-prerequisites.test.sh -v   # verbose
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
SCRIPT="$REPO_ROOT/shared/scripts/helpers/ensure-prerequisites.sh"

VERBOSE=false
[[ "${1:-}" == "-v" ]] && VERBOSE=true

# The outer session may export XDG_CONFIG_HOME (desktops do); each case sets
# or clears it explicitly.
unset XDG_CONFIG_HOME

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

assert_file_exists() {
  local desc="$1" path="$2"
  if [[ -f "$path" ]]; then
    echo "  ✅  $desc"; ((PASS++)) || true
  else
    echo "  ❌  $desc"
    echo "     expected file missing: $path"
    ((FAIL++)) || true
  fi
}

# new_case -> a temp dir holding a fake HOME, a fake JDK 25, and a `bin` dir of
# stubs (node, solo, kubectl, helm, kind, jq, curl) that log every call to
# $dir/calls.log. Nothing real is invoked or installed.
new_case() {
  local dir; dir="$(mktemp -d)"
  mkdir -p "$dir/home" "$dir/bin" "$dir/jdk/bin"
  : > "$dir/calls.log"

  # Fake JDK 25: the script probes $JAVA_HOME/bin/javac and the PATH javac and
  # requires the two outputs to match — one stub satisfies both.
  printf '#!/usr/bin/env bash\necho "javac 25.0.1 (stub)"\n' > "$dir/jdk/bin/javac"
  printf '#!/usr/bin/env bash\necho "openjdk version 25.0.1 (stub)"\n' > "$dir/jdk/bin/java"
  chmod +x "$dir/jdk/bin/javac" "$dir/jdk/bin/java"

  cat > "$dir/bin/node"   <<'SH'
#!/usr/bin/env bash
echo "v24.0.0"
SH
  cat > "$dir/bin/solo"   <<'SH'
#!/usr/bin/env bash
echo "Version: 0.94.0"
SH
  cat > "$dir/bin/helm"   <<'SH'
#!/usr/bin/env bash
echo "v3.18.0+stub"
SH
  cat > "$dir/bin/jq"     <<'SH'
#!/usr/bin/env bash
exit 0
SH
  cat > "$dir/bin/kubectl" <<'SH'
#!/usr/bin/env bash
echo "kubectl $*" >> "$CALLS"
exit 0
SH
  cat > "$dir/bin/kind"   <<'SH'
#!/usr/bin/env bash
echo "kind $*" >> "$CALLS"
[[ "$1" == "get" ]] && echo "solo"   # cluster exists -> the script reuses it, never creates one
exit 0
SH
  # The fake foundryup-init installer: it emits the real installer's base-dir
  # rule (base = ${XDG_CONFIG_HOME:-$HOME}) and drops a stub foundryup there.
  cat > "$dir/installer.sh" <<'INSTALLER'
#!/bin/sh
set -eu
base="${XDG_CONFIG_HOME:-$HOME}"
mkdir -p "$base/.foundry/bin"
cat > "$base/.foundry/bin/foundryup" <<'FOUNDRYUP'
#!/usr/bin/env bash
echo "foundryup $*" >> "$CALLS"
dir="$(cd "$(dirname "$0")" && pwd)"
cat > "$dir/forge" <<'FORGE'
#!/usr/bin/env bash
echo "forge 9.9.9 (stub)"
FORGE
chmod +x "$dir/forge"
FOUNDRYUP
chmod +x "$base/.foundry/bin/foundryup"
echo "installer: foundryup installed to $base/.foundry/bin"
INSTALLER
  # Stub curl: emits the installer to stdout, exactly like `curl -L URL` does —
  # the `bash` on the other side of the script's pipe then runs it as itself.
  cat > "$dir/bin/curl"   <<'SH'
#!/usr/bin/env bash
echo "curl $*" >> "$CALLS"
exec cat "$INSTALLER"
SH
  chmod +x "$dir/bin/"* "$dir/installer.sh"
  echo "$dir"
}

# The case patterns below are parenthesized, and the command substitution holds no comment: bash 3.2
# (macOS) mis-parses a bare `)` or an apostrophe inside `$( ... )`.
# run_case <dir> <set|unset|empty> -> the script's combined output in $CASE_OUT,
# exit code in $dir/rc. The case runs under a fake HOME so no real user state
# is touched.
run_case() {
  local dir="$1" xdg_mode="$2"
  local rc=0
  CASE_OUT="$(
    case "$xdg_mode" in
      (set)   export XDG_CONFIG_HOME="$dir/home/.config" ;;
      (unset) unset XDG_CONFIG_HOME ;;
      (empty) XDG_CONFIG_HOME=""; export XDG_CONFIG_HOME ;;
    esac
    env HOME="$dir/home" JAVA_HOME="$dir/jdk" \
      PATH="$dir/bin:/usr/bin:/bin" CALLS="$dir/calls.log" INSTALLER="$dir/installer.sh" \
      bash "$SCRIPT" 2>&1
  )" || rc=$?
  echo "$rc" > "$dir/rc"
}

# ── 1. XDG_CONFIG_HOME set (the XFCE-class failure) ───────────────────────────
echo ""
echo "1. XDG_CONFIG_HOME set: the fresh install lands there and the run finds it"
DIR="$(new_case)"
run_case "$DIR" set
CALLS="$(cat "$DIR/calls.log")"
assert_contains      "exits 0"                 "exit $(cat "$DIR/rc")" "exit 0"
assert_contains      "ran the installer"       "$CALLS" "curl -L https://foundry.paradigm.xyz"
assert_contains      "ran foundryup"           "$CALLS" "foundryup"
assert_file_exists   "forge installed under XDG_CONFIG_HOME" "$DIR/home/.config/.foundry/bin/forge"
assert_contains      "forge --version resolved" "$CASE_OUT" "forge 9.9.9 (stub)"
rm -rf "$DIR"

# ── 2. XDG_CONFIG_HOME unset (classic layout) ──────────────────────────────────
echo ""
echo "2. XDG_CONFIG_HOME unset: installs under \$HOME/.foundry as before"
DIR="$(new_case)"
run_case "$DIR" unset
CALLS="$(cat "$DIR/calls.log")"
assert_contains      "exits 0"                 "exit $(cat "$DIR/rc")" "exit 0"
assert_file_exists   "forge installed under \$HOME/.foundry" "$DIR/home/.foundry/bin/forge"
assert_contains      "forge --version resolved" "$CASE_OUT" "forge 9.9.9 (stub)"
rm -rf "$DIR"

# ── 3. XDG_CONFIG_HOME set but empty (must behave like unset) ──────────────────
echo ""
echo "3. XDG_CONFIG_HOME empty: behaves like unset"
DIR="$(new_case)"
run_case "$DIR" empty
assert_contains      "exits 0"                 "exit $(cat "$DIR/rc")" "exit 0"
assert_file_exists   "forge installed under \$HOME/.foundry" "$DIR/home/.foundry/bin/forge"
assert_contains      "forge --version resolved" "$CASE_OUT" "forge 9.9.9 (stub)"
rm -rf "$DIR"

# ── 4. forge already on PATH: no install at all ───────────────────────────────
echo ""
echo "4. forge already on PATH: prints its version, installs nothing"
DIR="$(new_case)"
cat > "$DIR/bin/forge" <<'SH'
#!/usr/bin/env bash
echo "forge 1.8.5 (preinstalled)"
SH
chmod +x "$DIR/bin/forge"
run_case "$DIR" unset
CALLS="$(cat "$DIR/calls.log")"
assert_contains      "exits 0"                    "exit $(cat "$DIR/rc")" "exit 0"
assert_contains      "reports Foundry present"    "$CASE_OUT" "Foundry present"
assert_not_contains  "does not run the installer" "$CALLS" "curl"
assert_not_contains  "does not run foundryup"     "$CALLS" "foundryup"
assert_not_contains  "installs nothing"           "$CASE_OUT" "installer:"
rm -rf "$DIR"

# ── Summary ───────────────────────────────────────────────────────────────────

echo ""
echo "════════════════════════════════════════════════════════"
echo " Results: ✅ $PASS passed  ❌ $FAIL failed"
echo "════════════════════════════════════════════════════════"
echo ""

[[ $FAIL -eq 0 ]]
