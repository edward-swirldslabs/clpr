# CLPR implementation

Implementation of the CLPR cross-ledger protocol: the smart contracts, the CLPR endpoint, and the end-to-end test harness, in one repository.

The protocol itself is specified in [clpr-spec](https://github.com/LFDT-CLPR/clpr-spec).

## Layout

| Directory | Contents | Build |
|---|---|---|
| [`core/schema/`](core/schema/) | The message schemas every ledger shares | protobuf |
| [`core/endpoint/`](core/endpoint/) | The CLPR endpoint: a Java service that reads state proofs from one ledger and delivers bundles to its peer. The Gradle build root | Gradle |
| [`ledgers/`](ledgers/) | Per ledger: bundle data and proof formats, and the endpoint plugin. `evm/` holds what EVM ledgers share | protobuf, Gradle |
| [`ledgers/evm/`](ledgers/evm/) | The EVM family: the Solidity CLPR Service, the verifier contracts for Besu (QBFT), Ethereum and Hiero proofs, with their tests and deployment scripts | Foundry, npm |
| [`deploy/endpoint/`](deploy/endpoint/) | The endpoint's container image, Helm chart and local dev environments | Docker, Helm |
| [`test/e2e/cross-ledger/`](test/e2e/cross-ledger/) | End-to-end tests that run Besu, Ethereum and Hiero networks in a local kind cluster, wire endpoints between them, and run the CLPR test applications | npm, bash |
| [`test/e2e/endpoint/`](test/e2e/endpoint/) | The endpoint's integration and black-box E2E suites and their test harness, built from `core/endpoint/` | Gradle |

`core/` holds what every ledger shares, and `ledgers/` holds what each ledger type needs: see [`ledgers/README.md`](ledgers/README.md). The CI workflows are in [`.github/workflows/`](.github/workflows/), prefixed `contracts-`, `endpoint-` and `e2e-`, and run only when files in their directories change.

## Getting started

Clone with submodules, because the contracts' dependencies are pinned as git submodules:

```shell
git clone --recurse-submodules https://github.com/LFDT-CLPR/clpr.git
```

Then follow the README in the directory you are working on.

## License

[Apache License 2.0](LICENSE). See [CONTRIBUTORS.md](CONTRIBUTORS.md) for the contributors to the repositories this code came from.
