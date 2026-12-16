# Key Build Commands

Everything here is driven by Foundry (`forge` / `cast` / `anvil`) and npm, run from the `ledgers/evm/` directory. There is no Gradle / Spotless toolchain here. CI runs the same commands — see the `contracts-*` workflows in the repository root's `.github/workflows/`.

## Build

- `forge build` — Build everything (default profile).
- `forge build service verifiers --deny warnings` — Build only `service/` and `verifiers/`, failing on any warning. **This is the CI gate**; run it before pushing.
- `FOUNDRY_PROFILE=test forge build --deny warnings` — Build the test tree under the `test` profile, which relaxes the EIP-3860 initcode (`3860`) and Spurious Dragon runtime-size (`5574`) warnings that test-only contracts trip.
- `git submodule update --init --recursive` — Populate `lib/` if the clone missed `--recurse-submodules`.

## Format & lint

- `forge fmt` — Format in place (`line_length = 120`, `tab_width = 4`, `bracket_spacing = false` per `foundry.toml`).
- `forge fmt --check src test script` — Exactly what CI's `lint` job enforces.
- `forge lint` — Solidity lint; `test/` is excluded via `[lint] ignore` in `foundry.toml`.

## Test

- `forge test -vvv` — Full Forge suite (CI's `test` job).
- `forge test --match-path test/logic/... -vvv` — Scope to one path while iterating.
- `forge test --fuzz-runs 10000` — Deeper fuzzing; the default is 256 (`[profile.default.fuzz]`).
- Invariants run under `[invariant]` (`runs = 256`, `depth = 100`, `fail_on_revert = false`) — see `test/invariants/README.md`.

## Coverage

- `forge coverage --report lcov` — Produce `lcov.info`.

CI's `coverage` job enforces per-metric floors set in `.github/workflows/contracts-600-flow-pull-request-checks.yaml`: lines ≥ 92, statements ≥ 91, branches ≥ 83, functions ≥ 100. Intentionally-unreachable defensive reverts are documented (and justified) in `coverage.excludes.md` rather than being tested into submission.

## Storage layout snapshot

`storage-layout.json` is a committed artifact and CI fails when it drifts:

```shell
forge build
forge inspect ClprService storage-layout --json > storage-layout.json
```

Regenerate with the Foundry version pinned in `.github/workflows/contracts-600-flow-pull-request-checks.yaml`. If a change to storage is deliberate, review the diff carefully and commit it with a message that says why — logic modules `delegatecall` into this layout, so a shifted slot silently corrupts state.

## Gas benchmarks

- `npm run gas:check` — Compare against `script/gas/baselines.yml` (CI's `benchmark` job).
- `npm run gas:check:update` — Rewrite the baselines. Only do this when a gas change is intended, and call it out in the PR body.

## Security

- `slither . --triage-database slither-baseline.json --filter-paths "(lib/|test/|script/)"` — Mirrors the `security` workflow (`fail-on: high`).

## End-to-end suite (Node 24 + npm)

- `npm ci` — Install pinned deps.
- `npm run test:e2e:anvil` — E2E against a local Anvil.
- `npm run e2e:up:besu` / `npm run test:e2e:besu` / `npm run e2e:down:besu` — Two-node Besu compose stack.
- `npm run e2e:solo:up` / `npm run test:e2e:solo` / `npm run e2e:solo:down` — Hiero Solo (kind) backend; needs `helm`, `kind`, `kubectl`.
- `npm run test:e2e:qbft-verifier`, `…:eth-verifier` — Single-verifier suites.
- `npm run e2e:solo:diagnostics` — Dump Solo cluster state when a Solo run misbehaves.

Always tear a backend down (`e2e:down*`) when finished — the compose volumes and kind cluster persist otherwise.

## Deploy (local backends)

- `npm run --silent deploy -- all --rpc-url anvil` — Deploy modules + service + config. Use `--silent`, or call `npx tsx script/deploy/cli.ts …`, so npm's banner doesn't corrupt the JSON on stdout.
- `bin/deploy.sh` — Interactive wrapper; auto-starts anvil or the Besu compose stack, validates per-mode env vars, exits `2` usage / `3` missing env / `4` missing tool / `6` modules not deployed.
- `bin/verifier.sh <hiero|qbft|eth-mainnet> --rpc-url anvil` — Deploy a verifier against an existing service.

Never:

- Run a deploy, `cast send`, or `forge script --broadcast` against a shared testnet or mainnet RPC as part of development. Local `anvil` / compose / Solo backends only.
- Run `npm run gas:check:update` or edit `slither-baseline.json` / `storage-layout.json` as a way to make a red check go green — those files are evidence, not knobs.
