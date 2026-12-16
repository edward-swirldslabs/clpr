#!/usr/bin/env bash
# CLPR stage 2 — build + load the clpr-evm-endpoint relay image. Thin entry
# point over the shared implementation.
set -euo pipefail
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PRODUCT=clpr exec bash "$DIR/../../../shared/scripts/components/setup-components.sh" "$@"
