<!-- SPDX-License-Identifier: Apache-2.0 -->

# Static Ethereum proof-of-stake devnet (Fulu → Gloas)

These are the committed genesis artifacts and validator keystores that
[`EthereumPosDevnet`](../../../java/org/hiero/clpr/relay/e2e/chain/EthereumPosDevnet.java) boots as a
local Ethereum PoS chain for the QBFT ↔ Ethereum-PoS e2e exchange test. The devnet is a single
**execution (geth) + consensus (nimbus)** node pair that boots at **Fulu** and transitions to **Gloas**
(EIP-7732, ePBS) a few slots in. It exists so the Ethereum-PoS relay path — which is **Gloas-only** —
can be exercised against real sync-committee signatures, BLS finality, and Gloas light-client Merkle
proofs.

**The only host requirement is Docker.** There is no Kurtosis CLI and no genesis-generator on the
test path — the genesis is static and checked in; the fixture rewrites the boot-time fields at
container start so the fixed state boots (and the Fulu→Gloas transition lands) at any wall-clock time.

## What's here

|         Path          |                                                         Purpose                                                          |
|-----------------------|--------------------------------------------------------------------------------------------------------------------------|
| `el/genesis.json`     | Execution-layer genesis for geth. Osaka (Fulu) active at genesis; `amsterdamTime` (Gloas EL pair) is rewritten at boot.  |
| `cl/config.yaml`      | Consensus spec, **minimal preset**. `MIN_GENESIS_TIME` is rewritten at boot; `GLOAS_FORK_EPOCH=1`.                       |
| `cl/genesis.ssz`      | Beacon genesis state (64 validators, **Fulu**). `genesis_time` — the first 8 little-endian bytes — is rewritten at boot. |
| `jwt/jwtsecret`       | Shared Engine-API JWT for the geth ↔ nimbus connection.                                                                  |
| `validators.zip`      | 64 validator keystores: `keys/<pubkey>/keystore.json` + `secrets/<pubkey>`. Nimbus runs them in-process.                 |
| `generate-genesis.sh` | Reproduces every file above. Docker only.                                                                                |

## Key parameters

- **Chain id** `3151908` (`eip155:3151908`), matching `EthereumPosDevnet.EL_CHAIN_ID`.
- **Prefunded account** `0x8943545177806ED17B9F23F0a21ee5948eCaa776` (1e9 ETH), derivation
  `m/44'/60'/0'/0/0` of the standard ethereum-package mnemonic. Its private key is
  `EthereumPosDevnet.PREFUNDED_PRIVATE_KEY` — the test uses it to fund the operator and deploy
  contracts. **These are throwaway devnet keys; never reuse them anywhere real.**
- **Minimal preset**: `SLOTS_PER_EPOCH = 8`, `EPOCHS_PER_SYNC_COMMITTEE_PERIOD = 8` → a
  sync-committee period (one CLPR trust-anchor rotation boundary) is **64 slots ≈ 128 s** at
  `SLOT_DURATION_MS = 2000` (`cl/config.yaml`; minimal's default is 6000), instead of the ~27 h of
  mainnet. This is what lets the exchange test force a rotation — and multi-rotation catch-up — in test
  time. Do not drop below 2000 ms: a single-node nimbus then misses slots (the Gloas attestation
  deadline is 25% of the slot) and stops finalizing.
- **Fork schedule**: Altair/Bellatrix/Capella/Deneb/Electra/**Fulu** all at genesis (epoch 0);
  **Gloas at epoch 1** (slot 8 ≈ 48 s after genesis). The EL pairs Fulu→Osaka (genesis) and
  Gloas→Amsterdam (`amsterdamTime`, boot-aligned to the beacon transition).

## Why a transition, not Gloas-at-genesis

This is forced by ePBS (EIP-7732): nimbus never marks the *genesis* execution payload "available", so a
chain that activates Gloas at epoch 0 cannot build its first block and stalls at slot 0. Booting Fulu
and transitioning to Gloas at epoch 1 is how ePBS devnets actually come up.

A **single** node is enough. Under ePBS the execution payload is revealed separately rather than
embedded in the beacon block, but a solo node builds, reveals, and imports its *own* payload locally and
finalizes with 100% validator participation — no peers required. The `no peers on libp2p topic` log
lines are non-fatal gossip *broadcasts* (payload attestations, LC optimistic updates), not block
production. The relay reads a finalized light-client header from *past* the transition (the fixture's
`awaitLightClientReady` blocks until a Gloas finalized header with a non-zero execution block hash is
served).

## Why nimbus (not lighthouse)

The minimal preset requires a consensus client **compiled** with minimal constants. ethpandaops's
minimal **lighthouse** images are frozen at v5.1.3 and no longer load a current genesis (`Head block
not found in store`). ethereum-package's maintained minimal clients are nimbus/prysm/grandine; we use
**nimbus** because its light-client server is the most complete, which is exactly the surface the
relay reads (`/eth/v1/beacon/light_client/{bootstrap,updates,finality_update}`). geth needs no preset
build (the execution layer has no preset) and ships the Amsterdam (ePBS) EL fork.

## Regenerating

```bash
./generate-genesis.sh
```

Pinned toolchain (keep in lockstep with `EthereumPosDevnet`):

- genesis: `ethpandaops/ethereum-genesis-generator:6.2.7` (the version ethereum-package ships)
- keystores: `protolambda/eth2-val-tools`
- consensus client at runtime: `ethpandaops/nimbus-eth2:unstable-minimal`
- execution client at runtime: `ethereum/client-go:v1.17.9` (has the Amsterdam fork)

If you bump the nimbus image, regenerate with a matching generator version, or the new minimal
nimbus build may reject an older genesis state. To change *when* Gloas activates, edit
`GLOAS_FORK_EPOCH` in `generate-genesis.sh` and re-run — the fixture derives the EL `amsterdamTime`
offset from the committed genesis, so the two layers stay aligned automatically.
