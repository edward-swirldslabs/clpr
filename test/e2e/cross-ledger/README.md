# CLPR End-to-End Tests

End-to-end test environment for **CLPR** (Cross-Ledger Protocol), built on local chain networks (Besu QBFT, Hiero via Solo, Ethereum proof of stake) inside one kind cluster, with CLPR relays wired between them.

This harness lives in the `test/e2e/cross-ledger/` directory of the CLPR implementation mono-repo. It builds the mono-repo's `ledgers/evm/` and `core/endpoint/` in place. Run every command below from `test/e2e/cross-ledger/`.

## Prerequisites

Install on the host machine:

- [JDK](https://adoptium.net/) 25
- [Docker](https://docs.docker.com/get-docker/)
- [kind](https://kind.sigs.k8s.io/docs/user/quick-start/#installation) (Kubernetes-in-Docker)
- [kubectl](https://kubernetes.io/docs/tasks/tools/)
- [helm](https://helm.sh/docs/intro/install/) v3 (v4 is rejected)
- [Foundry (`forge`)](https://book.getfoundry.sh/getting-started/installation) (setup installs it with `foundryup` if `forge` is missing)
- [Node.js](https://nodejs.org/en/download) 24
- `jq` (state-store reads from shell)

Solo is an npm dependency (`@hiero-ledger/solo`), installed with the others: run setup and teardown through `npm run`, which puts it on `PATH` (calling the bash scripts directly needs a global `solo`). The Docker daemon must be running: setup creates the kind cluster (`solo`) itself, and needs no `.env` for a local run.

## Quickstart

From a clone of this repository:

```bash
cd test/e2e/cross-ledger
npm run setup            # alias for npm run clpr:setup
```

Walkthrough: [`clpr/README.md`](clpr/README.md).

### Sibling repos and work clones

The contracts and the relay are directories of this repository, `../../../ledgers/evm` and `../../../core/endpoint`. Setup builds them in place, from the working tree, uncommitted changes included: it never fetches or checks them out. `CLPR_SMART_CONTRACTS_DIR` and `CLPR_EVM_ENDPOINT_DIR` point it at another checkout.

The Hiero network builds from upstream [hiero-consensus-node](https://github.com/hiero-ledger/hiero-consensus-node) (HCN), the one external sibling, pinned by [`shared/e2e-refs.json`](shared/e2e-refs.json), the single source of truth for local runs and CI. A branch/tag tracks the latest remote tip; a full 40-hex SHA pins that exact commit. Its variables are `HIERO_DIR` and the legacy `HIERO_REF`.

The Hiero network's TSS library also sets:

- the TSS genesis fixture the node boots from, `shared/fixtures/hiero-single-node-tss/genesis-network.json.gz` (how to regenerate it is in [its README](shared/fixtures/hiero-single-node-tss/README.md));
- the default Mirror Node and Block Node releases in `e2e_hiero_component_tag` (`helpers.sh`), which must verify the node's block proofs. `MN_RELEASE_TAG` and `BN_RELEASE_TAG` override them.

```txt
<parent>/
├── clpr/
│   ├── core/endpoint/              (built in place)
│   ├── ledgers/evm/                (built in place)
│   └── test/e2e/cross-ledger/      (you are here)
└── hiero-consensus-node/   (optional sibling checkout)  (branch: main)
```

Setup builds hiero-consensus-node from a throwaway clone under `shared/runtime/work-clones/`, taken from the first source it finds: a `HIERO_DIR` override (its local commits, pushed or not; no GitHub fetch), else a sibling checkout next to the mono-repo (`git clone --local`, then the latest tip is fetched from GitHub), else a fresh clone from GitHub. A work clone is reused, build artifacts and all, until its resolved ref moves (setup prints `<repo>: unchanged at <sha> — reusing`). A `HIERO_DIR` left in `<product>/runtime/generated.json` that points elsewhere counts as an override, so after moving `CLPR_E2E_WORK_DIR` tear down first (or point `GENERATED_STATE_FILE` at a scratch file). Only runs that include the `deploy` stage or an earlier one sync the work clone; `--start-at init` and later don't touch it.

### Overriding sibling refs

To point hiero-consensus-node at a different branch or commit without editing the committed `shared/e2e-refs.json`, copy [`shared/e2e-refs.local.json.example`](shared/e2e-refs.local.json.example) to `shared/e2e-refs.local.json` (gitignored):

```jsonc
// shared/e2e-refs.local.json
{ "hiero-consensus-node": "my-feature-branch" }
```

A ref is a branch (setup tracks its tip), a tag or a 40-hex SHA (both pin).

To build local, unpushed commits, point `HIERO_DIR` at your checkout:

<!-- markdownlint-disable MD013 -->
```bash
npm run teardown   # or a fresh GENERATED_STATE_FILE: the override is ignored while the state holds an earlier run's work-clone path
HIERO_DIR=/path/to/my/hiero-consensus-node npm run setup
```
<!-- markdownlint-enable MD013 -->

The work clone checks out your checkout's local branch named by the resolved ref (e.g. `main`, or the branch set in `e2e-refs.local.json`), not whatever is checked out there, and uncommitted changes never reach it. To build uncommitted changes, set it to `SKIP` and start from fresh state (below).

- **`SKIP`** for a repo (or **`SKIP_CHECKOUTS=1`** for all) skips its sync: setup builds wherever `HIERO_DIR` resolves, i.e. the work clone an earlier run recorded or, on fresh state (after a teardown), the sibling checkout itself, in place and as-is.
- **`OFFLINE_MODE=1`** skips the git fetches that bring the sibling and its work clone to their ref: a reused work clone follows the sibling checkout's local `<ref>` branch (possibly behind GitHub), and a re-clone from a `HIERO_DIR` or sibling override builds that branch as-is. The Besu image is then loaded into kind from the local Docker store instead of being pulled, which needs one earlier online run; Solo and the other image pulls still need a live connection.
- A ref that can't be resolved (e.g. a missing SHA) makes setup **fail fast**, before any stage starts (the prerequisite check may already have created the kind cluster).

### Common commands

<!-- markdownlint-disable MD013 -->
```bash
npm run clpr:setup                                               # full CLPR run: networks, default scenarios, tests

npm run clpr:setup -- --scenarios clpr-happy-besu-hiero          # one scenario
npm run clpr:setup -- --networks hiero1,besu1 --no-run-tests     # subset of networks (stage 6 would still run the default scenarios' suites)
npm run clpr:setup -- --print-plan                               # dry run (still runs npm ci; npm run clpr:plan -- print-plan doesn't)
npm run clpr:setup -- --start-at init --stop-after init          # a single stage, reusing the earlier stages' state
npm run clpr:networks                                            # just the networks
npm run clpr:test -- --scenarios clpr-happy-besu-hiero           # just the tests
npm run clpr:coverage -- --scenarios clpr-happy-besu-hiero       # API-surface coverage of the live environment (see What gets emitted)
npm run test:unit                                                # pure-logic specs, no chain

# Cheapest live environment (Besu-only), then one test file against it:
npm run clpr:setup -- --scenarios clpr-dual-evm-two-relays --no-run-tests
bash -c 'source shared/scripts/helpers/set-env-vars.sh clpr \
  && npx vitest run -c clpr/vitest.config.ts clpr/test/transport/pingpong.test.ts'   # add -t "<name>" for one case

npm run teardown                                                 # see Teardown
```
<!-- markdownlint-enable MD013 -->

## The pipeline

A run is a **6-stage pipeline**, driven by **presets**, the scenario IDs that `--scenarios` selects (a preset = networks + the curated connections it needs + optional tests; see `catalog/presets.ts`). Topology templates generate the wiring of a preset's networks (`catalog/topologies.ts`), and `clpr/scenarios.ts` maps each suite to its file:

1. **networks**: set up the selected scenarios' networks (`--networks` overrides the list). hiero1 includes a Block Node that receives the consensus node's block stream; because the genesis TSS state is injected into the node, the Block Node is seeded with its TSS verification data from the genesis fixture (`shared/lib/genesis-tss-bootstrap.ts`). It also runs the builds of later stages that don't need a network (the clpr-relay image for stage 2; the smart-contracts and CLPR fixtures forge builds for stage 3) as `prepare_*` tasks, while the Hiero networks start. They're queued only when those stages will run in the same pipeline; otherwise, e.g. with `--start-at deploy`, stage 3 builds them itself. In CI the forge builds run earlier still, as a background task started before stage 1 (`--prepare-contracts`, with `CONTRACTS_PREBUILT=1` so stage 1 skips them) and joined by stage 3.
2. **components**: install the relay releases the selected networks need (static shape + signing secret, no connections yet), plus Mirror Node (which imports blocks from the hiero1 Block Node, seeded with the same genesis ledger id) and the JSON-RPC Relay for hiero1; it builds the relay image only if stage 1 didn't.
3. **deploy**: deploy the CLPR services (CLPR cores and per-connection contracts).
4. **init**: initialize the services.
5. **connections**: register connections on-chain, then wire them onto the relays installed in stage 2.
6. **tests**: run tests (only if the scenario declares suites).

Stages 1–5 use a shared bounded parallel runner with fail-fast behavior and per-task logs under `<product>/runtime/logs/<stage>/` (stage 5 also writes `connections-relays/`). Tasks run in parallel unless a dependency edge orders them (generated-state prerequisites, shared signers, shared secret lifecycle); the edges are the dependency argument of each task registration in `shared/scripts/lib/stage-tasks.sh`, explained by a `DEP:` comment. Concurrency defaults to `5` per stage; tune it with `CLPR_PARALLEL_MAX_{NETWORKS,COMPONENTS,DEPLOY,INIT,CONNECTIONS,CONNECTIONS_RELAY}=<n>`.

On failure the runner prints the tail of the "root cause candidate" log: the first task that failed on its own. Tasks it stopped or never started read `cancelled`. Log files are not cleared between runs, so an old mtime means a leftover from an earlier run. The task log `<task>.log` is overwritten per run, but the per-script sub-logs beside it (`<task>.router.log`, `<task>.<network>.log`) are appended to.

Stage 6 works differently; see the next section.

### How stage 6 runs the tests

The runner is `clpr/scripts/tests/run-clpr-tests.sh` (also behind `npm run clpr:test`).

**Which files, in what order.** The planner (`plan.ts suites`) lists the suites of the selected presets in preset order (`unit` first, when the presets declare it), each mapped to one file by the product's `SUITE_FILES` (`unit` maps to the product's vitest unit config). Each file runs as its own `npx vitest run`, which runs the file's cases one after another. The stage then runs, in this order:

1. the gating suites, sequentially or concurrently (below);
2. the non-gating (known-issue) suites, one at a time; their failures don't fail the stage.

**Sequential mode** (`E2E_TEST_POOL_SIZE` unset or `1`; `npm run clpr:setup` and `clpr:test` set it to `4`, so call the runner directly for it): the gating files run one at a time in planner order. The runner stops at the first failure when `transport/pingpong.test.ts` is among them, unless `CONTINUE_ON_FAILURE=1`.

**Concurrent mode** (`E2E_TEST_POOL_SIZE=<n>` above `1`; CI sets `6`): `plan.ts schedule <file>...` places the gating files by what each suite declares in `SUITE_PLACEMENT` and `TEST_PHASES` (`clpr/scenarios.ts`, types in `shared/lib/scenarios/types.ts`), and `shared/scripts/lib/test-tracks.sh` runs that schedule:

- A **track** is an ordered list of files that one task runs one after another, in planner order. Suites that declare the same `track` id form one track; any other suite is a track of its own. Inside a track the next file still runs after a failure.
- A **phase** is a set of tracks that run concurrently, at most `n` at a time, started in planner order as slots free up (`parallel-runner.sh`). Phases run one after another, in the order `TEST_PHASES` declares them. A failed track doesn't stop the others, or the next phases.
- Before the first phase, one step funds each `sender: "own"` track's key on the scenario's besu1, besu2, hiero1 and eth1 (`shared/scripts/tests/fund-tx-senders.ts`).
- Each track's output goes to `<product>/runtime/logs/tests/<track>.log` and is printed when its phase ends.

In concurrent mode the runner never stops early: every gating file runs.

**Dependencies are declared, not inferred.** The scheduler knows only what `SUITE_PLACEMENT` and `TEST_PHASES` say:

- Suites that depend on each other's state or order, or that assert on state the others change, share a `track` (with a `reason`): they never overlap and keep their order. Nothing orders two tracks of the same phase, so a suite in one track must not rely on anything another track of its phase does.
- Phases are the only ordering between tracks, and each one says why it's separate (`reason`). A suite that must run alone is the only track of its phase.
- `sender` says which key a track sends from:
  - `"own"` (default): a key derived from the deployer key and the track id (`shared/lib/tx-sender.ts`, `E2E_TX_SENDER_ID`), so tracks don't share nonces.
  - `"deployer"`: the shared deployer key, for owner-gated calls. There is at most one deployer track per phase.
  - `"none"`: the suite sends no EVM transaction: the unit specs.
- Every track writes its yahcli logs to its own directory (`YAHCLI_LOG_DIR`), so one track's induced faults can't trip another track's rejection watcher.
- `shared/lib/scenarios/suite-catalog.spec.ts` (in `test:unit`) checks that every suite has a placement in a declared phase, that phases, named tracks and `"deployer"` senders give a reason, and that the suites of a track agree on the sender and the phase.

Print the schedule with `bash -c 'node_modules/.bin/tsx clpr/scripts/plan.ts schedule $(node_modules/.bin/tsx clpr/scripts/plan.ts suites)'`. For the default scenarios it is:

| Phase | Tracks |
| --- | --- |
| `unit` | `unit`: its timing specs fail under the tracks' CPU load |
| `stress` | one track, from the deployer key: stress (ST1–ST3). Only the nightly plans its cases, on a speed shard of its own (`<shard>-stress`). |
| `alone` | one track, from the deployer key: channel-close (closes channels on `clpr-relay`, which the besu-hiero track goes through) → connector-economics (changes besu1's economic configuration, which every besu1 suite reads) → bundle-prefix-backlog → relay-outage (they scale `clpr-relay-besu2`, which the two-relays track goes through, to 0) |
| `main` | `besu-hiero`: one-way-messaging → failure-cases → read-apis (they share the besu1↔hiero1 `main` channel)<br>`two-relays` (deployer): pingpong → lifecycle → parallel → endpoint-manifest → service-reverts (they share the besu1↔besu2 `main` channel, and make owner-gated calls)<br>a track each: `hiero-failure`, `bundle-adversarial`, the `app-*` suites |

### Restarting from a specific stage

**`--start-at <stage>`** (`networks`, `components`, `deploy`, `init`, `connections`, `tests`) skips everything before it and reuses what earlier stages produced: the generated state store (`<product>/runtime/generated.json`) carries the network and service facts forward. Prerequisites (kind cluster) and `npm run install:safe` always run first and are idempotent.

| Goal | Flags |
| --- | --- |
| Restart from stage 3 (deploy fresh services) | `--start-at deploy` |
| Re-wire connections + run tests ("already configured") | `--start-at connections` |
| Re-run only the tests | `--start-at tests` (or `npm run clpr:test`) |
| Reuse a warm environment explicitly | `--skip-networks --skip-components` |

- Combine with `--scenarios <id>` to scope; each stage still runs once for all the selected scenarios. `--print-plan` previews an invocation, but ignores `--stop-after` and `--no-run-tests`.
- `--start-at deploy` is reliable only in the Besu-only loop. On a full CLPR environment `init-core-besu1` can race the relay for its key's nonce: tear down and run from `networks` instead.
- Some suites change chain state for good, so `--start-at connections` only works on an environment whose tests haven't run yet: after `transport/endpoint-manifest.test.ts` it fails in `connect-besu1-besu2` with `manifest preimage mismatch`, and after `transport/lifecycle.test.ts` and `transport/channel-close.test.ts` their cases fail because their channels are closed. `--start-at deploy` recovers from both.

### Endpoint manifests

- hiero1 advertises an address both the kind pods and the host reach, as a numeric IP and port 50211: on Linux the Docker bridge gateway, served by a second port-forward bound to it, so nothing needs root (a CI shard pod has no `CAP_NET_ADMIN`, so a loopback alias fails there); elsewhere (Docker Desktop) the ClusterIP of `haproxy-node1-svc`, which the pods dial directly. The `127.0.0.1:50211` forward the harness tools use stays.
- Every CLPR relay serves every channel of its ClprService (`discoverChannels: true`), registers its gRPC Service's ClusterIP in stage 4, and the owner admits it there with one `updateEndpointManifest`, so a Besu manifest lists its relays.
- Besu ↔ Besu opens on the production `QbftHeaderModeVerifier` with the peer's real manifest proof (`buildQbftManifestConfigProof` encodes the live manifest), and Hiero's side takes Besu's manifest proof too. Besu's view of Hiero goes through `HieroE2EVerifier` on a smart-contracts tree without the TSS v2 verifier; on one with it (`HintsVerifier` and `HieroVerifier`, which take no trust input at deploy) the channel opens on `HieroVerifier` itself with the peer's real config and manifest proofs, which `frameHieroProofForV2` (`shared/lib/hiero-v2-proof.ts`) re-frames: the 11,368-byte WRAPS proof cut from the block signature and the state proof inside a version-1 envelope.
- hiero1 has its HAPI TLS certificate, so it advertises its TLS port (50212) and certificate: a second forward serves that port on the advertised address (`/tmp/clpr-e2e-hapi-advertised-tls-pf.pid`), from `svc/network-node1` because haproxy's 50212 listener is plaintext, and every relay is installed with `grpc.clientTls.mode=auto` and the node's certificate pinned by its SHA-384 hash (`HIERO_NODE_CERT_HASH`, read from the node in stage 1; `install_relay_release`).

## Configuration

A local or CI run needs no configuration and no `.env`. What the run deploys, it generates, and everything else has a default:

- **Generated:** the deployed addresses, connection and connector ids, relay keys and the Hiero deployer account go to a gitignored **generated state store** (`<product>/runtime/generated.json`), read back by tests (TS) and shell (`jq`).
- **Defaulted:** the deployer keys are dev accounts the local chains fund at genesis (`set-env-vars.sh`, and `applyDevKeyDefaults` in `shared/lib/env.ts` for a vitest run that didn't source it). The RPC URLs come from the network catalog (`catalog/networks.ts`), and the paths from the scripts that read them.

You supply values in one case:

- **An external environment**, networks someone else deployed and wired, registered in `catalog/environments.ts` (none is registered today). A run deploys nothing there, so you provide its endpoints, a funded key, and the addresses and ids already deployed on it. Every one of them goes in your `.env` under the environment's prefix, so one `.env` holds every environment side by side, and `--env` switches between them:

  ```bash
  # .env
  STAGING_DEPLOYER_PRIVATE_KEY=0x…
  STAGING_BESU_RPC_URL=https://…

  npm run clpr:test -- --env staging     # no setup: a plan for the `staging` environment, a preflight, then the tests
  ```

  A run with `--env <id>` loads only the `<ID>_` variables, prefix stripped, so the tests read the names a local run reads; a local run sees none of them. Each environment's template lists every variable it needs (`docs/scenario-catalog/environments/<id>.env.example`), and its page says who to ask for the values and what to watch for ([Adding an external environment](docs/scenario-catalog/README.md#adding-an-external-environment)).

**Where a value comes from**, highest first: the generated store, the shell, `.env`, then the default. A run with `--env` reads no generated store, and takes the environment's prefixed values over unprefixed ones. `.env` is optional, read-only user config at the repo root; `clpr/.env` replaces it, and `ENV_FILE` names another file. [`.env.example`](.env.example) lists every setting with its default, all commented out. Tooling never writes `.env`. Sibling refs belong in `shared/e2e-refs*.json`; a legacy `HIERO_REF` variable (e.g. left in an old `.env`) still overrides both.

## Layout

<!-- markdownlint-disable MD013 -->
```text
catalog/    the capability registry and the network catalog with each network's
            facts (catalog/README.md), imported via #catalog/*
shared/     network bring-up, charts, fixtures, all shared TS (registry, state
            store, provider/codecs) imported via #shared/*, and e2e-refs.json
            (the external sibling-repo ref pins)
clpr/       CLPR scenarios, scripts, tests, lib, docs, reports, runtime  (npm run clpr:*)
.github/    workflows + CI machinery (resolve-refs, run-setup, report)
docs/       the test catalog (docs/test-catalog) and scenario catalog (docs/scenario-catalog)
```
<!-- markdownlint-enable MD013 -->

## Test suites

TypeScript tests live in `clpr/test/`. They run as **stage 6** of the pipeline (only for scenarios that declare `suites`), or directly against a live environment:

<!-- markdownlint-disable MD013 -->
```bash
npm run clpr:test                                   # default CLPR scenarios' suites
npm run clpr:test -- --scenarios clpr-happy-besu-hiero
npm run test:unit                                   # pure-logic specs, no chain
```
<!-- markdownlint-enable MD013 -->

The runners and their sequential and concurrent modes are described in [How stage 6 runs the tests](#how-stage-6-runs-the-tests); they exit non-zero if any gating suite failed. Without a provisioned environment, the files bound to the catalog fail at collection, naming the setup command.

| Suite | Provisioned by scenario | What it exercises |
| --- | --- | --- |
| `transport/pingpong.test.ts` | `clpr-happy-besu-hiero`, `clpr-dual-evm-two-relays` | Round trips on every direct pair the run provides, both ways (PP1–PP3): a ping delivered, its pong returned, messages both ways at once, and several in a row. |
| `apps/one-way-messaging.test.ts` | `clpr-happy-besu-hiero` | One-way messaging Besu ↔ Hiero (OW1–OW4): the receiver stores what it is sent, and the reply to a sender without `onClprResponse` is acknowledged. |
| `apps/oracle-relay.test.ts`, `apps/token-bridges.test.ts`, `apps/nft-bridge.test.ts`, `apps/cross-chain-governance.test.ts` | `clpr-happy-besu-hiero` | The application use cases over Besu ↔ Hiero (OR, TB, NB, GV), each on contracts it deploys. |
| `failure/failure-cases.test.ts` | `clpr-happy-besu-hiero` | Negative paths asserting the specific failure (`ClprConnectorNotFound`, `APPLICATION_ERROR` via a real Hiero→Besu round trip, a receiver refusing a forged delivery), plus a `closeChannel` ABI shape check. |
| `failure/hiero-failure-paths.test.ts` | `clpr-happy-besu-hiero` | CLPR transactions Hiero rejects, each asserted by its response code (yahcli, from a user account), and the `CONNECTOR_NOT_FOUND` / `CONNECTOR_UNDERFUNDED` replies Hiero sends back to a Besu sender. |
| `transport/channel-close.test.ts` | `clpr-happy-besu-hiero` | Closes two dedicated Besu↔Hiero channels, one from each side, following each ledger's statuses (Hiero's from its block stream): in-flight messages are answered, and a closed channel rejects sends and a second close on both. |
| `transport/read-apis.test.ts` | `clpr-happy-besu-hiero` | Reads back what setup wrote through the CLPR read APIs: each ledger's `getLedgerConfiguration` (Hiero's query, Besu's view), Hiero's `getEndpointManifest`, and Besu's channel, endpoint, connector, message and economic getters (hashes recomputed, counts checked against the service's logs). |
| `load/stress.test.ts` | the nightly's `nightly-primary-stress` part (`class:stress`, besu1→hiero1) | Throughput / burst / sustained-load with bounded in-flight backpressure. |
| `transport/lifecycle.test.ts` | `clpr-dual-evm-two-relays` | Graceful close drains an in-flight message, both chains converge to `CLOSED`; send-on-closed reverts. |
| `failure/connector-economics.test.ts` | `clpr-dual-evm-two-relays` | On its own connectors: delivery charges, `CONNECTOR_UNDERFUNDED` and slashing on both ends, payment and inbound-callback faults, refused/reverting/re-entrant authorization, stake top-up, pending-withdrawal collection, and owner-only `updateEconomicConfiguration`. Runs alone. |
| `transport/parallel.test.ts` | `clpr-dual-evm-two-relays` | Two concurrent channels on one ClprService, no cross-talk. |
| `transport/endpoint-manifest.test.ts` | `clpr-dual-evm-two-relays` | An on-chain endpoint-manifest advance on one chain propagates to the peer's cached manifest via a real bundle proof. |
| `transport/endpoint-manifest-quiet.test.ts` | `clpr-happy-besu-hiero` | Once a channel from Hiero has carried a round trip and gone quiet, Hiero's node pays for no failed CLPR transaction (EM4). |
| `failure/service-reverts.test.ts` | `clpr-dual-evm-two-relays` | The custom errors the source's `ClprService` raises for each user-reachable precondition (sends, stake top-ups, channel and connector completion and removal, endpoints, owner-only calls, pull payments), each asserted by name. |
| `adversarial/bundle-prefix-backlog.test.ts` | `clpr-dual-evm-bundle-prefix-backlog` | Bundle-prefix backlog drains between the two Besu chains; wedges its channel if it cannot. |
| `adversarial/bundle-adversarial.test.ts`, `adversarial/relay-outage.test.ts` | `clpr-adversarial-transport` | Adversarial bundle transport and relay outage/recovery on dedicated channels. |
| *helper unit specs* (`**/*.spec.ts`) | — (`npm run test:unit`) | Protobuf codecs, signers, the catalog and scenario registry — no chain. |

## Continuous integration

`.github/workflows/e2e-report-clpr.yml` builds the in-repo siblings in place, checks out hiero-consensus-node at its pinned ref, runs the staged pipeline (`clpr/scripts/setup-scenarios.sh` via `.github/scripts/run-setup.sh`), runs the selected scenarios' suites, and uploads a markdown report, diagnostics and per-suite logs as artifacts. It runs on `ubuntu-latest` and needs no secret beyond the workflow's `GITHUB_TOKEN`.

### When it runs

It runs on **`workflow_dispatch`** only: dispatch it from the Actions UI or CLI, optionally overriding the hiero-consensus-node ref, scoping scenarios, or injecting env vars.

Every run is planned first, in a `plan` job that starts no cluster (`.github/scripts/plan-e2e.sh`). It picks the run profile from the dispatch's `profile` input (default `manual`), plans it with `clpr:plan --profile`, uploads the plan and writes it to the run's Summary page. Each shard of the plan then runs as a job of its own, `e2e (<shard>)`, in parallel and with its own cluster, and the `e2e` job makes the run's one result from them. How to change what runs when: [catalog/README.md](catalog/README.md#changing-what-runs-when).

### Defaults

- **Sibling refs** from [`shared/e2e-refs.json`](shared/e2e-refs.json).
- **Scenarios** = the full default set of presets (blank `test_suites` input), i.e. the presets without `enabledByDefault: false` (`npm run clpr:plan -- scenario-ids`): `clpr-happy-besu-hiero` (+ the unit specs), `clpr-dual-evm-two-relays` (pingpong, lifecycle, parallel-connections, endpoint-manifest-advance, connector-economics, service-reverts), `clpr-dual-evm-bundle-prefix-backlog` and `clpr-adversarial-transport`, on besu1, besu2 and hiero1.

### Manual dispatch

```bash
# Full default set against today's refs
gh workflow run e2e-report-clpr.yml --ref main

# Scope to specific scenario ids
gh workflow run e2e-report-clpr.yml --ref main \
  -f test_suites=clpr-happy-besu-hiero

# Override the hiero-consensus-node ref + inject an env var
gh workflow run e2e-report-clpr.yml --ref main \
  -f refs='{"hiero-consensus-node":"my-branch"}' \
  -f env_overrides='{"CLPR_DEBUG_LOGGING":"true"}'
```

`test_suites` is a comma/space-separated list of **scenario ids** (blank = the default set). `refs` is a JSON object of repo → branch/tag/SHA; each entry overrides that repo's `shared/e2e-refs.json` pin, and an unknown repo name fails the run rather than being ignored.

The workflow is a thin caller of [`e2e-report-reusable.yml`](../.github/workflows/e2e-report-reusable.yml), which holds the `plan` job, the `shard` job (one per shard of the plan) and the `e2e` job (the run's one result). Its sibling checkout, ref validation and run metadata are driven by `.github/scripts/resolve-refs.ts`.

The tool installs and the setup prerequisites run in the background (`.github/scripts/bg-task.sh`, `install-ci-tools.sh`) and so do the cache restores (`.github/actions/bg-cache`); the "Wait for caches" and "Setup prerequisites" steps join them.

### What gets emitted

See [`clpr/reports/README.md`](clpr/reports/README.md) for finding and reading reports.

Each shard of the run's plan is a job of its own, `e2e (<shard>)`. The names below are those of the `primary` shard, which keeps the names of the product's single job. Any other shard puts its name before the run id in the run-id-only names (`e2e-logs-<shard>-<run-id>`) and after the product in the others (`e2e-meta-<workflow>-<shard>-…`, `e2e-coverage-<product>-<shard>-…`). Its sidecar has a `shard` field, and its drift and coverage baselines are the same shard's earlier runs. A speed shard (a phase split off a shard onto a job of its own, such as `primary-stress`) is named the same way; the sidecars of the parts of a split shard list every part (`speed_shards`). The run's `e2e` job makes the one result from the shard jobs; its job summary has a row per shard.

- The **plan** (`e2e-plan-<run-id>`): `plan.json`, the plan the `plan` job made (its profile, shards and executions, and what can't run anywhere), with its job summary `summary.md`. Each shard job copies it into `.e2e-run/plan/` and runs its own shard of it.
- A markdown **report artifact** (`e2e-report-<run-id>`, 30-day retention): resolved refs, runner info, the plan's summary, per-stage setup outcome, per-suite results, links to the run. It is also appended to the run's Summary page.
- A **`.meta.json` sidecar artifact** (`e2e-meta-<workflow>-<lane>-<category>-<status>-<run-id>`, 90-day retention): the machine-readable summary of the run (pass/fail, trigger, resolved sibling SHAs).
- **`.e2e-run/setup.log`** (full setup output) and **`.e2e-run/steps.jsonl`** (parsed step records from `.github/scripts/run-setup.sh`; for the parallel stages it adds `task_summary_count`, `task_failed_count` and `task_summaries[]` with `task_id`, `status`, `log`).
- **`.e2e-run/tests/<suite>.{json,exit}`** for every suite stage 6 runs (vitest JSON report, exit code): each test file and the unit specs (`unit`). A suite the runner skips on purpose has `<suite>.skipped` with the reason instead, and the report lists it as skipped. **`.e2e-run/tests/network-touches.jsonl`** holds what each bound test reached while it ran: the networks its HTTP and gRPC requests, its yahcli and kubectl commands reached, and what reached no network (`shared/lib/network-touches.ts`); the report's "Networks exercised" and "Suite routes" sections are built from it, and, in a run with more than one shard, the same sections across all of them in the summary of the `e2e` job. The file exists as soon as a test file loads the recorder, so a run whose bound tests reached nothing has an empty one. Also **`.e2e-run/tests.status`**, stage 6's own exit code, and **`.e2e-run/diagnostics/`** (kubectl get / describe / logs / events, helm list, node logs, sibling SHAs).
- The whole `.e2e-run/` directory as the **`e2e-logs-<run-id>`** artifact (15-day retention), minus `coverage-inputs/`.
- An **API-surface coverage report** (`e2e-coverage-<product>-<lane>-<category>-<run-id>`, 90-day retention): `coverage.json`, a self-contained `index.html` and `summary.md`, which is also appended to the run's Summary page. It measures how much of the CLPR APIs the run exercised (Hiero's own transactions, services and state are out of scope): the ClprService gRPC methods, queries included, from the Hiero node's own per-method call counters; CLPR transaction types, request fields, response codes and state changes from the Hiero node's block stream (copied from the node pod, or from the Solo MinIO bucket without a block node); CLPR message types, reply statuses, bundle shapes and channel transitions; and contract functions, events and custom errors on Besu, Ethereum and Hiero, with contracts identified by their deployed code, the CLPR system contracts on Hiero by address, and Hiero's inner calls and events read from the node's EVM traces. Hits are split into setup and per-suite traffic by `.e2e-run/coverage-inputs/windows.jsonl`, and the report diffs against a baseline run of the same product and shard. Both `index.html` and `summary.md` open with a summary: covered / total per area (the CLPR gRPC methods, CLPR transaction types, and the functions and events of the EVM contracts the run touched), and one overall percentage, the equal-weight mean of the areas the run has surface in (`coverage.json` `summary`). The HTML adds the overall's trend over the nightlies: each report carries the points of the nightlies before it (`trend`, 90 days), so a run extends its baseline's trend and needs no other report. Report-only: it never changes a run's outcome. Its raw inputs (block files, chain scans, proto snapshots) are the **`e2e-coverage-inputs-<run-id>`** artifact (7-day retention); `npm run coverage:analyze -- --inputs <dir> --out <dir>` re-runs the analysis on them offline. Locally, `npm run clpr:coverage` does the same against the live environment and writes `<product>/runtime/coverage/`.

## Teardown

Teardown tears down the whole kind cluster's contents. None of them touches your `.env` or removes the sibling work clones (setup re-clones one by itself when its ref moves).

| Command | Mode | Removes | Keeps |
| --- | --- | --- | --- |
| `npm run clpr:teardown` | **Default** | relay, Besu, Ethereum and Solo releases with their PVCs; generated state; port-forwards | cluster, built images, `~/.solo` |
| `npm run teardown` | **Fast** (`TEARDOWN_FAST=1`) | the cluster (`kind delete cluster`, skipping the per-release uninstalls), `~/.solo`, generated state, port-forwards | built images |
| `TEARDOWN_NUKE=1 npm run clpr:teardown` | **Nuke** | everything Fast removes, plus the `clpr-relay:latest` image | — |

- **Default** keeps the cluster and images so the next setup can reuse them. In order it clears `clpr/runtime/` and `shared/runtime/` (except the work clones); kills host-side port-forwards; uninstalls every relay release (`clpr-relay*`: the fixed ones, and the `clpr-relay-<on>-<peer>` a generated CLPR pair installs) with its signing Secret, then the Besu and Ethereum releases with their PVCs; and finally tears Solo down (consensus nodes, Mirror Node, Block Node with its PVCs, orphan releases and PVCs, consensus network, deployment).
- **Fast** and **Nuke** both remove `~/.solo`, so either resets a Solo local config that has drifted from the cluster. Nuke only adds the removal of `clpr-relay:latest`, which every setup rebuilds anyway.

| Variable | Default | Effect |
| --- | --- | --- |
| `TEARDOWN_NUKE` | `0` | Set to `1` for the nuke mode |
| `NAMESPACE` | `default` | Kubernetes namespace for Helm releases and PVCs |
| `HIERO_DEPLOYMENT` | `clpr-e2e` | Solo deployment name. Setup always deploys `clpr-e2e`, so leave it. |
| `HIERO_CLUSTER_REF` | `kind-solo` | Solo cluster-ref → kube context |
| `KIND_CLUSTER` | `solo` | Kind cluster that fast and nuke modes delete. Setup always creates and uses `solo`, so leave it. |
