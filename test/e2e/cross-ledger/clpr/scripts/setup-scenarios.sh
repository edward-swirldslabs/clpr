#!/usr/bin/env bash
# CLPR pipeline entry point (stages 1-6). Thin wrapper over the shared
# orchestrator. Run with no args for the full default CLPR set; scope with
# --scenarios / --networks; reuse an existing environment with
# --skip-networks --skip-components --start-at connections; dry-run with --print-plan.
set -euo pipefail
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PRODUCT=clpr exec bash "$DIR/../../shared/scripts/setup-scenarios.sh" "$@"
