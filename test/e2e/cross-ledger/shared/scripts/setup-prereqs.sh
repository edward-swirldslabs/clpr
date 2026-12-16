#!/usr/bin/env bash
# Pre-stage preamble as a standalone entrypoint: verify prerequisites (kind
# cluster, toolchain), sync sibling repos (local dev only), and install npm
# dependencies.
#
# Used by the per-stage CI mode's dedicated "prerequisites" workflow step, so
# each stage step can skip the preamble via --skip-preamble. Single-invocation
# runs do the same work in-process in setup-scenarios.sh.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=SCRIPTDIR/helpers/helpers.sh
source "$HERE/helpers/helpers.sh"
PRODUCT="${PRODUCT:-${E2E_PRODUCT:-clpr}}"
PROJECT_DIR="$(resolve_project_dir)"

# shellcheck source=SCRIPTDIR/helpers/set-env-vars.sh
source "$HERE/helpers/set-env-vars.sh" "$PRODUCT"

ensure_prerequisites
sync_work_clones
install_npm_dependencies

# Later workflow steps run in fresh shells: hand them ensure_prerequisites'
# exports so their own ensure_prerequisites calls are no-ops.
if [ -n "${GITHUB_ENV:-}" ]; then
  {
    echo "E2E_PREREQS_DONE=1"
    echo "JAVA_HOME=$JAVA_HOME"
  } >> "$GITHUB_ENV"
  echo "$JAVA_HOME/bin" >> "${GITHUB_PATH:?GITHUB_PATH must be set alongside GITHUB_ENV}"
  # Foundry may have just been installed into ~/.foundry/bin by ensure-prerequisites.sh.
  if [ -d "$HOME/.foundry/bin" ]; then
    echo "$HOME/.foundry/bin" >> "$GITHUB_PATH"
  fi
fi
