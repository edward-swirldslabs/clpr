#!/usr/bin/env bash
# Prints the JSON list of caches the e2e workflow restores and saves (the
# `entries` input of .github/actions/bg-cache): the Gradle caches when
# hiero-consensus-node is checked out, and the forge cache of the in-repo
# smart contracts. The keys are the ones the actions/cache steps used. The
# gradle-deps paths are not (see below), so that cache starts from a fresh entry.
#
# Inputs (env): OS_NAME, SIBLINGS (resolve-refs.ts's list), and when
# hiero-consensus-node is present: HIERO_GRADLE_VERSION, GRADLE_DEPS_HASH_HIERO,
# SHA_HIERO. For the forge cache: SHA_CLPR_SMART_CONTRACTS (the commit the
# smart contracts are built from) and SMART_CONTRACTS_PATH (their directory,
# relative to the workspace). No forge cache when SHA_CLPR_SMART_CONTRACTS is blank.
#
# Gradle gets two caches because they change at different rates:
#   - gradle-deps: dependencies and the wrapper, keyed on the build files;
#     the build cache lives in the other entry, and is left out of this one;
#   - gradle-build-cache: task outputs, keyed on the sibling SHA so every commit
#     saves a fresh entry that restore-keys brings back.
set -euo pipefail

: "${OS_NAME:?OS_NAME must be set}"
: "${SIBLINGS:?SIBLINGS must be set}"

has_sibling() { jq -e --arg repo "$1" 'any(.[]; .repo == $repo)' <<< "$SIBLINGS" > /dev/null; }

entries='[]'
# add_entry <name> <key> <restore keys as a JSON array> <path>...
add_entry() {
  local name="$1" key="$2" restore_keys="$3"
  shift 3
  entries="$(jq -c --arg name "$name" --arg key "$key" --argjson restoreKeys "$restore_keys" \
    '. + [{name: $name, paths: $ARGS.positional, key: $key, restoreKeys: $restoreKeys}]' \
    --args "$@" <<< "$entries")"
}

if has_sibling hiero-consensus-node; then
  : "${HIERO_GRADLE_VERSION:?}" "${GRADLE_DEPS_HASH_HIERO:?}" "${SHA_HIERO:?}"

  # The paths keep their "~": the cache action expands it, and the cache version hashes the paths as written.
  # The cache action globs with implicitDescendants off, so "~/.gradle/caches" matches only that
  # directory, and tar then takes all of it: a "!" pattern naming build-cache-1 removes nothing.
  # Matching the children ("caches/*") is what lets the "!" pattern drop that one.
  # shellcheck disable=SC2088
  deps_prefix="${OS_NAME}-gradle-deps-${HIERO_GRADLE_VERSION}-"
  add_entry gradle-deps "${deps_prefix}${GRADLE_DEPS_HASH_HIERO}" \
    "$(jq -cn --arg a "$deps_prefix" --arg b "${OS_NAME}-gradle-deps-" '[$a, $b]')" \
    "~/.gradle/caches/*" "!~/.gradle/caches/build-cache-1" "~/.gradle/wrapper"
  add_entry gradle-build-cache "${OS_NAME}-gradle-build-cache-${SHA_HIERO}" \
    "$(jq -cn --arg a "${OS_NAME}-gradle-build-cache-" '[$a]')" \
    "~/.gradle/caches/build-cache-1"
fi

# add_forge_entry <name> <repo> <sha>
# Without the restore key a new commit finds no entry and forge compiles everything again (minutes);
# with it forge starts from the newest cache and recompiles what changed.
# An entry from another commit can hold artifacts of contracts this commit deleted: each build that
# uses one runs shared/scripts/build/prune-forge-artifacts.sh after forge build to drop them.
add_forge_entry() {
  add_entry "$1" "${OS_NAME}-forge-cache-$3" "$(jq -cn --arg a "${OS_NAME}-forge-cache-" '[$a]')" "$2/cache" "$2/out"
}
if [ -n "${SHA_CLPR_SMART_CONTRACTS:-}" ]; then
  add_forge_entry forge-smart-contracts "${SMART_CONTRACTS_PATH:?}" "$SHA_CLPR_SMART_CONTRACTS"
fi

echo "$entries"
