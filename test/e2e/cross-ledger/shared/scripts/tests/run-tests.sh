#!/usr/bin/env bash
# STAGE 6 (tests): run the selected scenarios' suites.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=SCRIPTDIR/../helpers/helpers.sh
source "$HERE/../helpers/helpers.sh"
# shellcheck source=SCRIPTDIR/../helpers/set-env-vars.sh
source "$HERE/../helpers/set-env-vars.sh" "${PRODUCT:-clpr}"

SCEN_CSV="${SCEN_CSV:-}"

# The product runner prints the stage 6 banners: it is also run on its own (npm run <product>:test, CI).
bash "$PROJECT_DIR/$PRODUCT/scripts/tests/run-${PRODUCT}-tests.sh" ${SCEN_CSV:+--scenarios "$SCEN_CSV"}