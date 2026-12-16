# Scenario catalog

The scenario catalog holds the prose for the environment side of the tests: the networks, the topologies that wire them together, and the external environments. A page carries what code can't say: why the thing exists, how it is provisioned or redeployed, the quirks that have cost people sessions, and its history.

The data stays in code, and a page never copies it:

- Network definitions, with each network's capability facts, are in `catalog/networks.ts` ([the catalog README](../../catalog/README.md#network-facts)).
- Presets, the named runs that `--scenarios` and the `test_suites=` dispatch input select, are in `catalog/presets.ts` ([Adding a preset](#adding-a-preset)).
- The topology templates that wire a preset's networks, and the curated instances a preset can add, are in `catalog/topologies.ts`.
- Suites and their placement in a concurrent stage 6 are in `clpr/scenarios.ts`.

## Layout

```text
docs/scenario-catalog/
  README.md
  networks/      _template.md, and a page per network, <id>.md
  topologies/    _template.md, and a page per topology: direct-pair, curated
  environments/  _template.md, then per external environment its page, <id>.md, and its .env template,
                 <id>.env.example (generated: npm run catalog:env-templates)
```

Each folder's `_template.md` is the blank page for it. The test cases themselves are in [the test catalog](../test-catalog/README.md).

## Writing a page

1. **Copy the folder's `_template.md`** to `<id>.md`, where `<id>` is the network, topology or environment ID the code uses.
2. **Fill in each section,** and delete a section's guidance line once it has content.
3. **Write each quirk as symptom, cause, and what to do,** with the commit or issue that found it. A quirk earns its place by having cost someone a session.
4. **Leave out anything code already says:** a network's facts, its RPC and signer env vars, which scenarios include it, and which suites run on it. A copy drifts the moment the code changes. Point at the code instead.

The [`besu4` page](networks/besu4.md) is a worked example.

## Adding a preset

A preset is a short name for a run: the networks it brings up, the curated connections it needs, and the suites it runs. Every scenario ID (`clpr-happy-besu-hiero`, `clpr-eth`, …) is a preset, so `npm run clpr:setup -- --scenarios <id>`, `npm run clpr:test -- --scenarios <id>` and a workflow dispatch with `test_suites=<id>` all select one by name.

**When to add one:** a combination of networks and suites you will select again, locally or in a dispatch. For a one-off, `--networks` narrows the selected presets' networks instead. It never adds a pair that no selected preset holds. A subset of cases on networks a preset already brings up isn't a preset either: narrow the plan with `--cases` (`env_overrides={"E2E_CASES":"…"}` on a dispatch), as in [the catalog README](../../catalog/README.md#run-profiles-and-the-plan).

A preset never lists connections. The topology template wires its networks (`catalog/topologies.ts`): `direct-pair` connects every pair of CLPR endpoints whose proofs each side can check, by one connection named `main`.

A pair the wiring can't wire is left out, and `print-plan` names it on a `Not wired` line with the reason.

### Steps

1. **Add the entry** to `PRESETS` in `catalog/presets.ts`. Presets are selected in the order they are declared there, and that order is the order stage 6 runs their suites in and stage 5 wires their instances in, so place it deliberately.
2. **Fill in its fields:**

   | Field | What it says |
   | --- | --- |
   | `product` | `clpr`. |
   | `networks` | Network IDs from `catalog/networks.ts`. |
   | `curated` | Curated instances from `CURATED` in `catalog/topologies.ts`: dedicated connections its suites need, such as a channel that a suite closes. Both of an instance's networks must be among the preset's. |
   | `suites` | Suite IDs from `SUITE_FILES` (`clpr/scenarios.ts`), in run order. Leave it out for a provisioning-only preset, which runs stages 1–5 only. |
   | `gating` | `false`: its suites run and are reported, but never fail the run. Default `true`. |
   | `enabledByDefault` | `false`: selected only by name. Default `true`, which puts it in every default run (the primary shard of each profile's plan), so it adds to every run's cost. The default presets are the primary, whose networks are fixed, so a preset that brings in a network outside it stays `false`. |
3. **Need a connection no template opens?** Add a curated instance to `CURATED` in `catalog/topologies.ts` (its pair, each connection's `name` and `topology`, and a `note` saying why it exists), register the name as a value of the `channel` capability (`catalog/capabilities/harness.ts`; the type of `CURATED` fails `npm run build` until it is), add a channel of the same name to the pair in `clpr/lib/wiring/pairs.ts`, and name the instance in the preset's `curated`. `clpr/lib/wiring/wiring.spec.ts` fails until the channel exists. A case that runs on the channel requires `channel:<name>`, so it binds only where an instance wires it, and its test reaches the channel through its handle: `h.source.channel(h.destination, "<name>")`.
4. **Check it, with no cluster:**
   - `node_modules/.bin/tsx clpr/scripts/plan.ts print-plan --scenarios <id>` shows its networks, the instances it wires, anything not wired, and its suites.
   - `node_modules/.bin/tsx clpr/scripts/plan.ts wiring --scenarios <id>` shows the CLPR pairs and channels stage 5 opens.
   - `npx vitest run -c shared/vitest.config.ts shared/lib/scenarios/presets.spec.ts shared/lib/scenarios/suite-catalog.spec.ts` checks what it names, and that its suites resolve and have a placement.
5. **Run it:** `npm run clpr:setup -- --scenarios <id>`, or a dispatch of `e2e-report-clpr.yml` with `test_suites=<id>`.

### What it changes elsewhere

- **The gap report** (`npm run catalog:report`) counts a preset with `enabledByDefault` as scheduled, so adding or enabling one can take capability values and cases off the report.

## Adding a network

The checklist for bringing a chain into the catalog: what to author, in order, and how to see what it costs CI before it merges. Every onboarding PR follows it, and fixes any step that didn't match in the same PR, so it stays true.

### What you author depends on the kind of network

| Kind | Example | Steps |
| --- | --- | --- |
| Another copy of an existing type | `besu2`, a second Besu | 2 and 8; check 5–7 and 9 |
| A new EVM chain with an existing proof type | another QBFT chain | all nine; step 1 for its `vm` only |
| A new proof type | a chain with its own finality certificates | all nine. Its relay package (`core/endpoint/`) and its verifiers (`ledgers/evm/`, and hiero-consensus-node for Hiero) come first. |
| A non-EVM chain | a chain reached over its own native API | all nine, plus a chain client for its interface and a handle implementation (step 5), and a wiring family for its CLPR service (step 4): no `rpc` and no `signerKeyEnv`, `vm: null`. It can join stage by stage: an entry with `role: []` and steps 2, 3 and 6–9 is stage 1 only, its page saying what each later stage needs |

The networks the default presets use are the primary, and they stay fixed: a new network runs in shards of its own, so it never lengthens the primary job.

### Steps

1. **Register its vocabulary.** A new `vm`, `proof`, `prover` or `verifier` value goes in its namespace's file under `catalog/capabilities/`, a prover or verifier with its `IMPLEMENTATIONS` entry: [Adding a capability value](../../catalog/README.md#adding-a-capability-value). `shared/lib/catalog/edges.spec.ts` derives both directions of every pair of catalog networks that hold a role, so each pair needs a prover for each side's proof and a verifier for it on the other side's CLPR service.
2. **Declare it in `catalog/networks.ts`.** One entry:

   | Field | What it says |
   | --- | --- |
   | `id` | The key, repeated. Lowercase letters and digits: it names its shards, and a shard id names CI jobs and artifacts. |
   | `type` | `besu`, `eth` or `hiero`. A new type also goes in `NetworkType` and in `INTERFACES` (`shared/lib/catalog/facts.ts`), which says what interfaces it exposes. |
   | `create` | The stage-1 script under `shared/scripts/networks/` and its args. Each arg reaches the script as a `--kebab-case` flag, and the CLPR wiring reads `releaseName` (the chart's `<release>-rpc` Service) and `chainId`. |
   | `rpc`, `signerKeyEnv` | The env var holding its JSON-RPC URL, its local default, and the env var holding the key that deploys and signs on it. Leave both out on a network with no JSON-RPC: code that needs them reads them through `jsonRpcOf`, which throws naming the network. |
   | `hapi` | A network exposing Hiero's native API only: its gRPC endpoint, node account, yahcli network and payer. |
   | `beacon` | A network exposing Ethereum's Beacon Node API only: the env var holding its URL, and its local default. |
   | `facts` | Its node values: `vm`, `proof`, `clpr-service`, `fee`, `token`, `role`. Declare every axis you know, `null` or `[]` where it has none, and leave out an axis you don't know: cases requiring it then run there as probes, on the nightly, until someone declares it ([Network facts](../../catalog/README.md#network-facts)). |
   | `cost.setupMinutes` | Its stage-1 task's minutes in CI: an estimate, saying so, until green runs measure it. |
   | `deliveryLatencyMs` | A network whose messages take longer than the usual 60 s to reach a peer, as eth1's wait for finality: the longest a delivery from it takes, measured on a live run across its slowest case. The CLPR test helpers wait that long for it (`deliveryWaitMs`, `clpr/test/helpers/app-harness.ts`). |

   Entries are in catalog order, which names a generated CLPR pair's keys: a pair of `besu2` and `hiero1` records `BESU2_HIERO1_CONNECTION_ID`. Add a new entry after the existing ones.
3. **Bring it up in stage 1.** Write `shared/scripts/networks/create-network-<type>-<shape>.sh` and its chart under `shared/charts/<type>/`. The script takes the entry's `create.args` as flags, and writes its port-forward's pid to `/tmp/clpr-e2e-<release>-pf.pid`, which teardown's glob clears. An image shared by every network of the type is pulled once, by a `prepare_*` task that `shared/scripts/networks/setup-networks.sh` queues by the create script's name; add the new script there.
4. **Wire it as a CLPR endpoint** (`role: clpr/endpoint`). The wiring primitives (`deploy-core`, `deploy-peer-verifier`, `init-core`, `connect`) take network ids and read the tables in `clpr/lib/wiring/`:
   - An endpoint with `vm: evm/besu`, `proof: qbft` and `clpr-service: solidity` needs no row: each of its pairs is generated, with a relay of its own on each EVM side (`clpr-relay-<on>-<peer>`). `clpr/lib/wiring/wiring.spec.ts` shows it on a `besux`.
   - A new `vm` goes in `CORE_VMS` (`networks.ts`), once `deploy-core` can deploy a CLPR core there.
   - A new proof type goes in `RELAY_PROOF_TYPES` (`networks.ts`), the relay chart's name for it, which each pair's relay is told its peer's proof by. Its verifier's deployment goes in `SOLIDITY_VERIFIERS` and, to pair it with `hiero1`, in `HIERO_VERIFIERS` (`verifiers.ts`). The name that deployment returns its verifier under goes in `VERIFIER_NAMES` (`pairs.ts`), which a generated pair records it by.
   - **A non-EVM CLPR service** is a wiring family of its own: `FAMILIES` (`networks.ts`) maps its value to it, and `deploy-core`, `init-core` and `connect` branch on the family. The pair's other side needs a verifier for its proofs, which `edges.spec.ts` lists as unsupported until one exists.
   - A proof whose relay needs settings of its own, as Ethereum's beacon API, gets them as chart values in `install_pair_relay` (`shared/scripts/components/relays-utils.lib.sh`), beside QBFT's bundle cap. The stage-5 overlay keeps them (`--reuse-values`).
   - `node_modules/.bin/tsx clpr/scripts/plan.ts print-plan --scenarios <preset>` names every pair it can't wire, with the reason.
5. **Let the tests reach it.** A test reaches a network through its role's handle. An existing implementation fits when the network provides what it needs (`catalog/handles.ts`, [Handle implementations](../../catalog/README.md#handle-implementations)); a network with an interface no chain client covers needs one (`shared/lib/chains/`; `ChainClient` takes the identity type as a parameter, for a chain whose identity isn't a key). Each concurrent track sends from its own key, funded per network: add the network to `TARGETS` in `shared/scripts/tests/fund-tx-senders.ts` and to `test_tracks_fund_networks` in `shared/scripts/lib/test-tracks.sh`. A network slower than the usual wait declares `deliveryLatencyMs` (step 2).
6. **Tear it down.** `clpr:teardown` uninstalls the network releases `shared/scripts/teardown/teardown.sh` names; add its release and workload there, and the host ports its port-forwards bind to the patterns of `kill_port_forwards`. Its relays need nothing: teardown uninstalls every `clpr-relay*` release and kills the port-forwards to their gRPC.
7. **Update the specs that pin the network list:** `shared/lib/scenarios/resolve.spec.ts` (every network id) and `shared/lib/catalog/facts.spec.ts` (each network's interfaces).
8. **Write its page:** `docs/scenario-catalog/networks/<id>.md`, from `networks/_template.md` ([Writing a page](#writing-a-page)).
9. **Leave its stage at `manual`.** A network no group in `SHARDING` (`catalog/profiles.ts`) lists runs on dispatches only, and its onboarding PR runs its probe slice (below). It moves to `nightly`, then `pr`, by putting it in a group at that stage. To `nightly` takes a dispatched run of its network shard that passes: on a branch, give it a group at stage `pr`, and dispatch the workflow there with the profile left blank (`manual` runs the network shard of every group at `pr`). A network whose wiring needs changes that haven't merged starts at `off` instead, in a group of its own, and moves to `manual` once they land.

### What its PR shows and runs

- **The plan diff.** Catalog Check's job summary compares each profile's plan with the base's and lists, for each network whose entry the PR adds or edits, what a pull request runs on it. A network at `manual` changes no profile's plan. Its group's stage does: the diff then shows the shards it adds to each run, a cluster each, and their executions ([The plan diff](../../catalog/README.md#the-plan-diff)).
- **Its probe slice.** A pull request or push that adds or edits a network's entry runs the cases tagged `probe` on the bindings that include it, in a shard of its own, `<id>-probe`, beside the primary. It gates like any other shard. A network at `off`, whose wiring hasn't joined runs, has none. With nothing there for it to run (no instance with the network, no probe case that binds on it, or only probe cases in test files not bound to the catalog yet), it runs no slice, and the plan says why.

### Example

`eth1` is a new VM and a new proof type: a CLPR endpoint.

```ts
// catalog/networks.ts
eth1: {
  id: "eth1",
  type: "eth",
  create: {
    script: "create-network-eth-single-node.sh",
    args: { releaseName: "eth1", chainId: 11155111, elHostPort: 8549, beaconHostPort: 5052 },
  },
  rpc: { urlEnv: "ETH1_RPC_URL", default: "http://localhost:8549" },
  beacon: { urlEnv: "ETH1_BEACON_URL", default: "http://localhost:5052" },
  signerKeyEnv: "DEPLOYER_PRIVATE_KEY",
  facts: {
    vm: "evm/geth",
    proof: "ethereum",
    "clpr-service": "solidity",
    fee: "native",
    token: ["erc20"],
    role: ["clpr/endpoint"],
  },
  deliveryLatencyMs: 240_000,
  cost: { setupMinutes: 2.5 },
},
```

Its edges derive from those facts: `ethereum@solidity` toward the other EVM endpoints and `ethereum@hcn` toward `hiero1`, and `qbft@solidity`, `hiero@solidity` back.

### Check it

```bash
npm run build                                            # a misspelled fact, or a new type missing from INTERFACES
npm run test:unit                                        # every edge derives, every role fits a handle, the pinned network lists
npm run clpr:plan -- --profile manual --bind <role>=<id> --explain   # its network shard: networks, instances, every execution and why
npm run clpr:plan -- --profile pr --base origin/main                  # what its PR runs: its probe slice, or why none
npm run catalog:check -- --base origin/main              # the plan diff, as the PR's check shows it
npm run catalog:report                                   # its undeclared axes, and the values no scheduled run exercises
```

To run its probe slice locally, write the plan and point setup at the slice's shard:

```bash
npm run clpr:plan -- --profile pr --base origin/main --out "${TMPDIR:-/tmp}/plan.json"
E2E_PLAN="${TMPDIR:-/tmp}/plan.json" E2E_SHARD=<id>-probe npm run clpr:setup
```

### Common mistakes

- **`null` or `[]` for an axis you don't know.** That makes it absent, so cases that need it never bind there. Leave the axis out.
- **Adding it to a default preset.** The default presets are the primary, whose networks are fixed. Select it with a preset of its own (`enabledByDefault: false`), or with its stage.
- **A group at stage `pr` straight away.** A network joins pull requests only after its record on the nightly, and only if it brings a capability value the primary lacks.
- **A new proof type without its verifier rows.** Its pairs aren't wired, so nothing binds on it and its probe slice is empty; `print-plan` and the PR's plan say which pair and why.
- **An `id` that isn't the key, or isn't lowercase letters and digits.** The plan step refuses a shard id that can't name a job.

## Adding an external environment

An external environment is a named set of networks the run doesn't create, already deployed and wired. None is registered today. A run against one is `npm run clpr:test -- --env <id>`: no setup, a plan built from its entry, a preflight, then stage 6.

### What lives where

| In the repo (`catalog/environments.ts`) | In your `.env`, never in the repo |
| --- | --- |
| The environment's id and its networks | RPC and mirror node URLs |
| Each network's type and facts | Signer keys |
| The connections already wired between them | Contract addresses, channel and connector ids |
| The **name** of every variable a run reads | Chain and CAIP-2 ids |

**The prefix rule.** Every variable of an environment carries its id as a prefix: `STAGING_DEPLOYER_PRIVATE_KEY`, `STAGING_BESU_RPC_URL` (a dash in the id becomes `_`). One `.env` holds every environment side by side. A run with `--env <id>` loads only that prefix, from the shell and the `.env`, and strips it, so tests read the names a local run reads. A local run sees none of them. `E2E_ENV`, which `--env` sets, comes from the shell or the flag only: a `.env` that sets it is ignored.

### Steps

1. **Add the entry** to `ENVIRONMENTS` in `catalog/environments.ts`. Its `id` is lowercase letters, digits and dashes, and its prefix must not start another environment's (`TESTNET_` and `TESTNET_EU_` would capture each other's variables). Each network:

   | Field | What it says |
   | --- | --- |
   | key | The network id. Reuse a `catalog/networks.ts` id (`besu1`, `hiero1`) for a network the tests should reach: its client, key names and fixtures come from that entry, and the types must match. A network with no such id is described, and plans leave it out with the reason. |
   | `type` | `besu`, `hiero`, … as in `catalog/networks.ts`. |
   | `rpcUrlEnv`, `mirrorRestUrlEnv`, `caipChainIdEnv` | The variables holding its JSON-RPC URL, its mirror node's REST URL and its CAIP-2 id. The preflight checks the chain id the JSON-RPC serves against the CAIP-2 id. |
   | `signerKeyEnv` | The variable holding the key the tests sign with. Every network reads `DEPLOYER_PRIVATE_KEY` today, so one key signs on every chain and must be funded on each. |
   | `hapi` | Leave it out. A network serves `interface:hapi` only where it is declared, and no HAPI client reads an environment's variables yet (`NO_HAPI_YET` in the file), so the cases that read Hiero through HAPI stay out of the plan. |
   | `facts` | What is deployed there, as for a local network, but declare only what is confirmed: on an external network an undeclared axis is absent, not unknown, so leaving one out keeps a case out, and declaring one that isn't there runs the case against nothing. |
   | `state` | By product, the state keys the tests read for it: the names setup records on a local run (`CLPR_SERVICE_ADDRESS`, `BESU_CAIP_CHAIN_ID`, …). `clpr/test/helpers/environment-state.spec.ts` checks them against the code that names them. |

   `connections` lists the connections already wired, with the state keys of each (the CLPR channel's `CONNECTION_ID` and `CONNECTOR_ID`). A run never creates or re-points them, and a route binds only over one of them.
2. **Write its `.env` template:** `npm run catalog:env-templates` renders `docs/scenario-catalog/environments/<id>.env.example` from the entry. Never edit it by hand: `catalog:check` fails when it differs from what the entry renders.
3. **Write its page:** `docs/scenario-catalog/environments/<id>.md`, from `environments/_template.md` ([Writing a page](#writing-a-page)): who runs it, how it is redeployed, its quirks.
4. **Check it, with no network:**
   - `npm run catalog:check` checks the prefixes, that no two networks name one variable, the facts' spelling, the connections, and the template.
   - `node_modules/.bin/tsx clpr/scripts/plan.ts --profile external-<id> --check warn` prints what a run plans there, and why each other case can't run. A plan-time gap is a warning there, not an error: what is deployed isn't this repo's to change.
5. **Run it:** paste the template into your `.env`, fill in the values from whoever runs the environment, and run `npm run clpr:test -- --env <id>`.

### What a run against one does

- **No setup and no local store.** It reads and writes `clpr/runtime/env-<id>/`, never a local run's `generated.json`. Setup and every stage script refuse `E2E_ENV`: only the test runners run against an environment.
- **Its own plan:** the `external-<id>` profile, one shard, closed world. Cases that need a fresh chain (`env:local`) or harness control (`harness:*`: a relay outage) drop out, and so do `class:stress`, `class:burst`, `class:replay`, `class:fault` and known issues. Only files bound to the catalog run, so each runs only its planned cases.
- **Sequential.** Concurrent tracks would each fund a key derived from the deployer's on every network, on a shared environment with real funds, so `E2E_TEST_POOL_SIZE` is ignored.
- **A preflight first,** which names, before any test, each variable that isn't set (by its prefixed name), each JSON-RPC that doesn't answer, each chain id that doesn't match, and each contract address without code. It doesn't check yet that the connections are active, or the mirror node.

### Common mistakes

- **A test that reads a new state key, and no registry entry for it.** The environment-state specs fail. Add the key to the entry's `state`, and run `npm run catalog:env-templates`.
- **A case that changes what others share,** such as a manifest every peer reads, or that compares with what this run's own setup did (its init's config, its relay's ConfigMap). Give it `env:local` in its test-catalog entry, as `EM1` and `RA1` have.
- **A TLS-intercepting proxy** (Zscaler) makes Node refuse the endpoints, with `unable to get local issuer certificate`. Point `NODE_EXTRA_CA_CERTS` at the proxy's root CA; never turn verification off.
