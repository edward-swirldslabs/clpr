#!/usr/bin/env bash
# Ensure the local prerequisites for the e2e pipeline: verify JDK 25 / solo /
# kubectl / helm v3 are present, then CREATE the kind cluster 'solo' if absent
# (RECREATE_CLUSTER=true forces a destructive recreate). Named "ensure" because
# it provisions the cluster, not just checks. Run once via ensure_prerequisites().

set -euo pipefail
# Guard clause to prevent multiple sourcing
[[ -n "${_GUARD_ENSURE_PREREQUISITES_SOURCED:-}" ]] && echo "ensure-prerequisites.sh already sourced." && return 0
_GUARD_ENSURE_PREREQUISITES_SOURCED=1

# Check Nodejs 24
if ! command -v node >/dev/null 2>&1; then
  echo "Error: node not found."
  echo "       macOS:   brew install node@24"
  echo "       Linux:   https://nodejs.org/en/download/package-manager/"
  exit 1
fi
NODE_MAJOR=$(node --version | grep -oE 'v[0-9]+' | head -1 | tr -d 'v')
if [[ "${NODE_MAJOR}" != "24" ]]; then
  echo "Error: Nodejs v24 required but found $(node --version)."
  echo "       macOS:   brew install node@24"
  echo "       Linux:   https://nodejs.org/en/download/package-manager/"
  exit 1
fi

# Initialize JAVA_HOME early to avoid unbound variable errors with set -u
export JAVA_HOME="${JAVA_HOME:-}"

# Check Nodejs 24
if ! command -v node >/dev/null 2>&1; then
  echo "Error: node not found."
  echo "       macOS:   brew install node@24"
  echo "       Linux:   https://nodejs.org/en/download/package-manager/"
  exit 1
fi
NODE_MAJOR=$(node --version | grep -oE 'v[0-9]+' | head -1 | tr -d 'v')
if [[ "${NODE_MAJOR}" != "24" ]]; then
  echo "Error: Nodejs v24 required but found $(node --version)."
  echo "       macOS:   brew install node@24"
  echo "       Linux:   https://nodejs.org/en/download/package-manager/"
  exit 1
fi

# Initialize JAVA_HOME early to avoid unbound variable errors with set -u
export JAVA_HOME="${JAVA_HOME:-}"
# This file is sourced by the product setup scripts, so $0 names the caller
# (for example clpr/scripts/setup-scenarios.sh), not this helper. Resolve
# adjacent assets from BASH_SOURCE to keep fresh clones and arbitrary cwd values
# independent of the caller's location.
PREREQUISITES_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
KIND_CONFIG_FILE="${KIND_CONFIG_FILE:-${PREREQUISITES_DIR}/kind-config.yaml}"

# Resolve JDK 25 up-front. Every gradlew invocation below honours JAVA_HOME;
# on macOS `/usr/bin/java` is just a stub that errors with "Unable to locate a
# Java Runtime" when no JDK is registered, so we must point JAVA_HOME at a real
# install before any gradlew runs (relay, hiero, yahcli).
if [[ ! -x "${JAVA_HOME}/bin/javac" ]]; then
  # Resolve a real JDK 25 WITHOUT ever invoking macOS's /usr/bin/java stub: in a
  # non-interactive shell it blocks on a GUI "install Java" prompt (hanging setup
  # indefinitely) instead of failing. The user is NOT expected to have JAVA_HOME
  # set — we resolve it here (mirroring what actions/setup-java does in CI).

  # 1) macOS: java_home reports real JDK install paths directly (never a stub).
  if [[ -x /usr/libexec/java_home ]]; then
    JAVA_HOME="$(/usr/libexec/java_home -v 25 2>/dev/null || echo "")"
  fi

  # 2) Common install locations (Linux + macOS).
  if [[ ! -x "${JAVA_HOME}/bin/javac" ]]; then
    for jdk_path in \
      "/Library/Java/JavaVirtualMachines/temurin-25.jdk/Contents/Home" \
      "/opt/homebrew/opt/openjdk@25/libexec/openjdk.jdk/Contents/Home" \
      "/usr/lib/jvm/java-25-openjdk-amd64" \
      "/usr/lib/jvm/temurin-25" \
      "/usr/local/opt/openjdk@25"; do
      if [[ -x "${jdk_path}/bin/javac" ]]; then
        JAVA_HOME="${jdk_path}"
        break
      fi
    done
  fi

  # 3) Last resort: derive from javac on PATH — but never the macOS stub
  #    (/usr/bin/javac → JAVA_HOME=/usr → /usr/bin/java, which hangs). The
  #    sibling `java` here is a real binary, so `-version` is safe to probe.
  if [[ ! -x "${JAVA_HOME}/bin/javac" ]] && command -v javac >/dev/null 2>&1; then
    JAVAC_BIN="$(command -v javac)"
    if [[ "${JAVAC_BIN}" != "/usr/bin/javac" ]]; then
      CAND="$(cd "$(dirname "${JAVAC_BIN}")/.." 2>/dev/null && pwd)"
      if [[ -x "${CAND}/bin/java" ]] && "${CAND}/bin/java" -version 2>&1 | grep -q '25\.'; then
        JAVA_HOME="${CAND}"
      fi
    fi
  fi

  if [[ ! -x "${JAVA_HOME}/bin/javac" ]]; then
    echo "Error: JDK 25 not found."
    echo "       Please install JDK 25 or set JAVA_HOME to an existing JDK 25 install."
    echo "       macOS:   brew install openjdk@25"
    echo "       Linux:   https://adoptium.net/temurin/releases/?version=25"
    exit 1
  fi
fi

# Put the resolved JDK first on PATH so bare `java`/`javac` (used below and by
# every gradlew invocation) always hit this JDK — never macOS's stub, which
# would otherwise hang the `javac`-match check below the same way.
case ":${PATH}:" in
  *":${JAVA_HOME}/bin:"*) : ;;
  *) PATH="${JAVA_HOME}/bin:${PATH}" ;;
esac
export JAVA_HOME PATH
echo "JAVA_HOME: $JAVA_HOME"

# Sanity check: javac on PATH now resolves to the JDK 25 we selected.
if [[ "$("${JAVA_HOME}/bin/javac" -version 2>&1)" != "$(javac -version 2>&1)" ]]; then
  echo "Error: javac on PATH does not match JAVA_HOME."
  echo "       PATH javac: $(javac -version 2>&1)"
  echo "       JAVA_HOME javac: $("${JAVA_HOME}/bin/javac" -version 2>&1)"
  echo "       Fix: export PATH=\"\$JAVA_HOME/bin:\$PATH\""
  exit 1
fi

if ! command -v solo >/dev/null 2>&1; then
  echo "Error: solo CLI not found."
  echo "       Install with: npm install -g @hiero-ledger/solo@0.94.0"
  exit 1
fi
echo "Solo version: $(solo --version 2>&1 | grep Version | awk '{print $3}')"

if ! command -v kubectl >/dev/null 2>&1; then
  echo "Error: kubectl not found."
  echo "       macOS:   brew install kubectl"
  echo "       Linux:   https://kubernetes.io/docs/tasks/tools/install-kubectl-linux/"
  exit 1
fi

if ! command -v helm >/dev/null 2>&1; then
  echo "Error: helm v3 not found."
  echo "       macOS:   brew install helm@3 && brew link helm@3 --force"
  echo "       Linux:   https://helm.sh/docs/intro/install/"
  exit 1
fi

HELM_MAJOR=$(helm version --short 2>/dev/null | grep -oE 'v[0-9]+' | head -1 | tr -d 'v')
if [[ "${HELM_MAJOR}" != "3" ]]; then
  echo "Error: helm v3 required but found $(helm version --short 2>/dev/null | grep -oE 'v[0-9]+\.[0-9]+\.[0-9]+' | head -1)."
  echo "       Solo expects Helm v3 output format — Helm v4 changed the JSON schema."
  echo "       macOS (keep v4, switch default):"
  echo "         brew install helm@3 && brew unlink helm && brew link helm@3 --force"
  echo "       macOS (remove v4 entirely):"
  echo "         brew uninstall helm && brew install helm@3 && brew link helm@3 --force"
  echo "       Linux:   https://github.com/helm/helm/releases?q=v3"
  exit 1
fi

if ! command -v kind >/dev/null 2>&1; then
  echo "Error: kind not found."
  echo "       macOS:   brew install kind"
  echo "       Linux:   https://kind.sigs.k8s.io/docs/user/quick-start/#installation"
  exit 1
fi

if ! command -v jq >/dev/null 2>&1; then
  echo "Error: jq not found."
  echo "       macOS:   brew install jq"
  echo "       Linux:   https://jqlang.org/download/"
  exit 1
fi

if command -v forge >/dev/null 2>&1; then
  echo "Foundry present: $(forge --version | head -1)"
else
  curl -L https://foundry.paradigm.xyz | bash
  # The installer and foundryup resolve their base dir as ${XDG_CONFIG_HOME:-$HOME}/.foundry
  export PATH="$PATH:${XDG_CONFIG_HOME:-$HOME}/.foundry/bin"
  foundryup
  forge --version
fi

# check if cluster solo exists, if not create it.
# NOTE: kind-config.yaml (kubelet settings, port mappings, etc.) is only applied
# when the cluster is *created*. Editing it has no effect on an existing cluster.
# To pick up config changes you must recreate the cluster: either delete it
# manually (`kind delete cluster --name solo`) or run with RECREATE_CLUSTER=true.
# Recreation is destructive: it wipes the entire solo deployment.
if kind get clusters | grep -q "^solo$"; then
  if [[ "${RECREATE_CLUSTER:-false}" == "true" ]]; then
    echo "RECREATE_CLUSTER=true: deleting and recreating kind cluster 'solo' to apply kind-config.yaml..."
    kind delete cluster --name solo
  else
    echo "Kind cluster 'solo' already exists; reusing it (kind-config.yaml changes are NOT applied)."
    echo "  To apply kind-config.yaml changes, recreate the cluster with: RECREATE_CLUSTER=true $0"
  fi
fi

if ! kind get clusters | grep -q "^solo$"; then
  echo "Creating kind cluster 'solo'..."
  if [[ ! -f "$KIND_CONFIG_FILE" ]]; then
    echo "Error: kind config not found at $KIND_CONFIG_FILE"
    exit 1
  fi
  kind create cluster --name solo --config "$KIND_CONFIG_FILE"
fi

kubectl cluster-info >/dev/null 2>&1 || { echo "Error: K8s cluster not reachable"; exit 1; }
