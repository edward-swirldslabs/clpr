# besu3 — a four-validator Besu QBFT network whose set a test can rotate

## Why it is in the catalog

The default Besu networks (`besu1`, `besu2`) run one validator, so their set never changes. `besu3` runs four, one pod each, and lists the set in every header (`signers: rotatable/qbft-vote`), so the signer-rotation cases ([`clpr/verifier/signer-rotation.md`](../../test-catalog/clpr/verifier/signer-rotation.md)) can vote a validator out or in and follow the peer's trust anchor.

The opt-in preset `clpr-qbft-rotation` brings it up with `besu1` and runs the suite `signer-rotation`, alone. On the nightly, their sharding group `qbftrot` runs as a network shard of its own, which pairs `besu3` with `besu1` and `hiero1` and runs every case that binds it there, the rotation cases with `besu3` as the source among them. Every other network declares `signers: null`, so the rotation cases bind nowhere else.

## Provisioning

- **Script and chart:** `shared/scripts/networks/create-network-besu-single-node.sh --release-name besu3 --chain-id 31341 --host-port 8551 --validators 4`, on `shared/charts/besu/`. Pod `besu3-<i>` runs validator `i`'s key (`shared/fixtures/genesis/besu3/keys/validator<i>.key`, deterministic test keys); the genesis lists all four.
- **JSON-RPC:** the `besu3-rpc` Service, forwarded to `localhost:8551` (`BESU3_RPC_URL`). It reaches any one pod, so a vote, which each validator casts on its own node, goes to each pod directly: the rotation helper opens a short-lived `kubectl port-forward pod/besu3-<i>` per vote. The chart enables the `QBFT` API (`qbft_proposeValidatorVote`, `qbft_discardValidatorVote`) on every Besu network.
- **Genesis:** one-second blocks, request timeout 4 s, as the other Besu networks (`generate-besu-genesis.ts`).
- **Bring-up time:** not measured; `cost.setupMinutes` is besu1's figure scaled for four pods.
- **Teardown:** `teardown.sh` uninstalls the release and deletes its StatefulSet.

## Wiring

`direct-pair` connects it to each peer of its shard by one `main` channel, like any generated Besu pair, with a relay of its own on each EVM side (`clpr-relay-besu3-besu1`, `clpr-relay-besu1-besu3`; `plan.ts wiring --scenarios clpr-qbft-rotation` prints them). Each side verifies the other with the harness's `qbft@solidity` verifier; `hiero1` verifies it with `qbft@hcn`, which follows a vote-mode rotation too. The rotation cases need the header-mode QBFT verifier there: they skip at their start while the peer holds any other trust anchor.

## Quirks that cost sessions

- **Votes stick until discarded.** A validator keeps proposing its vote in every block it proposes. A test that changes the set must discard the vote on each pod once the change lands, or a later block changes it again.
- **Quorum.** QBFT needs ⌈2n/3⌉ of the current set live. The rotation cycle never goes below two validators, both of which then must seal.

## History

- Joined the catalog for the QBFT rotation cases, in the sharding group `qbftrot` at stage `nightly`: every rotation case but VR6, which only contract mode binds, runs on it.
- Renamed from its validator-count id, and its peer network removed: `besu1` and `hiero1` verify its rotations, and a shard for `besu3` already brings both.
