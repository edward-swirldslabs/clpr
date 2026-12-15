#!/usr/bin/env bash
# Local entry point (npm run clpr:coverage): collect the
# coverage inputs from the live environment, then analyze them.
#
#   run-coverage.sh clpr [--scenarios ids]
#
# Writes <product>/runtime/coverage/{coverage.json,index.html,summary.md}.
# CI runs the two halves as separate workflow steps instead.
set -euo pipefail

PRODUCT="${1:-}"
case "$PRODUCT" in
  clpr) ;;
  *) echo "usage: run-coverage.sh clpr [--scenarios ids]" >&2; exit 2 ;;
esac
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_DIR="$(cd "$SCRIPT_DIR/../../.." && pwd)"
# shellcheck source=SCRIPTDIR/../lib/test-results.sh
source "$PROJECT_DIR/shared/scripts/lib/test-results.sh"

bash "$SCRIPT_DIR/collect.sh" "$@"
INPUTS="$(coverage_inputs_dir "$PRODUCT")"
OUT="$PROJECT_DIR/$PRODUCT/runtime/coverage"
"$PROJECT_DIR/node_modules/.bin/tsx" "$SCRIPT_DIR/analyze.ts" --inputs "$INPUTS" --out "$OUT" >/dev/null
cat "$OUT/summary.md"
echo ""
echo "Report: $OUT/index.html"
