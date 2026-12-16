#!/usr/bin/env bash
# Installs the CI toolchain: Foundry, kubectl, helm, kind and the Solo CLI.
# The installs are independent, so they run concurrently; each one's output is
# printed as a block once it is done, to keep the log readable.
#
# Foundry's bin dir goes to $GITHUB_PATH for later steps. This script runs in a
# child process, so a caller that needs forge afterwards must put
# ~/.foundry/bin on its own PATH.
set -euo pipefail

SOLO_VERSION="0.94.0"

install_foundry() {
  curl -L https://foundry.paradigm.xyz | bash
  export PATH="$HOME/.foundry/bin:$PATH"
  foundryup
  echo "$HOME/.foundry/bin" >> "${GITHUB_PATH:?GITHUB_PATH must be set}"
  forge --version
}

install_kubectl() {
  local ver
  ver="$(curl -fsSL https://dl.k8s.io/release/stable.txt)"
  curl -fsSLo /tmp/kubectl "https://dl.k8s.io/release/${ver}/bin/linux/amd64/kubectl"
  sudo install -o root -g root -m 0755 /tmp/kubectl /usr/local/bin/kubectl
  kubectl version --client
}

install_helm() {
  curl -fsSL https://raw.githubusercontent.com/helm/helm/main/scripts/get-helm-3 | bash
  helm version --short
}

install_kind() {
  local ver
  ver="$(curl -fsSL https://api.github.com/repos/kubernetes-sigs/kind/releases/latest | jq -r .tag_name)"
  curl -fsSLo /tmp/kind "https://kind.sigs.k8s.io/dl/${ver}/kind-linux-amd64"
  chmod +x /tmp/kind
  sudo mv /tmp/kind /usr/local/bin/kind
  kind version
}

install_solo() {
  npm install -g "@hiero-ledger/solo@${SOLO_VERSION}"
  solo --version
}

log_dir="$(mktemp -d)"
tools=(foundry kubectl helm kind solo)
pids=()
for tool in "${tools[@]}"; do
  "install_${tool}" > "$log_dir/$tool.log" 2>&1 &
  pids+=("$!")
done

failed=0
for i in "${!tools[@]}"; do
  tool="${tools[$i]}"
  if wait "${pids[$i]}"; then status="ok"; else status="FAILED"; failed=1; fi
  echo "::group::install ${tool} (${status})"
  cat "$log_dir/$tool.log"
  echo "::endgroup::"
done
rm -rf "$log_dir"

[ "$failed" -eq 0 ] || { echo "::error::toolchain install failed" >&2; exit 1; }
