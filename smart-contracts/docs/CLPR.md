# Docs index

This repo has the EVM contracts of CLPR. The protocol, the ledger rules, and the verifier specs are in
[clpr-spec](https://github.com/LFDT-CLPR/clpr-spec). The docs here are only for work on this code.

## In this repo

| Task | Read |
|---|---|
| Build, test, and deploy | [`README.md`](../README.md) |
| Router, storage, traps, and fees of the EVM code | [`architecture.md`](architecture.md) |
| Write or change a test | [`testing.md`](testing.md) |
| Find the test for an attack | [`security-test-matrix.md`](security-test-matrix.md) |
| Run the end-to-end suite | [`test/e2e/README.md`](../test/e2e/README.md) |
| Operate the Safe that owns a deployment | [`safe-runbook.md`](safe-runbook.md) |
| Disable the service in an incident | [`runbooks/kill-switch.md`](runbooks/kill-switch.md) |
| Name a branch or a tag | [`branch-naming-conventions.md`](branch-naming-conventions.md) |
| Follow the code conventions | [`development/conventions.md`](development/conventions.md) |
| Find a build, lint or test command | [`development/build-commands.md`](development/build-commands.md) |
| Find where something lives | [`development/directory-structure.md`](development/directory-structure.md) |
| Read the gas cost of a verifier | The `GAS_REPORT*.md` files in `src/verifiers/` |

## In clpr-spec

| Topic | Read |
|---|---|
| Channels, bundles, messages, and endpoint manifests | [`protocol/`](https://github.com/LFDT-CLPR/clpr-spec/tree/main/protocol) |
| EVM ledger rules and the EVM verifier API | [`ledgers/evm/`](https://github.com/LFDT-CLPR/clpr-spec/tree/main/ledgers/evm) |
| Besu QBFT proofs | [`ledgers/besu/`](https://github.com/LFDT-CLPR/clpr-spec/tree/main/ledgers/besu) |
| Hiero proofs | [`ledgers/hiero/`](https://github.com/LFDT-CLPR/clpr-spec/tree/main/ledgers/hiero) |
