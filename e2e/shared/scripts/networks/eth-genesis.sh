#!/usr/bin/env bash
# eth1 genesis: the init container of shared/charts/eth (ethereum-genesis-generator image).
# Writes into /data: metadata/ (CL config.yaml + genesis.ssz, EL genesis.json), jwt/jwtsecret,
# vc/{validators,secrets} (validator keystores) and genesis_time (written last: the completion marker).
#
# The minimal preset (8 slots per epoch, 8 epochs per sync-committee period, 32-member committee): a period
# is 64 slots, so the chain finalizes period 2, the earliest trust anchor `connect besu1 eth1` takes
# (MIN_ANCHOR_PERIOD), about 5 minutes after genesis at 2 s slots. A preset is compiled into the clients, so PRESET_BASE
# only selects one; besu1 verifies the chain with the EthE2EVerifier, deployed with these values.
#
# Needs (from the chart): ETH_CHAIN_ID, SLOT_MS, STARTUP_MARGIN_S, VALIDATOR_COUNT, MNEMONIC; optional PREMINE
# (space-separated addresses) and OFFLINE_VALIDATOR_COUNT (the last validators by index, which get no keystore).
set -euo pipefail

: "${ETH_CHAIN_ID:?}" "${SLOT_MS:?}" "${STARTUP_MARGIN_S:?}" "${VALIDATOR_COUNT:?}" "${MNEMONIC:?}"
PREMINE="${PREMINE:-}"
OFFLINE_VALIDATOR_COUNT="${OFFLINE_VALIDATOR_COUNT:-0}"

if [ -f /data/genesis_time ]; then
  echo "genesis already generated (genesis_time $(cat /data/genesis_time)); keeping it"
  exit 0
fi

# Any chain id but the ones the generator maps to a shadowfork (1, 11155111, 17000, 560048); ETH_CHAIN_ID is
# patched in after generation.
GENERATOR_CHAIN_ID=3151908

genesis_time=$(( $(date +%s) + STARTUP_MARGIN_S ))
echo "genesis_time=$genesis_time (in ${STARTUP_MARGIN_S}s), slot ${SLOT_MS}ms"

premine_json="{}"
for addr in $PREMINE; do
  premine_json=$(jq -c --arg a "$addr" '. + {($a): {balance: "1000000000ETH"}}' <<<"$premine_json")
done
echo "premine: $premine_json"

# Sepolia's fork versions; every fork through Fulu at genesis, Gloas (ePBS) at epoch 1: the verifier
# (clpr-smart-contracts) and the relay's EthereumPOS bundles prove the Gloas layout only. Gloas can't
# be active at genesis (the genesis payload is never marked available, so slot 1 is never built). The
# trust anchor holds a single fork version, so the anchor period must be past the transition (it is: >= 2).
cat > /config/values.env <<EOF
export PRESET_BASE="minimal"
export CHAIN_ID="$GENERATOR_CHAIN_ID"
export EL_AND_CL_MNEMONIC="$MNEMONIC"
export NUMBER_OF_VALIDATORS="$VALIDATOR_COUNT"
export SLOT_DURATION_MS="$SLOT_MS"
export GENESIS_TIMESTAMP="$genesis_time"
export GENESIS_DELAY="0"
export GENESIS_FORK_VERSION="0x90000069"
export ALTAIR_FORK_VERSION="0x90000070"
export ALTAIR_FORK_EPOCH="0"
export BELLATRIX_FORK_VERSION="0x90000071"
export BELLATRIX_FORK_EPOCH="0"
export CAPELLA_FORK_VERSION="0x90000072"
export CAPELLA_FORK_EPOCH="0"
export DENEB_FORK_VERSION="0x90000073"
export DENEB_FORK_EPOCH="0"
export ELECTRA_FORK_VERSION="0x90000074"
export ELECTRA_FORK_EPOCH="0"
export FULU_FORK_VERSION="0x90000075"
export FULU_FORK_EPOCH="0"
export GLOAS_FORK_VERSION="0x90000076"
export GLOAS_FORK_EPOCH="1"
export EL_PREMINE_ADDRS='$premine_json'
EOF

(cd /work && ./entrypoint.sh all)

meta=/data/metadata
# The chain id is not part of the EL genesis block hash, so genesis.ssz (which commits to that hash) stays valid.
jq --argjson id "$ETH_CHAIN_ID" '.config.chainId = $id' "$meta/genesis.json" > /data/genesis.json.tmp
cat /data/genesis.json.tmp > "$meta/genesis.json" && rm /data/genesis.json.tmp
sed -i -E "s/^(DEPOSIT_CHAIN_ID|DEPOSIT_NETWORK_ID):.*/\1: $ETH_CHAIN_ID/" "$meta/config.yaml"
echo "[]" > "$meta/boot_enr.yaml"
echo "chain id $(jq -r .config.chainId "$meta/genesis.json"); $(grep -E '^DEPOSIT_(CHAIN|NETWORK)_ID' "$meta/config.yaml" | tr '\n' ' ')"

# The genesis holds VALIDATOR_COUNT validators; the node runs all but the last OFFLINE_VALIDATOR_COUNT.
eth2-val-tools keystores --insecure --prysm-pass x --out-loc /data/keys \
  --source-mnemonic "$MNEMONIC" --source-min 0 --source-max "$((VALIDATOR_COUNT - OFFLINE_VALIDATOR_COUNT))"
echo "validators: $VALIDATOR_COUNT in genesis, $OFFLINE_VALIDATOR_COUNT offline"
mkdir -p /data/vc
cp -R /data/keys/keys /data/vc/validators
cp -R /data/keys/secrets /data/vc/secrets
# nimbus layout: validators/<pubkey>/keystore.json; its network dir also wants the deposit contract block
# (preloaded in the EL genesis, block 0).
for d in /data/vc/validators/0x*; do mv "$d/voting-keystore.json" "$d/keystore.json"; done
echo 0 > "$meta/deposit_contract_block.txt"
echo 0 > "$meta/deploy_block.txt"

echo "$genesis_time" > /data/genesis_time
echo "genesis ready: gvr $(cat "$meta/genesis_validators_root.txt")"
