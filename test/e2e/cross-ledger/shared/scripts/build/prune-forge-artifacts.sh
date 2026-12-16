#!/usr/bin/env bash
# prune-forge-artifacts.sh <forge project dir>
#
# Run right after `forge build`. Deletes each out/ artifact that the build's own cache file
# (cache/solidity-files-cache.json) no longer lists, so out/ holds only what the sources at
# this ref compile to.
#
# Why: CI restores a forge cache (cache/ + out/) through a restore key, i.e. one saved
# at another commit. When the commit under test deletes or renames a contract, forge drops the
# source from its cache file but keeps the old artifact in out/, and the deploy then loads it:
# a sibling PR deleting QBFTVerifier.sol passed a run because stage 3 deployed the stale
# out/QBFTVerifier.sol/QBFTVerifier.json. Pruning keeps the incremental build the restore key
# buys, which `forge clean` would throw away.
set -euo pipefail

dir="${1:?usage: prune-forge-artifacts.sh <forge project dir>}"
cache="$dir/cache/solidity-files-cache.json"
out="$dir/out"

[ -d "$out" ] || exit 0
[ -f "$cache" ] || { echo "prune-forge-artifacts: no $cache after the build; cannot tell stale artifacts apart" >&2; exit 1; }

# Artifact paths are relative to out/. The cache nests them per contract, solc version and
# profile, and the nesting has changed across forge releases, so take every *.json string.
live="$(jq -r '[.files[].artifacts | .. | strings | select(endswith(".json"))] | unique[]' "$cache")"
# An empty list means a cache format this doesn't read, not an empty project: don't wipe out/.
[ -n "$live" ] || { echo "prune-forge-artifacts: $cache lists no artifacts; not pruning" >&2; exit 1; }

pruned=0
while IFS= read -r artifact; do
  rel="${artifact#"$out"/}"
  if ! grep -qxF -- "$rel" <<< "$live"; then
    echo "prune-forge-artifacts: removing $rel (its source is gone)"
    rm -f "$artifact"
    pruned=$((pruned + 1))
  fi
done < <(find "$out" -path "$out/build-info" -prune -o -type f -name '*.json' -print)
find "$out" -mindepth 1 -type d -empty -delete
echo "prune-forge-artifacts: $pruned stale artifact(s) removed from $out"
