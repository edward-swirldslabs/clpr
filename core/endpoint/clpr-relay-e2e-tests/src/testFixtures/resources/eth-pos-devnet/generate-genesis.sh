#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
#
# Regenerates the static Ethereum proof-of-stake devnet genesis + validator keystores that
# EthereumPosDevnet boots (a single geth + nimbus node pair, minimal preset). The chain boots at Fulu
# and transitions to Gloas (ePBS) at GLOAS_FORK_EPOCH. Everything this produces is committed under this
# directory; re-run it only to refresh the artifacts (e.g. to bump the fork schedule or the
# client/generator versions). The ONLY host requirement is Docker.
#
# Usage:
#   ./generate-genesis.sh
#
# What it writes (relative to this script's directory):
#   el/genesis.json    - execution-layer genesis for geth
#   cl/config.yaml     - consensus spec (minimal preset); MIN_GENESIS_TIME is patched at boot
#   cl/genesis.ssz     - beacon genesis state; genesis_time (first 8 LE bytes) is patched at boot
#   jwt/jwtsecret      - shared Engine-API JWT
#   validators.zip     - 64 validator keystores (keys/<pubkey>/keystore.json + secrets/<pubkey>)
#
# Why a static genesis instead of generating at runtime: it keeps the e2e fixture's only host
# dependency Docker (no Kurtosis CLI, no genesis-generator container on the test path), and makes
# the devnet deterministic. The fixture rewrites genesis_time at container start so the fixed state
# can boot at any wall-clock time.
set -euo pipefail

# ── Pinned toolchain ────────────────────────────────────────────────────────────
# Keep these in lockstep with EthereumPosDevnet's GETH_IMAGE / NIMBUS_IMAGE. The consensus clients
# must be MINIMAL-preset builds (lighthouse's minimal images are abandoned; ethereum-package uses
# nimbus/prysm/grandine for minimal — we boot nimbus). The genesis generator is pinned to the same
# version ethereum-package ships so the produced state matches what the minimal nimbus build loads.
GENESIS_GENERATOR_IMAGE="ethpandaops/ethereum-genesis-generator:6.2.7"
VAL_TOOLS_IMAGE="protolambda/eth2-val-tools:latest"

# ── Devnet parameters ───────────────────────────────────────────────────────────
# The ethereum-package default mnemonic: m/44'/60'/0'/0/0 is 0x8943…aa776, premined with 1e9 ETH,
# whose private key is EthereumPosDevnet.PREFUNDED_PRIVATE_KEY. Keep them in sync.
MNEMONIC="giant issue aisle success illegal bike spike question tent bar rely arctic volcano long crawl hungry vocal artwork sniff fantasy very lucky have athlete"
CHAIN_ID="3151908"
NUMBER_OF_VALIDATORS="64"
SECONDS_PER_SLOT="2"   # minimal preset is 6s; shortened to 2s (SLOT_DURATION_MS=2000 in cl/config.yaml)
                       # so a sync-committee period (one CLPR trust-anchor rotation) is 64 slots ~= 128 s,
                       # making multi-rotation catch-up reachable in a live test. Do NOT go below 2s: a
                       # single-node nimbus then misses slots (Gloas attestation deadline is 25% of the slot)
                       # and stops finalizing.
GLOAS_FORK_EPOCH="1"   # The chain boots at Fulu (genesis) and TRANSITIONS to Gloas (EIP-7732, ePBS) at this
                       # epoch — epoch 1 = slot 8 ~= 48 s after genesis. Gloas must NOT activate at genesis:
                       # under ePBS the execution payload is revealed separately (PTC + gossip), and nimbus
                       # never marks the GENESIS payload available, so a fork-at-genesis chain stalls at slot 0.
                       # Running Fulu first and transitioning in is how ePBS devnets actually boot. The EL
                       # Amsterdam fork (geth) is paired with CL Gloas; EthereumPosDevnet patches the EL
                       # amsterdamTime at boot to line up with the beacon transition.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

echo "==> Generating EL+CL genesis with ${GENESIS_GENERATOR_IMAGE}"
mkdir -p "$WORK/config" "$WORK/out"
cat > "$WORK/config/values.env" <<EOF
export PRESET_BASE="minimal"
export CHAIN_ID="${CHAIN_ID}"
export EL_AND_CL_MNEMONIC="${MNEMONIC}"
export NUMBER_OF_VALIDATORS="${NUMBER_OF_VALIDATORS}"
export SLOT_DURATION_IN_SECONDS="${SECONDS_PER_SLOT}"
export GENESIS_TIMESTAMP="1700000000"
export GENESIS_DELAY="0"
export ALTAIR_FORK_EPOCH="0"
export BELLATRIX_FORK_EPOCH="0"
export CAPELLA_FORK_EPOCH="0"
export DENEB_FORK_EPOCH="0"
export ELECTRA_FORK_EPOCH="0"
export FULU_FORK_EPOCH="0"
export GLOAS_FORK_EPOCH="${GLOAS_FORK_EPOCH}"
EOF
docker run --rm \
  -v "$WORK/out:/data" \
  -v "$WORK/config/values.env:/config/values.env" \
  "$GENESIS_GENERATOR_IMAGE" all

echo "==> Generating 0..${NUMBER_OF_VALIDATORS} validator keystores with ${VAL_TOOLS_IMAGE}"
docker run --rm -v "$WORK/out:/out" "$VAL_TOOLS_IMAGE" keystores \
  --source-mnemonic "$MNEMONIC" --source-min 0 --source-max "$NUMBER_OF_VALIDATORS" \
  --prysm-pass testpass --out-loc /out/validators

# eth2-val-tools writes lighthouse-style keys/<pubkey>/voting-keystore.json; nimbus wants keystore.json.
echo "==> Renaming voting-keystore.json -> keystore.json for nimbus"
for d in "$WORK"/out/validators/keys/0x*; do
  mv "$d/voting-keystore.json" "$d/keystore.json"
done

echo "==> Staging artifacts into ${SCRIPT_DIR}"
mkdir -p "$SCRIPT_DIR/el" "$SCRIPT_DIR/cl" "$SCRIPT_DIR/jwt"
cp "$WORK/out/metadata/genesis.json" "$SCRIPT_DIR/el/genesis.json"
cp "$WORK/out/metadata/config.yaml"  "$SCRIPT_DIR/cl/config.yaml"
cp "$WORK/out/metadata/genesis.ssz"  "$SCRIPT_DIR/cl/genesis.ssz"
cp "$WORK/out/jwt/jwtsecret"         "$SCRIPT_DIR/jwt/jwtsecret"
rm -f "$SCRIPT_DIR/validators.zip"
( cd "$WORK/out/validators" && zip -q -r -X "$SCRIPT_DIR/validators.zip" keys secrets )

echo "==> Done. Regenerated:"
echo "    el/genesis.json  cl/config.yaml  cl/genesis.ssz  jwt/jwtsecret  validators.zip"
echo "    (genesis_time / MIN_GENESIS_TIME and the EL amsterdamTime stay at their GENESIS_TIMESTAMP-relative"
echo "     values; EthereumPosDevnet rewrites all three at boot so the Fulu->Gloas transition lands in test time.)"
