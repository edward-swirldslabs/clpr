#!/usr/bin/env bash
# CLPR stage 1 — set up the chain networks. Thin entry point over the shared
# implementation; run `--print-plan` for a dry run. Default networks come from
# the CLPR scenario catalog (hiero1, besu1, besu2, ...).
set -euo pipefail
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PRODUCT=clpr exec bash "$DIR/../../../shared/scripts/networks/setup-networks.sh" "$@"
