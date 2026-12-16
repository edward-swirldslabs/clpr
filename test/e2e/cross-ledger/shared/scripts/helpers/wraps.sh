#!/usr/bin/env bash
# Stage the TSS WRAPS artifacts (wraps-v1.0.0) that Solo reads from SOLO_WRAPS_KEY_PATH. Sourced
# (not run) after helpers.sh and set-env-vars.sh by create-network-hiero-single-node.sh and
# stage-wraps.sh.

export SOLO_WRAPS_KEY_PATH="${SOLO_WRAPS_KEY_PATH:-$HOME/.solo/cache/wraps-v1.0.0}"
export SOLO_WRAPS_SOURCE="${SOLO_WRAPS_SOURCE:-$SHARED_FIXTURES_DIR/wraps-v1.0.0}"
WRAPS_URL="${WRAPS_URL:-https://builds.hedera.com/tss/hiero/wraps/v1.0/wraps-v1.0.0.tar.gz}"

# decider_pp.bin is the 2 GB proving key. It is neither extracted nor copied, so Solo never uploads
# it: the node starts from a pre-built genesis that already holds the
# WRAPS proof and only needs it to build new proofs. Its application properties also disable the
# node's own download of it (tss.wrapsProvingKeyDownloadEnabled=false).
WRAPS_PROVING_KEY_FILE=decider_pp.bin

# The files Solo needs; also used to verify a staged SOLO_WRAPS_SOURCE is complete rather than
# just non-empty (a prior run's download can be killed mid-extraction, e.g. by a concurrent task's
# fail-fast cancellation, leaving a partial directory that would otherwise be trusted as-is).
WRAPS_REQUIRED_FILES=(decider_vp.bin nova_pp.bin nova_vp.bin)

wraps_source_is_complete() {
  local f
  for f in "${WRAPS_REQUIRED_FILES[@]}"; do
    [ -f "$SOLO_WRAPS_SOURCE/$f" ] || return 1
  done
}

# Streams the tarball into a sibling directory and renames it into place, so SOLO_WRAPS_SOURCE
# never exists half-extracted. A single top-level directory in the archive is stripped.
download_wraps_source() {
  local extract_dir="$SOLO_WRAPS_SOURCE.partial" entries
  rm -rf "$SOLO_WRAPS_SOURCE" "$extract_dir"
  mkdir -p "$extract_dir"
  curl --silent --show-error -fL --retry 3 "$WRAPS_URL" | tar -xz -C "$extract_dir" --exclude="$WRAPS_PROVING_KEY_FILE"
  entries=("$extract_dir"/*)
  if [ "${#entries[@]}" -eq 1 ] && [ -d "${entries[0]}" ]; then
    mv "${entries[0]}" "$SOLO_WRAPS_SOURCE"
    rmdir "$extract_dir"
  else
    mv "$extract_dir" "$SOLO_WRAPS_SOURCE"
  fi
}

# Downloads SOLO_WRAPS_SOURCE when it is missing or incomplete, then copies the required files
# into SOLO_WRAPS_KEY_PATH. Tasks that stage the same directory concurrently share a lock:
# whoever takes it first downloads, the others then find it complete. A download can take minutes. The body is a subshell so its EXIT trap releases the
# lock, even when a fail-fast cancellation kills it, without replacing the caller's trap.
stage_wraps_keys() (
  set -euo pipefail
  STATE_LOCK_TIMEOUT_SEC=900 state_lock_acquire "$SOLO_WRAPS_SOURCE" || return 1
  # shellcheck disable=SC2064
  trap "state_lock_release '$SOLO_WRAPS_SOURCE'" EXIT

  if ! wraps_source_is_complete; then
    echo "$SOLO_WRAPS_SOURCE is missing or incomplete. Downloading wraps-v1.0.0 from $WRAPS_URL..."
    download_wraps_source
    wraps_source_is_complete || { echo "wraps-v1.0.0 archive lacks a required file in $SOLO_WRAPS_SOURCE" >&2; return 1; }
  fi

  mkdir -p "$SOLO_WRAPS_KEY_PATH"
  # Solo uploads whatever allowed files the directory holds, so drop a key left by an earlier run.
  rm -f "$SOLO_WRAPS_KEY_PATH/$WRAPS_PROVING_KEY_FILE"
  echo "Copying wrap keys from $SOLO_WRAPS_SOURCE to $SOLO_WRAPS_KEY_PATH..."
  cp "${WRAPS_REQUIRED_FILES[@]/#/$SOLO_WRAPS_SOURCE/}" "$SOLO_WRAPS_KEY_PATH/"
)
