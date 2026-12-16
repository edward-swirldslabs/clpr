#!/usr/bin/env bash
# Stage the TSS WRAPS keys into SOLO_WRAPS_KEY_PATH, nothing else. The CI workflow starts it in
# the background before the setup steps so the download overlaps them; the hiero1 task then
# waits on the same lock, or finds the files complete. Idempotent.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=SCRIPTDIR/../helpers/helpers.sh
source "$SCRIPT_DIR/../helpers/helpers.sh"
# shellcheck source=SCRIPTDIR/../helpers/set-env-vars.sh
source "$SCRIPT_DIR/../helpers/set-env-vars.sh" "${PRODUCT:-clpr}"
# shellcheck source=SCRIPTDIR/../helpers/wraps.sh
source "$SCRIPT_DIR/../helpers/wraps.sh"

stage_wraps_keys
