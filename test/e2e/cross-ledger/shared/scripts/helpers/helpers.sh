#!/usr/bin/env bash
# Shared shell helpers for the stage scripts. Sourced (never executed).
#
# Everything the pipeline generates goes to the JSON generated-state store (shared/lib/state.ts),
# read from shell via `jq` (see state_get / state_set below).

set -euo pipefail
# Guard clause to prevent multiple sourcing
[[ -n "${_GUARD_HELPERS_SOURCED:-}" ]] && echo "helpers.sh already sourced." && return 0
_GUARD_HELPERS_SOURCED=1

HELPERS_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# Centralized timeouts, resolved relative to this file (not the caller).
# shellcheck source=SCRIPTDIR/timeouts.sh
source "$HELPERS_DIR/timeouts.sh"

# Repo root: the git top level when it holds package.json, else the nearest directory
# above this file that does (in the mono-repo the top level holds no package.json).
resolve_project_dir() {
  local root
  root="$(git rev-parse --show-toplevel 2>/dev/null || true)"
  if [ -n "$root" ] && [ -f "$root/package.json" ]; then
    echo "$root"
    return
  fi
  local dir="$HELPERS_DIR"
  while [ "$dir" != "/" ]; do
    [ -f "$dir/package.json" ] && { echo "$dir"; return; }
    dir="$(dirname "$dir")"
  done
  echo "Error: repo root (package.json) not found from $HELPERS_DIR" >&2
  return 1
}

# Resolve the user's READ-ONLY config file for a product. Precedence:
#   $ENV_FILE  >  <root>/<product>/.env (if present)  >  <root>/.env
resolve_env_file() {
  local product="${1:-}" root
  root="$(resolve_project_dir)"
  if [ -n "${ENV_FILE:-}" ]; then echo "$ENV_FILE"; return; fi
  if [ -n "$product" ] && [ -f "$root/$product/.env" ]; then echo "$root/$product/.env"; return; fi
  echo "$root/.env"
}

# Resolve the tooling-WRITTEN generated state file for a product. A run against an external environment
# (E2E_ENV) has a store of its own, so it never reads nor writes a local run's. Mirrors resolveStateFile.
resolve_state_file() {
  local product="${1:?product required}" root env
  root="$(resolve_project_dir)"
  if [ -n "${GENERATED_STATE_FILE:-}" ]; then echo "$GENERATED_STATE_FILE"; return; fi
  env="$(env_selected)" || return 1
  if [ -n "$env" ]; then echo "$root/$product/runtime/env-$env/generated.json"; return; fi
  echo "$root/$product/runtime/generated.json"
}

# Run ensure-prerequisites.sh once per invocation tree (verify JDK/solo/kubectl/
# helm + create the kind cluster). The flag is exported so child create-network /
# stage processes that would otherwise re-run it become no-ops.
ensure_prerequisites() {
  [ -n "${E2E_PREREQS_DONE:-}" ] && return 0
  echo "=== Step: Ensure prerequisites ==="
  # Source this so its resolved JAVA_HOME remains available to the Gradle
  # invocations that follow in the calling setup process.
  # shellcheck source=SCRIPTDIR/ensure-prerequisites.sh
  source "$HELPERS_DIR/ensure-prerequisites.sh"
  export E2E_PREREQS_DONE=1
}

# Prominent, log-scannable banner for a pipeline stage boundary. Usage:
#   stage_banner <n> <name>
# The middle line keeps the `=== STAGE N: name ===` format the CI step parser
# (.github/scripts/run-setup.sh) matches; the surrounding rows make the stage
# transition impossible to miss in the live logs.
stage_banner() {
  printf '\n'
  echo "============================================================================"
  echo "=== ⭐ STAGE $1: $2"
  echo "============================================================================"
}

stage_completed_banner() {
  printf '\n'
  echo "============================================================================"
  echo "=== ✅ STAGE $1 COMPLETED"
  echo "============================================================================"
}

stage_skipped_banner() {
  printf '\n'
  echo "============================================================================"
  echo "=== ❎ STAGE $1 SKIPPED"
  echo "============================================================================"
}

# Return success when the product network list contains the requested network.
has_net() {
  local network="${1:-}" networks="${2:-${NETWORKS:-}}"
  [ -n "$network" ] || return 1
  if [ -z "$networks" ]; then
    echo "has_net: warning - networks not provided and NETWORKS is unset/empty" >&2
    return 1
  fi
  echo " $networks " | grep -q " $network "
}

# CLPR_WIRING is `plan.ts wiring` (clpr/lib/wiring/run.ts): what the run wires on the
# wiring primitives, one line each:
#   core <network> <evm|hiero>
#   pair <a> <b> <channel>=<id key>,…
#   relay <release> <on> <peer> <signing key var> <service key> <rpc url> <chain id> <proof type> <id key>,… [<hop cap>]

# Print "<network> <evm|hiero>" for each core the run wires, in wiring order.
wired_cores() {
  printf '%s\n' "${CLPR_WIRING:-}" | awk '$1 == "core" { print $2, $3 }'
}

# Print each relay a generated pair installs: the fields after `relay`, in wiring order.
wired_relays() {
  printf '%s\n' "${CLPR_WIRING:-}" | awk '$1 == "relay" { $1 = ""; sub(/^ /, ""); print }'
}

# Print "<a> <b>" for each pair the run wires, in wiring order.
wired_pairs() {
  printf '%s\n' "${CLPR_WIRING:-}" | awk '$1 == "pair" { print $2, $3 }'
}

# Return success when the run wires the pair <a> <b>, in either order.
has_pair() {
  wired_pairs | grep -qx -e "$1 $2" -e "$2 $1"
}

# Print "<channel> <id>" for each channel the run opens on the pair <a> <b>, `main` first, with the
# id read from the env key CLPR_WIRING names. A channel whose id isn't set is left out.
wired_channels() {
  local entry name key
  for entry in $(printf '%s\n' "${CLPR_WIRING:-}" | awk -v a="$1" -v b="$2" \
    '$1 == "pair" && (($2 == a && $3 == b) || ($2 == b && $3 == a)) { gsub(",", " ", $4); print $4 }'); do
    name="${entry%%=*}" key="${entry#*=}"
    [ -n "${!key:-}" ] && echo "$name ${!key}"
  done
  return 0
}

# Source a .env file with automatic export. Values already set by the caller
# take precedence, matching normal dotenv semantics and allowing CI/one-off
# shell overrides to win over stale local config. Safe no-op if the file is
# absent. The variables of a registered external environment (STAGING_*, …)
# that the file sets are left out, so an environment's keys never reach a local
# run; the caller's own stay. Mirrors loadDefaultEnv in shared/lib/env-scope.ts.
source_env() {
  local env_file="$1" line key i rc before prefixes name prefix
  local -a inherited_keys=() inherited_values=()
  if [ -f "$env_file" ]; then
    before="$(compgen -v)"
    while IFS= read -r line || [ -n "$line" ]; do
      if [[ "$line" =~ ^[[:space:]]*(export[[:space:]]+)?([A-Za-z_][A-Za-z0-9_]*)[[:space:]]*= ]]; then
        key="${BASH_REMATCH[2]}"
        if [ "${!key+x}" = "x" ]; then
          inherited_keys+=("$key")
          inherited_values+=("${!key}")
        fi
      fi
    done < "$env_file"

    set -a
    # shellcheck disable=SC1090
    source "$env_file" || { rc=$?; set +a; return "$rc"; }
    set +a

    for ((i = 0; i < ${#inherited_keys[@]}; i++)); do
      printf -v "${inherited_keys[$i]}" '%s' "${inherited_values[$i]}"
      export "${inherited_keys[$i]}"
    done

    # E2E_ENV selects an environment from the shell or --env only: a .env that sets it would switch a run it
    # wasn't asked to switch, after set-env-vars.sh's guard has let it through.
    prefixes="$(environment_prefixes)" || return 1
    for name in $(compgen -v); do
      printf '%s\n' "$before" | grep -qx -- "$name" && continue
      if [ "$name" = "E2E_ENV" ]; then unset "$name"; continue; fi
      for prefix in $prefixes; do
        if [[ "$name" == "$prefix"* ]]; then unset "$name"; fi
      done
    done
  fi
}

# The variable prefix of each registered external environment, one per line. The ids come from the .env
# templates (docs/scenario-catalog/environments/<id>.env.example), which catalog:check keeps one per entry of catalog/environments.ts.
environment_prefixes() {
  local root file
  root="$(resolve_project_dir)"
  for file in "$root"/docs/scenario-catalog/environments/*.env.example; do
    [ -e "$file" ] || continue
    env_prefix "$(basename "$file" .env.example)" || return 1
    echo
  done
}

# The environment id E2E_ENV selects, trimmed: empty on a local run (E2E_ENV unset or blank). Fails on an id that
# can't be one, before it reaches a path or a prefix. Mirrors environmentIdOf in shared/lib/paths.ts.
env_selected() {
  local id="${E2E_ENV:-}"
  id="${id#"${id%%[![:space:]]*}"}"
  id="${id%"${id##*[![:space:]]}"}"
  [ -n "$id" ] || return 0
  env_prefix "$id" > /dev/null || return 1
  printf '%s' "$id"
}

# The prefix of an external environment's variables: `staging` -> `STAGING_`, `testnet-eu` -> `TESTNET_EU_`.
# Fails on an id that can't make one. Mirrors envPrefix in shared/lib/env-scope.ts.
env_prefix() {
  local id="$1"
  if [[ ! "$id" =~ ^[a-z][a-z0-9-]*$ ]]; then
    echo "invalid environment id \"$id\": use lowercase letters, digits and dashes, starting with a letter" >&2
    return 1
  fi
  printf '%s_' "$(printf '%s' "$id" | tr 'a-z-' 'A-Z_')"
}

# Print the lines of an env file that assign a variable of environment <id>, prefix stripped:
# `STAGING_FOO=1` becomes `FOO=1` for `staging`. Every other line is dropped, so no unprefixed variable
# comes through.
scoped_env_lines() {
  local file="$1" prefix
  prefix="$(env_prefix "$2")" || return 1
  [ -f "$file" ] || return 0
  awk -v p="$prefix" '
    {
      if (match($0, /^[[:space:]]*(export[[:space:]]+)?/)) { head = substr($0, 1, RLENGTH); rest = substr($0, RLENGTH + 1) }
      name = substr(rest, length(p) + 1)
      # <PREFIX>E2E_ENV would select an environment from the file: only the shell or --env selects one.
      if (index(rest, p) == 1 && name ~ /^[A-Za-z_][A-Za-z0-9_]*[[:space:]]*=/ && name !~ /^E2E_ENV[[:space:]]*=/) print head name
    }' "$file"
}

# Load an env file for external environment <id> (E2E_ENV): the file's prefixed variables, then the
# shell's, prefix stripped, both over an unprefixed shell variable of the same name. Nothing unprefixed
# comes from the file. Mirrors loadEnvFile in shared/lib/env-scope.ts.
source_env_scoped() {
  local file="$1" id="$2" prefix tmp name rc=0
  prefix="$(env_prefix "$id")" || return 1
  tmp="$(mktemp)"
  scoped_env_lines "$file" "$id" > "$tmp"
  set -a
  # shellcheck disable=SC1090
  source "$tmp" || rc=$?
  set +a
  rm -f "$tmp"
  [ "$rc" -eq 0 ] || return "$rc"
  for name in $(compgen -e); do
    if [[ "$name" == "$prefix"?* && "$name" != "${prefix}E2E_ENV" ]]; then export "${name#"$prefix"}=${!name}"; fi
  done
}

# Read a value from the generated state store via jq. Usage:
#   state_get "$STATE_FILE" '.networks.besu1.clprServiceAddress'
# Prints empty string (not "null") when absent.
state_get() {
  local file="$1" query="$2"
  [ -f "$file" ] || { echo ""; return; }
  jq -r "$query // empty" "$file" 2>/dev/null || echo ""
}

# Acquire a lock for state store writes using a lock-directory protocol shared
# with shared/lib/state.ts, so shell and TS writers coordinate on one mechanism.
state_lock_acquire() {
  local file="$1"
  local timeout_sec="${STATE_LOCK_TIMEOUT_SEC:-30}"
  local lock_dir="${file}.lock"
  local start_ts now_ts

  start_ts="$(date +%s)"
  while ! mkdir "$lock_dir" 2>/dev/null; do
    now_ts="$(date +%s)"
    if [ $((now_ts - start_ts)) -ge "$timeout_sec" ]; then
      echo "state_lock_acquire: timed out acquiring lock on $file" >&2
      return 1
    fi
    sleep 0.1
  done
}

state_lock_release() {
  local file="$1"
  local lock_dir="${file}.lock"
  rmdir "$lock_dir" 2>/dev/null || true
}

# Write a single generated key/value into the store's flat `values` bucket (the
# shell analogue of updateEnv). Also exports it for the current shell. Replaces
# the old upsert_env — the user's .env is never written.
state_set_value() {
  local file="$1" key="$2" value="$3" tmp
  command -v jq >/dev/null 2>&1 || { echo "state_set_value: jq required" >&2; return 1; }
  state_lock_acquire "$file"
  mkdir -p "$(dirname "$file")"
  [ -f "$file" ] || echo '{"networks":{},"scenarios":{},"values":{}}' > "$file"
  tmp="$(mktemp)"
  if ! jq --arg k "$key" --arg v "$value" '.values[$k]=$v' "$file" > "$tmp"; then
    rm -f "$tmp"
    state_lock_release "$file"
    return 1
  fi
  mv "$tmp" "$file"
  state_lock_release "$file"
  export "$key=$value"
}

# Export the generated store's flat `values` bucket into the environment so shell
# readers (and child processes) see generated addresses/ids without the user's
# .env being written. No-op if the store or jq is absent.
source_generated_values() {
  local file="$1" k v
  [ -f "$file" ] || return 0
  command -v jq >/dev/null 2>&1 || return 0
  while IFS='=' read -r k v; do
    [ -n "$k" ] && export "$k=$v"
  done < <(jq -r '(.values // {}) | to_entries[] | "\(.key)=\(.value)"' "$file" 2>/dev/null)
}

# Start a detached, SUPERVISED kubectl port-forward in the background, wait for
# the port to bind, and save the supervisor PID to pid_file. Sets
# PORT_FORWARD_PID on return.
#
# A plain `kubectl port-forward` is fragile: it binds to a single pod chosen at
# start and does NOT follow a rollout, so a relay roll (rollout restart) or a
# long idle silently kills the tunnel and peers get "Connection refused". To
# survive both, we run kubectl inside a supervisor loop that relaunches it
# whenever it exits. The supervisor keeps the literal "port-forward" and the port
# in its argv (via the "port-forward-supervisor" $0 and the positional port args)
# so teardown's `pkill -f "port-forward.*<port>"` still matches it, and a
# TERM/INT trap kills the current kubectl child and stops the loop so teardown
# does not race a restart. The supervisor also self-exits if the API server
# becomes unreachable, so a fast `kind delete cluster` (instead of teardown.sh)
# still cleans up the host-side supervisors instead of leaving them respawning.
#
# An optional 8th argument binds the forward to that address instead of localhost
# (kubectl's --address): the Hiero advertised ClusterIP, which loopback_alias_add
# puts on the host's loopback interface.
start_port_forward() {
  local description="$1" target="$2" local_port="$3" remote_port="$4" namespace="$5" log_file="$6" pid_file="$7" bind_addr="${8:-}"
  mkdir -p "$(dirname "$log_file")"
  # Retire any previous supervisor for this forward (same pid_file) before
  # clearing the port, otherwise the old supervisor would just respawn kubectl
  # and fight the new one — e.g. the base relay's 9545 forward is (re)started
  # both in the components stage and again after the connections-stage roll.
  stop_port_forward "$pid_file"
  kill_port "$local_port" "$bind_addr"
  echo "Starting supervised kubectl port-forward $target ${local_port}:${remote_port} (-n $namespace)${bind_addr:+ on $bind_addr}..."
  # shellcheck disable=SC2016
  # The supervisor and its stdout both only append to the log; nothing reads it.
  # shellcheck disable=SC2094
  nohup bash -c '
    trap "kill \"\$kpf\" 2>/dev/null; rm -f \"\$8\" 2>/dev/null; exit 0" TERM INT
    while :; do
      kubectl port-forward "$2" "$3:$4" -n "$5" ${9:+--address "$9"} >>"$6" 2>&1 &
      kpf=$!
      wait "$kpf"; rc=$?
      # If the API server is unreachable (e.g. `kind delete cluster` used as a
      # fast reset instead of teardown), stop supervising and exit so we do not
      # linger respawning kubectl against a dead cluster. Two quick probes avoid
      # bailing on a transient blip during a normal pod roll (where the API
      # server stays up and the first probe already passes).
      if ! kubectl cluster-info --request-timeout=3s >/dev/null 2>&1 \
         && { sleep 1; ! kubectl cluster-info --request-timeout=3s >/dev/null 2>&1; }; then
        echo "[port-forward-supervisor] $1 $3:$4 cluster unreachable; exiting (last rc=$rc)" >>"$6"
        rm -f "$8"
        exit 0
      fi
      echo "[port-forward-supervisor] $1 $3:$4 exited (rc=$rc); restarting in ${7}s" >>"$6"
      sleep "$7"
    done
  ' port-forward-supervisor "$description" "$target" "$local_port" "$remote_port" "$namespace" "$log_file" "$PORT_FORWARD_RESTART_SEC" "$pid_file" "$bind_addr" </dev/null >>"$log_file" 2>&1 &
  PORT_FORWARD_PID=$!
  echo "$PORT_FORWARD_PID" > "$pid_file"
  echo "$description port-forward supervisor PID: $PORT_FORWARD_PID (log: $log_file)"
  sleep "$PORT_FORWARD_SETTLE_SEC"
  if ! nc -z "${bind_addr:-127.0.0.1}" "$local_port" 2>/dev/null; then
    echo "Warning: $description port-forward not responding on ${bind_addr:-127.0.0.1}:${local_port} (supervisor PID $PORT_FORWARD_PID)"
    tail -10 "$log_file" || true
  fi
}

# Stop a supervised port-forward started with start_port_forward, given its
# pid_file. TERM lets the supervisor's trap kill its kubectl child and exit
# cleanly. Guards against PID recycling by confirming the process is actually one
# of our supervisors before signalling. Safe no-op if the pid_file is absent.
stop_port_forward() {
  local pid_file="$1" pid
  [ -f "$pid_file" ] || return 0
  pid="$(cat "$pid_file" 2>/dev/null)"
  if [ -n "$pid" ] && ps -p "$pid" -o command= 2>/dev/null | grep -q "port-forward-supervisor"; then
    kill "$pid" 2>/dev/null || true
  fi
  rm -f "$pid_file"
}

# The file that records the loopback alias, so teardown can remove it after the
# generated state is gone.
LOOPBACK_ALIAS_FILE="${LOOPBACK_ALIAS_FILE:-/tmp/clpr-e2e-loopback-alias}"

# Put <ip> (a /32) on the host's loopback interface, so a host process can reach a
# cluster IP that a port-forward bound with --address serves. Needs root: sudo is
# passwordless on CI runners, and a local run is asked once. Idempotent.
loopback_alias_add() {
  local ip="$1"
  case "$(uname -s)" in
    Darwin) sudo ifconfig lo0 alias "$ip" 255.255.255.255 ;;
    *) ip addr show dev lo | grep -q "inet ${ip}/" || sudo ip addr add "${ip}/32" dev lo ;;
  esac || { echo "Failed to alias $ip on the loopback interface" >&2; return 1; }
  echo "$ip" > "$LOOPBACK_ALIAS_FILE"
}

# Remove the alias loopback_alias_add recorded. Safe no-op if none.
loopback_alias_remove() {
  [ -f "$LOOPBACK_ALIAS_FILE" ] || return 0
  local ip
  ip="$(cat "$LOOPBACK_ALIAS_FILE" 2>/dev/null)"
  if [ -n "$ip" ]; then
    case "$(uname -s)" in
      Darwin) sudo ifconfig lo0 -alias "$ip" 2>/dev/null || true ;;
      *) sudo ip addr del "${ip}/32" dev lo 2>/dev/null || true ;;
    esac
    echo "Removed the loopback alias $ip."
  fi
  rm -f "$LOOPBACK_ALIAS_FILE"
}

# Kill any process listening on the given local port. Safe no-op if none.
# Only listeners: a bare `lsof -ti :<port>` also returns processes merely
# connected to the port — including Docker Desktop's com.docker.backend, which
# proxies container connections to host ports (seen on the relay's 9545) — and
# SIGKILLing that takes down the whole cluster.
kill_port() {
  local port="$1" addr="${2:-}" pids
  pids=$(lsof -ti "tcp${addr:+@$addr}:${port}" -sTCP:LISTEN 2>/dev/null || true)
  if [ -n "$pids" ]; then
    echo "  Killing stale process(es) on port ${port}: $pids"
    # shellcheck disable=SC2086
    kill -9 $pids 2>/dev/null || true
  fi
}

# Removes the block node and the ConfigMap that seeds the mirror importer's ledger id. Both are tied
# to one genesis, so a kept cluster must not carry them into the next run (helm leaves the
# StatefulSet PVCs behind, which would replay old blocks into a new network).
destroy_block_node() {
  local namespace="$1" deployment="$2" cluster_ref="$3" block_node_pvcs pvc
  if helm list -n "$namespace" --short 2>/dev/null | grep -qE '^block-node-1$'; then
    solo block node destroy --deployment "$deployment" --cluster-ref "$cluster_ref" -q --force 2>/dev/null \
      || echo "  block node destroy returned non-zero, continuing"
    helm uninstall block-node-1 --namespace "$namespace" 2>/dev/null || true
  else
    echo "  no prior block node to destroy"
  fi
  block_node_pvcs=$(kubectl get pvc --namespace "$namespace" --no-headers -o custom-columns=NAME:.metadata.name 2>/dev/null \
    | grep -E -- '-block-node-1-0$' || true)
  for pvc in $block_node_pvcs; do
    kubectl delete pvc "$pvc" --namespace "$namespace" --ignore-not-found
  done
  kubectl delete configmap ledger-id-publication --namespace "$namespace" --ignore-not-found 2>/dev/null || true
}

# ── Sibling-repo ref resolution ────────────────────────────────────────────
# shared/e2e-refs.json is the single source of truth for which git ref each
# sibling repo uses, for both local runs and CI. A branch value means "track the
# latest remote tip"; a tag or a full 40-hex SHA means "pin exactly". A repo
# whose resolved value is "SKIP" (or SKIP_CHECKOUTS=1 globally) is left on disk
# as-is. Refs resolve highest → lowest precedence:
#   1. legacy per-repo *_REF env var (_e2e_legacy_ref_var; compat shim — removed
#      once CI is migrated off resolve-refs.ts's $GITHUB_ENV emission)
#   2. shared/e2e-refs.local.json overlay (gitignored per-dev overrides; also
#      what CI writes via resolve-refs.ts)
#   3. shared/e2e-refs.json baseline (committed)

# The external sibling repos, in a fixed order. Space-separated (no bash-4 arrays — the
# scripts must run on macOS's bash 3.2). The Hiero network builds from
# hiero-consensus-node, checked out at HIERO_DIR and overridden by HIERO_REF.
# clpr-smart-contracts and clpr-evm-endpoint are directories of the mono-repo
# (e2e_in_repo_dir): never fetched, checked out or work-cloned, the run builds
# their working trees in place.
E2E_REPOS="hiero-consensus-node"

# A "pin" is a full 40-hex commit SHA; anything else is a branch/tag to track.
# Same classification as resolve-refs.ts's SHA_RE.
_E2E_SHA_RE='^[0-9a-f]{40}$'

e2e_refs_file()       { echo "$(resolve_project_dir)/shared/e2e-refs.json"; }
e2e_refs_local_file() { echo "$(resolve_project_dir)/shared/e2e-refs.local.json"; }

# GitHub owner/name a repo key comes from when no `$repositories` entry names one:
# hiero-ledger/<repo>. Keep in step with defaultRepositoryOf in resolve-refs.ts.
e2e_default_repo_slug() {
  echo "hiero-ledger/$1"
}

# GitHub owner/name for a repo key: the one a `$repositories` object names for it,
# in the e2e-refs.local.json overlay first and then in e2e-refs.json, e.g. a fork:
#   "$repositories": { "hiero-consensus-node": "my-org/hiero-consensus-node" }
# else e2e_default_repo_slug.
e2e_repo_slug() {
  local file slug
  for file in "$(e2e_refs_local_file)" "$(e2e_refs_file)"; do
    [ -f "$file" ] || continue
    slug="$(jq -r --arg r "$1" '(.["$repositories"] // {})[$r] // empty' "$file" 2>/dev/null)" || slug=""
    [ -n "$slug" ] || continue
    case "$slug" in
      */*) echo "$slug"; return 0 ;;
      *)   echo "e2e_repo_slug: $file's \$repositories names '$slug' for $1, which is not an owner/name" >&2
           return 1 ;;
    esac
  done
  e2e_default_repo_slug "$1"
}

# The name part of a repo key's GitHub repository. A sibling checkout next to the
# mono-repo and a work clone are named after it, so a checkout of another repository with
# the same branch names never stands in for it.
e2e_repo_name() {
  local slug
  slug="$(e2e_repo_slug "$1")" || return 1
  echo "${slug##*/}"
}

# The GitHub owner/name a checkout's origin points at, or nothing when the origin is
# not a GitHub URL (a work clone made from a local checkout has a local path).
_e2e_origin_slug() {
  local url
  url="$(git -C "$1" remote get-url origin 2>/dev/null)" || return 0
  case "$url" in
    git@github.com:*)         url="${url#git@github.com:}" ;;
    ssh://git@github.com/*)   url="${url#ssh://git@github.com/}" ;;
    https://github.com/*)     url="${url#https://github.com/}" ;;
    https://*@github.com/*)   url="${url#https://*@github.com/}" ;;
    *)                        return 0 ;;
  esac
  url="${url%/}"
  echo "${url%.git}"
}

# Fails when a repo key's checkout at <dir> has a GitHub origin whose repository name
# differs from the one the refs files build the repo from. Both Hiero repositories
# have release branches of the same names, so a checkout of the other one would
# otherwise build its branch without an error. The owner may differ (a fork), and an
# origin that isn't on GitHub passes.
e2e_check_origin() {
  local dir="$1" repo="$2" origin want
  origin="$(_e2e_origin_slug "$dir")"
  [ -n "$origin" ] || return 0
  want="$(e2e_repo_name "$repo")" || return 1
  if [ "$(printf '%s' "${origin##*/}" | tr '[:upper:]' '[:lower:]')" != "$(printf '%s' "$want" | tr '[:upper:]' '[:lower:]')" ]; then
    echo "  ✗ $repo: $dir is a checkout of $origin, but the refs files build $repo from $(e2e_repo_slug "$repo")." >&2
    echo "     Point its *_DIR at a checkout of $(e2e_repo_slug "$repo"), or run setup from the deploy stage or earlier so it makes the work clone." >&2
    return 1
  fi
}

# Default release tag of a component that verifies the Hiero network's TSS block proofs:
# `mirror` (Mirror Node) or `block-node`. hiero-consensus-node's TSS library (3.23.0, 64-byte
# ledger ids, WRAPS block proofs) needs Mirror >= v0.166.0-rc1 and block node >= v0.45.0-rc4
# (TSS 3.22.0, which verifies the same way). MN_RELEASE_TAG / BN_RELEASE_TAG still override.
e2e_hiero_component_tag() {
  case "$1" in
    mirror)     echo "v0.166.0-rc1" ;;
    block-node) echo "v0.45.0-rc4" ;;
    *) echo "e2e_hiero_component_tag: no $1 tag" >&2; return 1 ;;
  esac
}

# Legacy per-repo override env var for a repo key (compat shim).
_e2e_legacy_ref_var() {
  case "$1" in
    hiero-consensus-node)     echo "HIERO_REF" ;;
    *)                        echo "" ;;
  esac
}

# The mono-repo directory of an in-repo sibling (clpr-smart-contracts, clpr-evm-endpoint), or nothing
# for an external one. Mirrors IN_REPO_SIBLINGS in shared/lib/paths.ts.
e2e_in_repo_dir() {
  case "$1" in
    clpr-smart-contracts) echo "ledgers/evm" ;;
    clpr-evm-endpoint)    echo "core/endpoint" ;;
    *)                    echo "" ;;
  esac
}

# The directory external siblings are checked out in: the mono-repo's parent, so a
# checkout sits next to the mono-repo, never inside it.
e2e_siblings_parent_dir() {
  (cd "${PROJECT_DIR:-$(resolve_project_dir)}/../../../.." && pwd)
}

# Working-tree directory for a repo key. Prefers the *_DIR export from
# set-env-vars.sh; falls back to the in-repo directory, or to
# <mono-repo parent>/<repository name> (e2e_repo_name), when that isn't sourced.
e2e_repo_dir() {
  local repo="$1" d="" in_repo
  case "$repo" in
    clpr-evm-endpoint)        d="${CLPR_EVM_ENDPOINT_DIR:-}" ;;
    hiero-consensus-node)     d="${HIERO_DIR:-}" ;;
    clpr-smart-contracts)     d="${CLPR_SMART_CONTRACTS_DIR:-}" ;;
    *)                        d="" ;;
  esac
  in_repo="$(e2e_in_repo_dir "$repo")"
  [ -n "$d" ] || [ -z "$in_repo" ] || d="$(cd "$(resolve_project_dir)/../../.." && pwd)/$in_repo"
  [ -n "$d" ] || d="$(e2e_siblings_parent_dir)/$(e2e_repo_name "$repo")"
  echo "$d"
}

# Validate that the refs files parse. Idempotent + pure — safe to call from
# concurrent stages. Fails fast on malformed JSON rather than silently ignoring.
load_e2e_refs() {
  local base overlay
  base="$(e2e_refs_file)"
  [ -f "$base" ] || { echo "load_e2e_refs: baseline $base not found" >&2; return 1; }
  jq empty "$base" >/dev/null 2>&1 || { echo "load_e2e_refs: $base is not valid JSON" >&2; return 1; }
  overlay="$(e2e_refs_local_file)"
  if [ -f "$overlay" ]; then
    jq empty "$overlay" >/dev/null 2>&1 || { echo "load_e2e_refs: overlay $overlay is not valid JSON" >&2; return 1; }
  fi
  return 0
}

# Echo the effective ref for a repo key (a branch/tag, a 40-hex SHA, or "SKIP").
resolve_ref() {
  local repo="$1" legacy_var legacy_val overlay base val
  [ "${SKIP_CHECKOUTS:-0}" = "1" ] && { echo "SKIP"; return 0; }

  legacy_var="$(_e2e_legacy_ref_var "$repo")"
  if [ -n "$legacy_var" ]; then
    legacy_val="${!legacy_var:-}"
    if [ -n "$legacy_val" ]; then echo "$legacy_val"; return 0; fi
  fi

  overlay="$(e2e_refs_local_file)"
  if [ -f "$overlay" ]; then
    val="$(jq -r --arg k "$repo" '.[$k] // empty' "$overlay")"
    if [ -n "$val" ]; then echo "$val"; return 0; fi
  fi

  base="$(e2e_refs_file)"
  val="$(jq -r --arg k "$repo" '.[$k] // empty' "$base")"
  if [ -z "$val" ]; then
    echo "resolve_ref: no ref for '$repo' in $base (and no override set)" >&2
    return 1
  fi
  echo "$val"
}

# Robustly check out a resolved ref into a sibling repo's working tree.
#   $1 dir    absolute path to the repo (must already be cloned)
#   $2 ref    a branch/tag name, a full 40-hex SHA pin, or "SKIP"
#   $3 label  human label for messages
# - SKIP / SKIP_CHECKOUTS=1: leave the working tree as-is, no network.
# - branch/tag: fetch, then attach the local branch to origin's tip (so the
#   downstream branch guards still see a real branch). A dirty tree, or a local
#   branch carrying commits not on origin, is LEFT AS-IS with a warning (an
#   implicit "mid-development" override) — never clobbered.
# - 40-hex SHA: fetch that object (deepening a shallow clone if needed) and
#   check it out detached; refuse if the tree is dirty (would clobber work).
# - Always verify HEAD landed where asked for a pin; fail loudly otherwise.
# Explicit error handling throughout — does not rely on ambient `set -e`.
checkout_ref() {
  local dir="$1" ref="$2" label="$3"

  if [ "${SKIP_CHECKOUTS:-0}" = "1" ] || [ "$ref" = "SKIP" ]; then
    echo "  $label: SKIP — using working tree in $dir as-is"
    return 0
  fi
  if [ ! -d "$dir/.git" ]; then
    echo "  ✗ $label: repo not cloned at $dir — clone it first" >&2
    return 1
  fi
  case " $E2E_REPOS " in
    *" $label "*) e2e_check_origin "$dir" "$label" || return 1 ;;
  esac

  local offline=0
  [[ "${OFFLINE_MODE:-0}" -eq 0 ]] || offline=1

  git -C "$dir" update-index -q --refresh 2>/dev/null || true
  local dirty=0
  git -C "$dir" diff-index --quiet HEAD -- 2>/dev/null || dirty=1

  # Only mutate the working tree when the commit actually needs to change. If
  # the repo is ALREADY at the resolved ref, leave it alone — even if dirty:
  # setup can rewrite tracked files in a sibling every run, so a dirty tree on a re-run is expected and must not block. A
  # dirty tree only aborts when we'd have to move to a different commit (where
  # the dirt might be real work we'd clobber). SKIP / SKIP_CHECKOUTS (handled
  # above) is the way to keep a tree as-is even when the commit would change.
  local head_sha
  head_sha="$(git -C "$dir" rev-parse HEAD 2>/dev/null || echo "")"

  if [[ "$ref" =~ $_E2E_SHA_RE ]]; then
    # ── SHA pin ──
    if [ "$head_sha" != "$ref" ]; then
      if [ "$dirty" -eq 1 ]; then
        echo "  ✗ $label: $dir has uncommitted changes; cannot move to pinned ${ref:0:12}." >&2
        echo "     Stash/commit, or set \"$label\": \"SKIP\" in e2e-refs.local.json (or SKIP_CHECKOUTS=1)." >&2
        return 1
      fi
      if [ "$offline" -eq 0 ] && ! git -C "$dir" cat-file -e "${ref}^{commit}" 2>/dev/null; then
        echo "  $label: fetching pinned commit ${ref:0:12} into $dir..."
        if ! git -C "$dir" fetch --quiet --no-tags origin "$ref" 2>/dev/null; then
          # SHA isn't an advertised tip; deepen/unshallow to locate it.
          if [ -f "$dir/.git/shallow" ]; then
            git -C "$dir" fetch --quiet --unshallow origin 2>/dev/null || true
          else
            git -C "$dir" fetch --quiet origin 2>/dev/null || true
          fi
        fi
      fi
      if ! git -C "$dir" cat-file -e "${ref}^{commit}" 2>/dev/null; then
        echo "  ✗ $label: pinned commit $ref not found in $dir after fetch" >&2
        return 1
      fi
      echo "  $label: checking out pinned commit ${ref:0:12} (detached) in $dir..."
      git -C "$dir" checkout --quiet --detach "$ref" || {
        echo "  ✗ $label: failed to check out $ref in $dir" >&2; return 1; }
    fi
  else
    # ── branch/tag: advance to the latest remote tip ──
    echo "  $label: tracking '$ref' in $dir..."
    if [ "$offline" -eq 0 ]; then
      git -C "$dir" fetch --quiet origin || {
        echo "  ✗ $label: git fetch failed in $dir" >&2; return 1; }
    fi
    if git -C "$dir" show-ref --verify --quiet "refs/remotes/origin/$ref"; then
      local target
      target="$(git -C "$dir" rev-parse "refs/remotes/origin/$ref" 2>/dev/null || echo "")"
      if [ -n "$target" ] && [ "$head_sha" != "$target" ]; then
        if [ "$dirty" -eq 1 ]; then
          echo "  ✗ $label: $dir has uncommitted changes; cannot update to '$ref' (${target:0:12})." >&2
          echo "     Commit/stash them, or set \"$label\": \"SKIP\" in e2e-refs.local.json (or SKIP_CHECKOUTS=1)." >&2
          return 1
        fi
        if git -C "$dir" show-ref --verify --quiet "refs/heads/$ref" \
           && ! git -C "$dir" merge-base --is-ancestor "refs/heads/$ref" "refs/remotes/origin/$ref" 2>/dev/null; then
          echo "  ✗ $label: local branch '$ref' has commits not on origin/$ref; refusing to discard them." >&2
          echo "     Push them, or set \"$label\": \"SKIP\" in e2e-refs.local.json (or SKIP_CHECKOUTS=1)." >&2
          return 1
        fi
        git -C "$dir" checkout --quiet -B "$ref" "origin/$ref" || {
          echo "  ✗ $label: checkout of origin/$ref failed in $dir" >&2; return 1; }
      fi
    else
      # Tag or other non-branch ref → detached checkout of exactly that ref. The
      # fetch above brings a tag only when it points into a fetched branch.
      if [ "$offline" -eq 0 ] && ! git -C "$dir" show-ref --verify --quiet "refs/tags/$ref"; then
        git -C "$dir" fetch --quiet --no-tags origin "refs/tags/$ref:refs/tags/$ref" 2>/dev/null || true
      fi
      local tag_sha
      tag_sha="$(git -C "$dir" rev-parse "${ref}^{commit}" 2>/dev/null || echo "")"
      if [ -z "$tag_sha" ] || [ "$head_sha" != "$tag_sha" ]; then
        if [ "$dirty" -eq 1 ]; then
          echo "  ✗ $label: $dir has uncommitted changes; cannot check out '$ref'." >&2
          echo "     Commit/stash them, or set \"$label\": \"SKIP\" in e2e-refs.local.json (or SKIP_CHECKOUTS=1)." >&2
          return 1
        fi
        git -C "$dir" checkout --quiet --detach "$ref" || {
          echo "  ✗ $label: checkout of '$ref' failed in $dir" >&2; return 1; }
      fi
    fi
  fi

  # ── Post-checkout HEAD verification (re-read: checkout may have moved HEAD) ──
  head_sha="$(git -C "$dir" rev-parse HEAD 2>/dev/null || echo "")"
  if [[ "$ref" =~ $_E2E_SHA_RE ]]; then
    [ "$head_sha" = "$ref" ] || {
      echo "  ✗ $label: HEAD is ${head_sha:-<none>}, expected pinned $ref" >&2; return 1; }
  elif git -C "$dir" show-ref --verify --quiet "refs/remotes/origin/$ref"; then
    local tip
    tip="$(git -C "$dir" rev-parse "refs/remotes/origin/$ref" 2>/dev/null || echo "")"
    [ -z "$tip" ] || [ "$head_sha" = "$tip" ] || {
      echo "  ✗ $label: HEAD ${head_sha:0:12} is not at origin/$ref tip ${tip:0:12}" >&2; return 1; }
  fi
  echo "  $label: HEAD at ${head_sha:0:12} ($ref)"
  return 0
}

# Bring every cloned sibling to its resolved ref up front — before any
# Docker/Helm/network work — so a repo that can't reach its ref (dirty tree,
# unpushed local commits, missing/invalid ref, fetch failure) aborts the run in
# seconds instead of failing deep into a long setup. This is the ONLY thing that
# updates repos not otherwise touched by a stage (e.g. clpr-smart-contracts),
# so `main` genuinely tracks the latest tip. The only way to hold a working tree
# as-is is an explicit per-repo "SKIP" (or SKIP_CHECKOUTS=1). A repo that isn't
# cloned yet is skipped here (its stage's checkout handles the clone).
sync_all_refs() {
  if [ "${SKIP_CHECKOUTS:-0}" = "1" ]; then
    echo "SKIP_CHECKOUTS=1 — leaving all sibling working trees as-is"
    return 0
  fi
  load_e2e_refs || return 1
  local repo ref dir bad=0
  echo "Syncing sibling repos to $(e2e_refs_file)..."
  for repo in $E2E_REPOS; do
    ref="$(resolve_ref "$repo")" || { bad=1; continue; }
    dir="$(e2e_repo_dir "$repo")"
    if [ "$ref" = "SKIP" ]; then
      echo "  $repo: SKIP (working tree as-is)"
      continue
    fi
    if [ ! -d "$dir/.git" ]; then
      echo "  $repo: not cloned ($dir) — skipping"
      continue
    fi
    checkout_ref "$dir" "$ref" "$repo" || bad=1
  done
  [ "$bad" -eq 0 ] || {
    echo "sync_all_refs: one or more sibling repos could not be brought to their e2e-refs.json ref — aborting before setup" >&2
    return 1; }
}

# The commit a branch or tag names in a checkout: its origin branch, else its tag.
# Empty when neither exists.
_e2e_remote_ref_sha() {
  git -C "$1" rev-parse --verify --quiet "refs/remotes/origin/$2^{commit}" 2>/dev/null \
    || git -C "$1" rev-parse --verify --quiet "refs/tags/$2^{commit}" 2>/dev/null \
    || true
}

# Sync work clones of each sibling repo and override their *_DIR vars (CLPR_*_DIR,
# HIERO_DIR) to point at them.
# Work clones live under shared/runtime/work-clones/<repository name> and are reused
# across runs when the ref has not changed — preserving build artifacts (Gradle, forge,
# Docker) so unchanged repos do not trigger a full rebuild. A fresh clone is only
# created when the source has advanced to a different commit.
#
# Each resolved *_DIR is persisted to the generated state store (via
# state_set_value), not just exported for this process — a later, separate
# invocation (e.g. a bare `npm run clpr:test`) re-sources set-env-vars.sh in a
# fresh shell and needs to find the same work clone, not fall back to the
# sibling-next-to-the-mono-repo default (which may not exist or be built).
#
# Source for each clone is resolved via three-tier fallback:
#   1. explicit *_DIR env var       →  clone --local, use the dev's local state as-is
#                                       (test local/unpushed changes; no GitHub fetch)
#   2. sibling next to the mono-repo →  clone --local, then pull the latest branch tip
#                                       from GitHub. The sibling is fetched (refs +
#                                       objects only) but never checked out — its
#                                       working tree stays untouched.
#   3. no local copy                →  clone from GitHub (or reuse the existing
#                                       work clone in place, via an incremental
#                                       fetch, when it's already at the target ref)
# checkout_ref is run on fresh clones to reach the resolved ref.
create_work_clones() {
  if [ "${SKIP_CHECKOUTS:-0}" = "1" ]; then
    echo "SKIP_CHECKOUTS=1 — leaving all sibling working trees as-is"
    return 0
  fi
  load_e2e_refs || return 1

  local work_root="${CLPR_E2E_WORK_DIR:-${SHARED_RUNTIME_DIR:-$PROJECT_DIR/shared/runtime}/work-clones}"
  mkdir -p "$work_root"

  local parent_dir
  parent_dir="$(e2e_siblings_parent_dir)"

  # shellcheck disable=SC2206 # one word per repo
  local repos=($E2E_REPOS)
  local bad=0

  echo "Syncing work clones in $work_root..."
  for repo in "${repos[@]}"; do
    local ref dir var name work_clone work_clone_ok clone_source source_sha work_head
    ref="$(resolve_ref "$repo")" || { bad=1; continue; }
    [ "$ref" = "SKIP" ] && { echo "  $repo: SKIP"; continue; }

    # The sibling checkout and the work clone are named after the repository the refs
    # files build the repo from (e2e_repo_name), so the work clones of two repositories
    # with the same branch names sit side by side and keep their build outputs.
    name="$(e2e_repo_name "$repo")" || { bad=1; continue; }
    dir="$(e2e_repo_dir "$repo")"
    work_clone="$work_root/$name"

    case "$repo" in
      hiero-consensus-node)     var=HIERO_DIR ;;
    esac

    local tier offline github_url
    offline=0
    [[ "${OFFLINE_MODE:-0}" -eq 0 ]] || offline=1
    github_url="git@github.com:$(e2e_repo_slug "$repo").git"

    # ── Tier resolution ───────────────────────────────────────────────────────
    #   1 = explicit *_DIR override      → clone --local, use as-is (local commits)
    #   2 = sibling next to the mono-repo → clone --local + pull latest from GitHub
    #   3 = no local copy                → clone from GitHub
    # A *_DIR under the work root is not an override: it is the value a previous run
    # persisted to the generated state store. Treating the work clone itself as tier 1
    # would make a moved ref delete it and then try to clone from it, and treating
    # another repository's work clone (left by a run that builds the repo from
    # elsewhere) as tier 1 would build that repository.
    if [ "$dir" != "$parent_dir/$repo" ] && [ "$dir" != "$parent_dir/$name" ] \
       && [ "${dir#"$work_root"/}" = "$dir" ] && [ -d "$dir/.git" ]; then
      tier=1; clone_source="$dir"
    elif [ -d "$parent_dir/$name/.git" ]; then
      tier=2; clone_source="$parent_dir/$name"
    else
      tier=3; clone_source="$github_url"
    fi
    if [ "$tier" -ne 3 ]; then
      e2e_check_origin "$clone_source" "$repo" || { bad=1; continue; }
    fi
    # A work clone of another repository is cloned afresh, never fetched or reused.
    work_clone_ok=0
    if [ -d "$work_clone/.git" ] && e2e_check_origin "$work_clone" "$repo" 2>/dev/null; then
      work_clone_ok=1
    fi

    # ── Tier 2: refresh the sibling's remote-tracking refs from GitHub so the
    # work clone lands on the latest branch tip. Fetch touches refs/objects only;
    # the sibling's working tree and checked-out branch are never modified.
    if [ "$tier" -eq 2 ] && [ "$offline" -eq 0 ]; then
      git -C "$clone_source" fetch --quiet origin 2>/dev/null \
        || echo "  $repo: warning — fetch of $clone_source failed; using its cached refs"
    fi

    # ── Tier 3: refresh the existing work clone's own remote-tracking refs
    # from GitHub in place (a cheap incremental fetch, not a re-clone) so the
    # reuse check below can compare against the real tip. There's no separate
    # local source to check the tip against for tier 3 — the work clone IS the
    # only local copy, and its origin already points at GitHub (set at initial
    # clone time; never repointed for this tier).
    if [ "$tier" -eq 3 ] && [ "$offline" -eq 0 ] && [ "$work_clone_ok" -eq 1 ]; then
      git -C "$work_clone" fetch --quiet origin 2>/dev/null \
        || echo "  $repo: warning — fetch of $work_clone failed; will re-clone"
    fi

    # ── Reuse check ────────────────────────────────────────────────────────────
    # Skip re-cloning when the work clone is already at the target commit,
    # preserving build artifacts from the previous run. The target is: the pinned
    # SHA; for tier 2 the sibling's (freshly fetched) origin tip; for tier 1 the
    # developer's local branch tip; for tier 3 the work clone's own (freshly
    # fetched) origin tip. A tag is found under refs/tags rather than as an origin branch.
    if [ "$work_clone_ok" -eq 1 ]; then
      work_head="$(git -C "$work_clone" rev-parse HEAD 2>/dev/null || echo "")"
      if [[ "$ref" =~ $_E2E_SHA_RE ]]; then
        source_sha="$ref"
      elif [ "$tier" -eq 2 ]; then
        source_sha="$(_e2e_remote_ref_sha "$clone_source" "$ref")"
      elif [ "$tier" -eq 3 ]; then
        source_sha="$(_e2e_remote_ref_sha "$work_clone" "$ref")"
      else
        source_sha="$(git -C "$clone_source" rev-parse "$ref" 2>/dev/null || echo "")"
      fi
      if [ -n "$work_head" ] && [ -n "$source_sha" ] && [ "$work_head" = "$source_sha" ]; then
        echo "  $repo: unchanged at ${work_head:0:12} — reusing"
        state_set_value "$STATE_FILE" "$var" "$work_clone"
        continue
      fi
    fi

    # ── Fresh clone ───────────────────────────────────────────────────────────
    rm -rf "$work_clone"
    if [ "$tier" -ne 3 ]; then
      echo "  $repo: cloning from $clone_source..."
      git clone --local --quiet "$clone_source" "$work_clone" \
        || { echo "  ✗ $repo: local clone failed" >&2; bad=1; continue; }
      # Tier 2 tracks GitHub: repoint origin so checkout_ref fetches the delta and
      # lands on the real origin/<ref>. Tier 1 stays pinned to the dev's local repo.
      if [ "$tier" -eq 2 ] && [ "$offline" -eq 0 ]; then
        git -C "$work_clone" remote set-url origin "$github_url" 2>/dev/null || true
      fi
    else
      echo "  $repo: no local copy found, cloning from GitHub..."
      git clone --quiet "$clone_source" "$work_clone" \
        || { echo "  ✗ $repo: GitHub clone failed" >&2; bad=1; continue; }
    fi

    if [ -f "$work_clone/.gitmodules" ]; then
      git -C "$work_clone" config --file .gitmodules --get-regexp '^submodule\..*\.path$' 2>/dev/null \
        | awk '{print $2}' \
        | while read -r sub_path; do
            git -C "$work_clone" -c protocol.file.allow=always \
              submodule update --init --recursive --quiet -- "$sub_path" 2>/dev/null || true
          done
    fi

    checkout_ref "$work_clone" "$ref" "$repo" || { bad=1; continue; }
    state_set_value "$STATE_FILE" "$var" "$work_clone"
    echo "  $repo: ready at $work_clone"
  done

  [ "$bad" -eq 0 ] || {
    echo "create_work_clones: one or more repos failed — aborting before setup" >&2
    return 1
  }
}

# Bring every cloned sibling to its e2e-refs.json ref up front (before any
# Docker/Helm/network work) so a stale/dirty/diverged repo or a bad ref aborts
# in seconds, not deep into a long setup. GitHub Actions checks the siblings
# out itself, so this is local-only.
sync_work_clones() {
  if isRunningAsGitHubActions; then
    echo "=== Step: Skipping sibling repo sync (GitHub Actions) ==="
    return 0
  fi
  echo "=== Step: Create fresh work clones from e2e-refs.json ==="
  create_work_clones
}

# Install clpr-e2e's and clpr-smart-contracts' npm dependencies in parallel.
# Reads PROJECT_DIR and CLPR_SMART_CONTRACTS_DIR (set-env-vars.sh).
install_npm_dependencies() {
  echo "=== Step: Install npm dependencies ==="
  (
    cd "$PROJECT_DIR"
    npm run install:safe
  ) &
  local install_main_pid="$!"
  # clpr-smart-contracts ships its own package.json (viem, etc.) and must be
  # installed independently — clpr-e2e's npm run install:safe does not reach sibling repos.
  (
    cd "$CLPR_SMART_CONTRACTS_DIR"
    npm ci
  ) &
  local install_sc_pid="$!"
  local install_rc=0
  wait "$install_main_pid" || install_rc=$?
  wait "$install_sc_pid" || install_rc=$?
  if [ "$install_rc" -ne 0 ]; then
    echo "Dependency installation failed." >&2
    return "$install_rc"
  fi
}

# Wrap `docker buildx build` with up to 3 attempts, pruning the BuildKit cache
# between attempts to evict partial blobs from a flaky registry mirror.
docker_buildx_build() {
  local attempt
  for attempt in 1 2 3; do
    if docker buildx build "$@"; then
      return 0
    fi
    if [ "$attempt" -lt 3 ]; then
      echo "  docker buildx build failed (attempt $attempt/3) — pruning BuildKit cache and retrying..."
      docker buildx prune -f 2>&1 || true
    fi
  done
  echo "  docker buildx build failed after 3 attempts"
  return 1
}

# The image a chart deploys, from the image.repository and image.tag of its values.yaml, or from the
# image block under another top-level key (`chart_image_ref <chart> postgres` reads postgres.image). A
# repository that names no registry (hyperledger/besu) gets Docker Hub spelled out; one that does is used as-is.
chart_image_ref() {
  local values="$SHARED_CHARTS_DIR/$1/values.yaml" block="${2:-}" repo tag
  local -a scope=(-v block="$block")
  # With a block, the image keys sit one level deeper: under `<block>:` then `  image:`.
  # shellcheck disable=SC2016
  local select='
    !block && /^image:/ {f=1; next}
    block && $0 == block ":" {b=1; next}
    block && b && /^[^ #]/ {b=0; f=0}
    block && b && /^  image:/ {f=1; next}
    f && (block ? /^  [^ #]/ : /^[^ #]/) {f=0}
  '
  repo="$(awk "${scope[@]}" "$select"' f && $1 == "repository:" {print $2; exit}' "$values")"
  tag="$(awk "${scope[@]}" "$select"' f && $1 == "tag:" {gsub(/"/, "", $2); print $2; exit}' "$values")"
  if [ -z "$repo" ] || [ -z "$tag" ]; then
    echo "Error: could not read ${block:+$block.}image.repository/${block:+$block.}image.tag from $values" >&2
    return 1
  fi
  case "${repo%%/*}" in
    *.*|*:*|localhost) echo "${repo}:${tag}" ;;
    *)                 echo "docker.io/${repo}:${tag}" ;;
  esac
}

# Load a registry image into the kind cluster 'solo'. The multi-arch manifest is flattened to the host
# platform first, else `kind load` fails on the containerd image store ("content digest <other-arch> not
# found"). With OFFLINE_MODE=1 it reuses the image an earlier online run left in the local Docker store.
load_registry_image_into_kind() {
  local image="$1"
  if [ "${OFFLINE_MODE:-0}" -eq 1 ]; then
    if ! docker image inspect "$image" >/dev/null 2>&1; then
      echo "Error: OFFLINE_MODE=1 but ${image} is not in the local Docker image store; run setup once online to pull it." >&2
      return 1
    fi
  else
    docker pull "$image"
    echo "FROM ${image}" | docker_buildx_build --load -t "$image" -
  fi
  kind load docker-image "$image" --name solo
}

# Print a `java -cp` / `javac -cp` value exposing <yahcli_jar>'s classes to the GenYahcliPem*
# helpers. A flat shadow jar is its own classpath. hiero-consensus-node's
# fatModuleJar nests each module under <layout>/<module>/ behind its own launcher
# (build.jenesis.launcher), which plain -cp can't see: extract those dirs once per jar checksum
# under shared/runtime/yahcli-classpath/ and list them. <layout> is `jars` from launcher 0.6.5
# (java-module-packaging 1.3.1) and `modulepath` before it.
yahcli_helper_classpath() {
  local jar="$1" root key dir cp="" m layout=""
  for m in jars modulepath; do
    if unzip -l "$jar" "$m/*" >/dev/null 2>&1; then layout="$m"; break; fi
  done
  if [ -z "$layout" ]; then
    printf '%s\n' "$jar"
    return 0
  fi
  root="${SHARED_RUNTIME_DIR:-$PROJECT_DIR/shared/runtime}/yahcli-classpath"
  key=$(cksum < "$jar" | awk '{print $1 "-" $2}')
  dir="$root/$key"
  mkdir -p "$root"
  # Concurrent runs can share the extraction; the first extraction of a ~200 MB jar outlasts
  # the default 30s lock timeout.
  STATE_LOCK_TIMEOUT_SEC=300 state_lock_acquire "$dir" || return 1
  if [ ! -f "$dir/.complete" ]; then
    rm -rf "$dir"
    unzip -q "$jar" "$layout/*" -d "$dir" || { state_lock_release "$dir"; return 1; }
    touch "$dir/.complete"
    # Each rebuild changes the checksum and an extraction is ~700 MB: drop the older ones.
    for m in "$root"/*; do
      case "$m" in "$dir"|*.lock) ;; *) [ -e "$m.lock" ] || rm -rf "$m" ;; esac
    done
  fi
  state_lock_release "$dir"
  for m in "$dir"/"$layout"/*/; do
    cp="${cp:+$cp:}${m%/}"
  done
  printf '%s\n' "$cp"
}

# Write the genesis treasury (0.0.2) yahcli key to <keys_dir>/account2.{pem,pass}. Solo
# provisions 0.0.2 with the well-known Ed25519 genesis key shipped in the node repo's
# bootstrap data. Needs <node_repo>'s built yahcli.jar.
materialize_treasury_pem() {
  local node_repo="$1" keys_dir="$2"
  local genesis_key_file="$node_repo/hedera-node/data/onboard/GenesisPrivKey.txt"
  local yahcli_jar="$node_repo/hedera-node/yahcli/yahcli.jar"
  local gen_dir="$PROJECT_DIR/shared/lib" passphrase="swirlds" genesis_der_hex yahcli_cp
  [ -f "$genesis_key_file" ] || { echo "materialize_treasury_pem: $genesis_key_file not found" >&2; return 1; }
  [ -f "$yahcli_jar" ] || { echo "materialize_treasury_pem: $yahcli_jar not built yet" >&2; return 1; }
  yahcli_cp=$(yahcli_helper_classpath "$yahcli_jar") || return 1
  # Concurrent callers share the compiled helper class.
  state_lock_acquire "$gen_dir/GenYahcliPemEd25519.class" || return 1
  if [ ! -f "$gen_dir/GenYahcliPemEd25519.class" ] \
     || [ "$gen_dir/GenYahcliPemEd25519.java" -nt "$gen_dir/GenYahcliPemEd25519.class" ]; then
    javac -cp "$yahcli_cp" -d "$gen_dir" "$gen_dir/GenYahcliPemEd25519.java" \
      || { state_lock_release "$gen_dir/GenYahcliPemEd25519.class"; return 1; }
  fi
  state_lock_release "$gen_dir/GenYahcliPemEd25519.class"
  genesis_der_hex=$(tr -d '[:space:]' < "$genesis_key_file")
  mkdir -p "$keys_dir"
  # The last 32 bytes of the DER PKCS#8 encoding are the raw key.
  java -Dyahcli.log.dir="$RUN_LOGS_DIR" -cp "$yahcli_cp:$gen_dir" GenYahcliPemEd25519 \
    "${genesis_der_hex: -64}" "$keys_dir/account2.pem" "$passphrase" > /dev/null || return 1
  echo "$passphrase" > "$keys_dir/account2.pass"
}

# Print the elapsed time since the last call to this function (or since the script started if first call).
print_elapsed() {
    local now=$SECONDS
    local last=${LAST_CALL:-$now}
    local elapsed=$((now - last))
    LAST_CALL=$now
    if [[ $# -gt 0 && -n $1 ]]; then
        printf "=== ⏳ %d seconds elapsed %s\n" "$elapsed" "$1"
    fi
}

isRunningAsGitHubActions() {
  [ "${CI:-}" = "true" ] && [ -n "${GITHUB_RUN_ID:-}" ]
  return $?
}