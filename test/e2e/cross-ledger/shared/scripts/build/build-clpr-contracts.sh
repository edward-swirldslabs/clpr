#!/usr/bin/env bash
# Build clpr-smart-contracts and this repo's CLPR test fixtures: a stage-3 (deploy) dependency of
# every product. Runs ahead of stage 3: in stage 1's idle window (setup-networks.sh), or in CI's
# background task before stage 1 (prepare-contracts.sh); stage 3 builds it itself only when neither did.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=SCRIPTDIR/../helpers/helpers.sh
source "$HERE/../helpers/helpers.sh"
# shellcheck source=SCRIPTDIR/../helpers/set-env-vars.sh
source "$HERE/../helpers/set-env-vars.sh" "${PRODUCT:-clpr}"

echo "=== Step: Build clpr-smart-contracts ==="
(cd "$CLPR_SMART_CONTRACTS_DIR" && npm run build:contracts)
bash "$HERE/prune-forge-artifacts.sh" "$CLPR_SMART_CONTRACTS_DIR"
# The fixtures project imports clpr-smart-contracts; its foundry.toml remapping
# points at the sibling checkout, which need not exist (work clones live under
# shared/runtime). Override it to the resolved CLPR_SMART_CONTRACTS_DIR so the
# fixtures build against the same contracts the rest of the pipeline uses.
echo "=== Step: Build CLPR test fixtures ==="
(cd "$PROJECT_DIR/clpr/test/fixtures/contracts" \
  && FOUNDRY_REMAPPINGS="clpr-smart-contracts/=$CLPR_SMART_CONTRACTS_DIR/service/" forge build -j 0)
echo "clpr-smart-contracts and CLPR test fixtures built."
