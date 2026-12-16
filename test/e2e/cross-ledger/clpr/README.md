# CLPR E2E

CLPR (Cross-Ledger Protocol) end-to-end tests: Besu QBFT + Hiero (via Solo) +
Ethereum proof of stake, bridged by relays built from this repository's `core/endpoint/`.

## Commands

```bash
npm run clpr:networks    # stage 1: bring up the chain networks
npm run clpr:setup       # stages 1-6: full default pipeline (setup + tests)
npm run clpr:test        # stage 6 only: run tests against a live environment
npm run clpr:teardown    # tear down (shared cluster; TEARDOWN_NUKE=1 = square-one)
npm run clpr:plan -- print-plan   # inspect the resolved plan (dry run)
```

Common flags (forwarded to the orchestrator):
`--scenarios <ids>`, `--networks <ids>`, `--skip-networks`, `--skip-components`,
`--start-at <networks|components|deploy|init|connections|tests>`,
`--no-run-tests`, `--print-plan`.

Stages 1-5 run with dependency-aware parallel execution (fail-fast) and per-task logs in `runtime/logs/<stage>/`; concurrency (`CLPR_PARALLEL_MAX_*`) is covered in the [top-level README](../README.md#the-pipeline).

## Scenarios

Each scenario ID is a preset in [`catalog/presets.ts`](../catalog/presets.ts): its
networks, the curated connections it needs and its (optional) test suites. The
`direct-pair` template wires every pair of its networks whose proofs each side can
check, with a `main` connection; curated instances add the dedicated channels some
suites need (`catalog/topologies.ts`). [`scenarios.ts`](scenarios.ts) maps each suite
to its file and places it in stage 6. Default presets (`npm run clpr:plan -- scenario-ids`,
networks `besu1, besu2, hiero1`): `clpr-happy-besu-hiero`, `clpr-dual-evm-two-relays`,
`clpr-dual-evm-bundle-prefix-backlog`, `clpr-adversarial-transport`. Opt-in
(`enabledByDefault: false`): `clpr-dual-evm-single-relay` (besu1+besu2 provisioning
only: a channel one multi-chain relay serves), `clpr-qbft-rotation` (besu3+besu1),
`clpr-qbft-contract` (besu1+besu4), `clpr-qbft-contract-hiero` (besu4+hiero1),
`clpr-eth` (besu1+eth1), `clpr-hiero-eth` (hiero1+eth1), `clpr-hiero-only`,
`clpr-networks` (besu1+hiero1 provisioning only, no test suites). Add one by adding a data entry — no pipeline code change
([Adding a preset](../docs/scenario-catalog/README.md#adding-a-preset)). To run a
subset of cases, narrow a plan instead of adding a preset: `--cases` locally,
`env_overrides={"E2E_CASES":"…"}` on a dispatch (the [Compact Hiero verifier
ping-pong](#compact-hiero-verifier-ping-pong) section has an example). The stress
cases, and every direct pair of besu1, besu2 and hiero1, have no preset: the
nightly's plan runs them.

## Layout

```text
scenarios.ts        CLPR suites: suite id → file, and stage 6 placement
scripts/
  plan.ts            planner CLI (networks/wiring/suites/create-script/print-plan)
  setup-scenarios.sh full pipeline orchestrator (stages 1-6)
  networks/          stage 1 — network entry point
  components/        stage 2 — relay image entry point
  deploy/            stage 3 — deploy CLPR cores + per-connection contracts:
                     deploy-core <network>, deploy-peer-verifier <on> <for>
  init/              stage 4 — initialize the services (ledger/economic config,
                     relay endpoint registration, funding, verifier config):
                     init-core <network>
  connections/       stage 5 — create connections/connectors ONLY, then wire
                     relays: connect <a> <b>
  tests/             stage 6 — test runner
  teardown/          environment teardown entry point
  utils/             standalone dev/spike tools (not part of the pipeline)
lib/                setup code the scripts share; wiring/ is the primitives' library and its
                    per-network, per-verifier and per-pair tables
test/               *.test.ts suites, helpers, fixtures/contracts
runtime/            generated.json (state) + logs   (gitignored)
```

Shared network primitives, the relay image build, and shared TS (registry,
state store, providers, codecs) live in [`../shared`](../shared) and are imported
via `#shared/*`. See the [top-level README](../README.md) for the pipeline
overview and config-vs-state model.

Running against an environment someone else deployed and registered in `catalog/environments.ts`: `npm run clpr:test -- --env <id>` ([Adding an external environment](../docs/scenario-catalog/README.md#adding-an-external-environment)).

### Compact Hiero verifier ping-pong

The compact-proof cases run on besu1 and hiero1 (`clpr-happy-besu-hiero`), with the
three coordinated commits in `shared/e2e-refs.json`. Setup checks both bootstrap anchor
values against the key in the exact signed configuration proof used to complete the
channel. To run only them and ping-pong, narrow a plan to their areas:

```bash
npm run clpr:plan -- --profile manual --scenarios clpr-happy-besu-hiero \
  --cases area:clpr/pingpong,area:clpr/hiero-compact-proof --out plan.json
E2E_PLAN=plan.json npm run clpr:setup -- --no-run-tests
E2E_PLAN=plan.json npm run clpr:test
```

The compact-proof suite temporarily routes the HAPI and relay gRPC Services
through a transparent observer and reconnects the relay. It compares every mined
Hiero-origin `submitBundle` proof with the complete bytes observed on the sync
stream, checks the full 33-byte request ID, and requires successful round trips
initiated from both endpoints. Service routing is restored on exit. The suite
runs alone because it reconnects shared services. Its capture and transaction
evidence are saved under `clpr/runtime/logs/hiero-proof-observer/` (or the run's
`RUN_LOGS_DIR`) and included in the normal CI diagnostics.
Zero-length completion messages are recorded separately and cannot count as
requests or proofs. A nonempty message without a 32-byte channel ID still fails
the capture.

For an isolated CI run, dispatch `e2e-report-clpr.yml` on the branch being tested
with `test_suites=clpr-happy-besu-hiero` and
`env_overrides={"E2E_CASES":"area:clpr/pingpong,area:clpr/hiero-compact-proof"}`.
The planner reports the narrowed eight executions. Bootstrap compaction belongs
to channel setup; synced bundles are produced by Hiero and forwarded unchanged.
