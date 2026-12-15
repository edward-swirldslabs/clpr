#!/usr/bin/env bash
# Tear down the shared environment (kind cluster is shared across products).
# TEARDOWN_NUKE=1 for a square-one reset.
set -euo pipefail
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
exec bash "$DIR/../../../shared/scripts/teardown/teardown.sh" "$@"
