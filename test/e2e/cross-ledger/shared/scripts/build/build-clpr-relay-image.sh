#!/usr/bin/env bash
# Build the clpr-relay (core/endpoint/) image and load it into the kind
# cluster. Network-independent — only needs the mono-repo's endpoint working
# tree and the kind cluster (already created by ensure_prerequisites).
# Self-contained so it can run either as a stage-1 task (overlapped with
# hiero1 bring-up) or as stage 2's own fallback build when stage 1 didn't
# already handle it.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=SCRIPTDIR/../helpers/helpers.sh
source "$HERE/../helpers/helpers.sh"
PRODUCT="${PRODUCT:-clpr}"
# shellcheck source=SCRIPTDIR/../helpers/set-env-vars.sh
source "$HERE/../helpers/set-env-vars.sh" "$PRODUCT"

# The endpoint is a directory of the mono-repo: its working tree builds as-is.

# Force a fresh tag so kind's containerd doesn't reuse an old cached image.
docker image rm clpr-relay:latest 2>/dev/null || true
# The build context is the mono-repo root: the ledger endpoint plugins live under ledgers/.
docker_buildx_build --load -t clpr-relay:latest -f "$CLPR_EVM_ENDPOINT_DIR/../../deploy/endpoint/Dockerfile" "$CLPR_EVM_ENDPOINT_DIR/../.."
echo "Loading clpr-relay:latest into kind cluster 'solo'..."
kind load docker-image clpr-relay:latest --name solo
