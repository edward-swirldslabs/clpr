# besu4 — a four-validator Besu QBFT network whose set a validator contract holds

## Why it is in the catalog

`besu3` keeps its validator set in its headers. `besu4` runs QBFT's contract validator selection: the set is the `address[]` of a validator contract, which Besu reads every block, and a peer proves it from that contract's storage. The relay (`core/endpoint/`), the Solidity verifier (`QbftContractModeVerifier`, `ledgers/evm/`) and Hiero (`hiero-consensus-node`) each implement contract mode; this network exercises it on a real contract-mode chain.

It declares `signers: rotatable/qbft-contract`, so the signer-rotation cases ([`clpr/verifier/signer-rotation.md`](../../test-catalog/clpr/verifier/signer-rotation.md)) rotate its set by rewriting the array, and the contract-mode cases ([`clpr/verifier/qbft-contract-mode.md`](../../test-catalog/clpr/verifier/qbft-contract-mode.md)) make the writes only a validator contract allows: most of the set replaced in one write, and storage moved beside the set. The opt-in presets `clpr-qbft-contract` and `clpr-qbft-contract-hiero` pair it with `besu1` and `hiero1` and run `pingpong`, `signer-rotation` and `qbft-contract-mode`.

## Provisioning

- **Script and chart:** `shared/scripts/networks/create-network-besu-single-node.sh --release-name besu4 --chain-id 31343 --host-port 8553 --validators 4 --validator-selection contract`, on `shared/charts/besu/`. Pod `besu4-<i>` runs validator `i`'s key (`shared/fixtures/genesis/besu4/keys/validator<i>.key`).
- **Genesis:** `qbft.validatorcontractaddress` names `0x…7777`, which genesis allocates with the runtime code of `shared/fixtures/qbft-validator-contract/src/QbftValidatorSet.sol` (built with forge at genesis time) and its storage: the four validators at slot 0 and validator0 as its admin at slot 1 (`shared/lib/qbft-validator-contract.ts`). Slot 2 is a counter the admin bumps (`bumpRevision`), storage beside the set that moves the contract's storage root without changing the set. `extraData` lists no validators, as Besu requires in contract mode. One-second blocks, as the other Besu networks.
- **JSON-RPC:** the `besu4-rpc` Service, forwarded to `localhost:8553` (`BESU4_RPC_URL`). The chart runs every Besu on FOREST storage, so `eth_getProof` answers at any past block, which the relay's hop search needs.
- **Bring-up time:** not measured; `cost.setupMinutes` is besu3's figure.
- **Teardown:** `teardown.sh` uninstalls the release and deletes its StatefulSet.

## Wiring

`direct-pair` connects it to `besu1` by one `main` channel, with a relay of its own on each side (`plan.ts wiring --scenarios clpr-qbft-contract`). Its own relay runs `proofType: QBFTContractMode` with the contract address and array slot 0 (`install_pair_relay`), and `besu1`'s relay reads it as a `QBFTContractMode` peer. `besu1` verifies it on `QbftContractModeVerifier`, completing the channel with a 7-field config proof built at a block that is not a change block (`buildQbftContractConfigProof`, `steadyContractBlock`); `besu4` verifies `besu1` on `QbftHeaderModeVerifier`.

`direct-pair` also connects it to `hiero1` (`plan.ts wiring --scenarios clpr-qbft-contract-hiero`), through one relay on `besu4`'s side, `clpr-relay-besu4-hiero1`, in contract mode. `hiero1` verifies it on its BesuQBFT system contract (`qbft@hcn`): the Hiero repo's payload tool (`build-besu-qbft-config-payload.py`) builds the `ClprQbftLedgerConfigurationPayload` at a block that is not a change block, and the harness appends field 6, `contract_mode_validator_source`, which the tool doesn't fill: the validator contract, its array slot, and the proofs of the array at that block (`withContractModeValidatorSource`).

## Quirks that cost sessions

- **The one-block lag.** Besu seals block N with the set in block N−1's state. The block holding a `setValidators` is still sealed by the old set, so a config proof can't be built there, and a rotation lands at that block: the change block a relay's hop carries.
- **Quorum.** QBFT needs ⌈2n/3⌉ of the current set live. The rotation cycle never goes below two validators, both of which then must seal. Every pod keeps running whether or not its validator is in the set, so any two or more of the four can seal.
- **The array's order is storage.** Writing the same set in another order changes the contract's storage root, so an undone change writes the array back exactly as it was stored.

## History

- Joined the catalog for QBFT contract mode, in the sharding group `qbftcm` at stage `off`.
- Paired with `hiero1` (`clpr-qbft-contract-hiero`).
