# Catalog

The catalog is the data the test architecture plans from: the capability vocabulary, what implements each proof verifier and prover, every network with its facts, and the run profiles that say what each trigger runs. It is TypeScript, so `npm run build` checks it. The test cases that use the vocabulary are in [the test catalog](../docs/test-catalog/README.md), and the prose about each network is in [the scenario catalog](../docs/scenario-catalog/README.md).

- [Layout](#layout)
- [Capabilities](#capabilities)
- [Network facts](#network-facts)
- [Adding a capability value](#adding-a-capability-value)
- [Handle implementations](#handle-implementations)
- [Run profiles and the plan](#run-profiles-and-the-plan)
- [Changing what runs when](#changing-what-runs-when)
- [Checks and the gap report](#checks-and-the-gap-report)

## Layout

```text
catalog/
  README.md            this file
  capabilities.ts      the registry: composes the namespaces below, and its types
  capabilities/
    harness.ts         vm, interface, token, the role axis, topology, harness, env      harness maintainers
    clpr.ts            proof, signers, clpr-service, fee, prover, verifier, rotation,   CLPR core
                       role:clpr/*, IMPLEMENTATIONS (where each prover and verifier
                       lives) and ROTATION_FOLLOWED_ON (which verifiers follow each
                       signing set)
  networks.ts          every network: how to create and reach it, its facts, what it can host, its setup cost
  handles.ts           each role's handle implementations, and what a network needs for each
  topologies.ts        the topology template (direct-pair) and the curated instances
  presets.ts           the presets: the named runs --scenarios selects (docs/scenario-catalog, "Adding a preset")
  profiles.ts          the run profiles (pr, push, nightly, manual), and the network groups and their stages
  impact.ts            the impact rules' types, and the map the planner applies to this repo's changes
  impact/
    clpr-e2e.ts        which runs a change to each of this harness's paths can affect (product scoping)
```

- **Each namespace's owner has a file of its own.** A new value needs its namespace owner's review; a new axis also needs the harness maintainers'.
- **`shared/lib/scenarios/networks.ts` re-exports `networks.ts`,** so older imports keep working.
- **The code that reads the catalog** is under `shared/lib/catalog/`:
  - `facts.ts` gives a network's full facts and resolves a requirement against them;
  - `edges.ts` derives an edge's prover, verifier and rotation;
  - `parse.ts` reads the test catalog's `yaml case` blocks;
  - `match.ts` binds a case's roles to a scenario's networks;
  - `instances.ts` reads a scenario instance, or what setup recorded as provisioned, as what it provides;
  - `collect.ts` lists the tests' titles with vitest, and reads the catalog IDs they carry;
  - `handles.ts` says whether a handle implementation reaches the network a role is bound to;
  - `plan.ts` and `runtime.ts` are the binding runtime: the plan a run takes, and `bindCases` ([Write the test](../docs/test-catalog/README.md#4a-a-case-in-an-existing-file));
  - `bindings.ts` reads a bound test file's source for the rules on its tests and facets;
  - `planner.ts` turns a run profile into a plan, and `plan-check.ts` is the plan-time check ([Run profiles and the plan](#run-profiles-and-the-plan));
  - `plan-diff.ts` compares two plans of a profile ([The plan diff](#the-plan-diff));
  - `impact.ts` applies impact rules to a change's paths ([Changing what runs when](#changing-what-runs-when));
  - `check.ts` and `report.ts` are `catalog:check`'s rules and the gap report ([Checks and the gap report](#checks-and-the-gap-report)).

  None of it imports `clpr/`, which `boundary.spec.ts` and `catalog:check` enforce. `shared/scripts/catalog/` reads the product and hands its data over.

## Capabilities

A capability is `axis:value`: `vm:evm/besu`, `signers:rotatable/qbft-contract`, `env:local`.

- **Values are paths.** A requirement on a prefix is met by any value below it, by whole segments: `vm:evm` is met by `vm:evm/besu`, `vm:evm/geth` and `vm:evm/hiero`; `vm:evm/besu` only by itself.
- **Levels.**
  - A **node** value belongs to one network: declared in its facts, or derived (`interface`, `env`).
  - An **edge** value (`prover`, `verifier`, `rotation`) belongs to one direction of a connection. It is derived from the two networks and `IMPLEMENTATIONS`: on A→B, A's proof picks the prover, and B's CLPR service picks where the verifier runs (`qbft@hcn`, `hiero@solidity`). `rotation:followed` holds when B's trust anchor for A follows A's signing set: `ROTATION_FOLLOWED_ON` lists the verifier under A's `signers` value. A case requires edge values on a route leg (`routes[].requires`), and the leg binds only over an edge that provides each one; an edge value is never unknown.
  - A **scenario** value (`topology`, `harness`) belongs to the whole scenario.
- **Resolution.** A requirement on a network resolves to one of three states:

  | State | When | Effect on a binding |
  |---|---|---|
  | provided | a value the network holds matches | compatible |
  | absent | the axis is declared, and nothing matches | incompatible |
  | unknown | the axis isn't declared | a non-gating probe |

  On a network the harness doesn't provision (`env:external/*`), an undeclared axis is absent, never unknown, so nothing probes a network someone else operates.
- **`env:local`** is what every network in `networks.ts` provides: the run created it. A case requires it when its assertions hold only on chains this run alone has used: a fresh state (a channel nothing has closed, an empty queue, a manifest still at version 1), or exact totals on shared contracts (a pending count that grows by exactly the burst). Exact deltas on contracts the case deploys for itself don't need it.
- **The registry is the only spelling.** `npm run build` rejects a network fact or an `IMPLEMENTATIONS` key that isn't registered, and `parseCapability` in `shared/lib/catalog/facts.ts` rejects any other unregistered reference. `npm run test:unit` runs it on every `yaml case` block, so a misspelled value there fails with the file, line and case.

## Network facts

Each entry in `networks.ts` has, beside its create and RPC config:

| Field | What it says |
|---|---|
| `facts` | Its node values: `vm`, `proof`, `signers`, `clpr-service`, `fee`, `token`, `role` |
| `cost.setupMinutes` | How long its stage-1 task takes in CI: the median of recent green runs, unless the entry says it's an estimate |

Three ways to state a fact:

- **A value** (`proof: "qbft"`, `token: ["erc20"]`): the network has it.
- **`null` or `[]`** (`signers: null`, `role: []`): the network has none. The axis is declared, so a requirement on it is absent.
- **No key**: not known. A requirement on it is unknown, so the network gets probe runs until someone declares it.

Two axes are never declared, because they are derived:

- **`interface`** comes from the network's type: `evm` (JSON-RPC) on every type, `hapi` on Hiero, and `beacon` (the Beacon Node API) on Ethereum. A network with `vm: null` gets no `evm`. So hiero1 has `evm` and `hapi`, and eth1 `evm` and `beacon`.
- **`env`** is `local` on every network here.

## Adding a capability value

**When:** a case needs to say something about a network, a connection or a scenario that no registered value says: a harness capability, a new chain's VM or proof, a way to rotate its signers.

### Steps

1. **Find the axis.** Use an existing one: the [Layout](#layout) lists them by file. A new axis is rare. It needs the harness maintainers' review, and, for a node fact, a field in `NetworkFacts` in `networks.ts`.
2. **Name the value.** Use a lowercase path, under an existing parent where one fits (`evm/<chain>`). Name what the capability is, not the network that has it or the case that needs it.
3. **Add one line in the owner's file,** in the axis's `values`: `"<value>": { description: "<what it means>" }`.
   - If nothing provides it yet, add `status: "provisional", expires: "<YYYY-MM-DD>"`: the date by which it is provided or removed.
   - For a `prover` or `verifier` value, add its `IMPLEMENTATIONS` entry too: the repo and the paths of the code. The type requires one for every value.
   - For a `signers` value, add its `ROTATION_FOLLOWED_ON` row too: the verifiers whose trust anchor follows its signing set, empty if none does. The type requires one for every value.
4. **Declare it where it holds.** For a node value, add it to the `facts` of every network in `networks.ts` that has it in every run. Edge values are derived, so there is nothing to declare.
5. **Require it** in the cases that need it: in the case's `requires`, in a role's `requires` for a node value, or in a route leg's `requires` for an edge value ([the test catalog's case fields](../docs/test-catalog/README.md#case-fields)).
6. **To retire a value,** mark it `status: "deprecated", replacedBy: "<successor>"`. Don't delete it while anything refers to it.

### Example

`signers:rotatable/qbft-contract` says a test can rotate a network's QBFT validator set by rewriting a validator contract's array. Only a network in QBFT contract mode has it, so it is a node fact that network declares.

```ts
// catalog/capabilities/clpr.ts, in the signers axis's values
"rotatable/qbft-contract": { description: "Several QBFT validators whose set a validator contract's address[] holds (contract mode); …" },
```

```ts
// catalog/networks.ts, in besu4's facts
signers: "rotatable/qbft-contract",
```

```yaml
# docs/test-catalog/clpr/verifier/signer-rotation.md, in VR6's yaml case block
source: { requires: [role:clpr/endpoint, signers:rotatable/qbft-contract, interface:evm] }
```

### Check it

```bash
npm run build                                   # a misspelled fact or IMPLEMENTATIONS key fails here
npm run test:unit -- shared/lib/catalog         # descriptions, verifier names, implementation repos, resolution, every yaml case block
npm run catalog:check                           # an orphan warning if nothing declares or requires it
npm run catalog:report                          # who provides it, and whether a scheduled run exercises it
grep -rn "signers:rotatable/qbft-contract" catalog docs/test-catalog   # who declares it, and who requires it
```

### Common mistakes

- **A new axis for what is a value of an existing one.** `signers:rotatable/<mechanism>`, not a new `contract-rotation` axis.
- **A value named after a network or a case** (`vm:besu1`, `signers:vr6`). The next network or case can't reuse it.
- **A spelling variant of a registered value** (`proof:q-bft`, `signers:rotatable-contract`). It would match nothing, so `npm run test:unit` rejects it.
- **`[]` or `null` when you mean "don't know".** That makes the network absent, so cases that need the value never bind there. Leave the axis out instead: then it gets probe runs.
- **A fact that holds only in some runs.** A network's facts hold whenever it is brought up. A feature that a case-specific config switches on isn't one.
- **Deleting or renaming a value that cases still use.** Deprecate it with `replacedBy`.

## Handle implementations

A test bound with `bindCases` reaches each network through its role's handle, and the product builds the handle (`loadRoleHandles`, in `clpr/test/helpers/role-handles.ts`). `handles.ts` lists, for each role value, the implementations of its handle and what a network must provide for each: a CLPR endpoint's `hiero` implementation needs `clpr-service:native/hcn` and `interface:evm`, and its `solidity` implementation needs `clpr-service:solidity` and `interface:evm`. A binding whose network no implementation fits is ineligible, never a probe, since the test code can't run there, and the gap report says which implementation it lacks. A role value with no entry has no handles yet, so its cases aren't filtered by it.

A non-EVM network gets its own implementation, whose handle carries a facet for its own interface and no EVM facet, so a case that reads `interface:evm` through it doesn't bind there.

**When:** a product's tests need a role on a kind of network no implementation fits, such as a CLPR endpoint reached only over a non-EVM interface, or a role that has no handles yet.

### Steps

1. **List the implementation** under its role value in `handles.ts`, with a description and the node values it needs, in the order they should be tried.
2. **Build it:** add a builder for it to the product's builder table, next to the others. The table is typed to cover every implementation `handles.ts` lists, so `npm run build` fails until it does.
3. **Give it the operations** the bound files call, mapped onto that kind of network, and a facet for each interface the network exposes.

### Example

```ts
// catalog/handles.ts
"clpr/endpoint": {
  solidity: { description: "An endpoint whose CLPR service is the Solidity ClprService: …", requires: ["clpr-service:solidity", "interface:evm"] },
  hiero: { description: "Hiero's native CLPR service: …", requires: ["clpr-service:native/hcn", "interface:evm"] },
},
```

```ts
// clpr/test/helpers/role-handles.ts
const BUILDERS = {
  "clpr/endpoint": {
    solidity: (ctx) => endpoint(ctx, "solidity", armedApp),
    hiero: (ctx) => endpoint(ctx, "hiero", echoApp),
  },
} satisfies HandleBuilders;
```

### Check it

```bash
npm run build                                                        # every listed implementation has a builder
npx vitest run -c shared/vitest.config.ts shared/lib/catalog/handles.spec.ts   # every network holding a role fits one of its implementations
npm run catalog:report                                               # "no handle implementation fits" names any binding none reaches
```

### Common mistakes

- **Requiring a value the network leaves undeclared.** An implementation needs its values provided: unknown isn't enough.
- **An implementation no existing network fits, listed first.** Implementations are tried in order, and the first that fits is built.
- **A new role value with an entry but no builder for it in the product that binds it.** Loading the binding's handles fails, naming the role.

## Run profiles and the plan

`profiles.ts` says what each trigger runs. A profile leaves cases out by tag and by stage-6 phase, says whether probes run, and names the shards it holds beside the primary. The planner (`shared/lib/catalog/planner.ts`) turns a profile into a plan: every implemented case the profile doesn't leave out, on every compatible binding of each shard (one of each set of equivalent bindings), bound as the binding runtime binds it, on networks a handle implementation reaches. Of equivalent bindings, a shard after the primary runs one that no earlier shard runs, where there is one. A network shard goes further: it drops an execution equivalent to one an earlier shard runs, so it runs only what its networks can change, while the primary (or the nightly primary) keeps everything and a probe slice keeps every execution on its network. For example, the CLPR nightly's `qbftrot` shard runs only the signer-rotation cases (`VR*`): its other bindings are equivalent to ones the nightly primary runs.

The planner decides each case on its own, which could keep an earlier case off a binding where a later case uses the state it leaves (`buildsOn`, [Case fields](../docs/test-catalog/README.md#case-fields)). Once every case is planned, each shard that runs such a later case on a binding also runs, on that binding, each case it builds on that can bind there, whatever left that case out: equivalence, a profile's tag or phase, or `--cases`. `--explain` gives that execution's reason as `<case> builds on it`. A shard runs the later case only on bindings where one of its earlier cases binds, and a case left with no binding is listed as unable to run anywhere, with why. A run with no plan file does the same.

| Shard | Networks | Executions |
|---|---|---|
| `primary`, in every profile | the default presets' (`enabledByDefault`), with the instances they wire | all of them |
| a network shard, one per group at the profile's stage | the group's, and the primary networks the `peers` rule adds beside them | those whose binding includes a network of the group, less those equivalent to one an earlier shard runs |
| `nightly-primary`, instead of `primary` on a profile with `shards.kinds` | one network of each kind (`onePerKind`: the network's type): the default presets' first of each kind, then each group at that stage none of whose kinds it holds (`eth1`); with the default presets it holds every network of, and their curated instances | all of them |
| a network shard of a default preset's network the nightly primary leaves out (`besu2`) | as a network shard, with the presets that name it and their curated instances | those whose binding includes it, less those equivalent to one an earlier shard runs |
| `<group>-probe`, a probe slice | a network shard's, for a network whose catalog entry the change adds or edits (`--base`), that no other shard holds and that isn't at `off` | the cases tagged `probe` among those whose binding includes it; dropped when it would run no suite |
| `<shard>-<id>`, a speed shard | the shard's it was split off | those of its suites, the ones placed in its phases |

| Profile | Shards | Leaves out |
|---|---|---|
| `pr`, `push` | the primary, and a network shard per group at stage `pr` | `class:stress`, `known-issue`, the `opt-in` phase, probes |
| `nightly` | the nightly primary, a network shard per group at stage `nightly` or later that didn't join it, and a network shard per default preset network it leaves out; the speed shards split the `class:stress` and `known-issue` cases off each | the `opt-in` phase, unless `--cases` picks it |
| `manual` | as `pr`, plus a network shard for a network `--bind` names that no shard holds | `class:stress`, `known-issue`, the `opt-in` phase, unless `--cases` picks them |

A case's scheduling-only requirements (`schedule:` beside a `requires`) hold on every profile but `nightly`, which sets `eligible.schedulingRequirements: false` and so also runs the bindings they rule out. They also hold in a local run with no plan file, so it runs what a PR runs on the same networks. `--explain` marks each such execution, and on a profile that applies them, lists the ones they hold back.

A network outside the primary has a stage, `off`, `manual`, `nightly` or `pr`, from its group in `SHARDING`; a network no group lists is at `manual`. A network whose wiring hasn't joined runs is at `off`: only a run that binds it with `--bind` reaches it, and a change to its entry runs no probe slice.

```bash
npm run clpr:plan -- --profile pr --explain                  # what a PR runs: every execution, by test file, and why
npm run clpr:plan -- --profile nightly --out plan.json       # the plan file E2E_PLAN (with E2E_SHARD) points a run at
npm run clpr:plan -- --profile manual --cases 'VR*' --bind source=besu3
npm run clpr:plan -- --profile manual --scenarios clpr-eth   # those presets as the primary shard
npm run clpr:plan -- --profile pr --changed changed.txt      # scoped by a change, one path per line
npm run clpr:plan -- --profile pr --base origin/main         # with the probe slice of each network whose entry differs from origin/main's
```

The output lists each shard's networks, instances, presets and suites, the instances it can't wire, and its executions; then the cases the profile leaves out, and each case it asks for that runs nowhere, with the reason. It also counts the executions in test files not bound to the catalog yet: those files bind their tests themselves when they run, so for them the plan shows what the catalog allows, not what the file does. `--summary <file>` writes the same as markdown, which the plan job puts in its job summary, and `--check warn` makes a plan-time check gap a warning instead of exit 1.

**A probe slice** is what a pull request or a push runs on a network whose entry in `networks.ts` its change adds or edits, whatever the network's stage but `off`: the cases tagged `probe`, cheap representatives worth running on every network, on the bindings that include it, in its group's network shard (with the same peers), as a shard of its own, `<group>-probe`. `--base <ref>` names the commit the change is against, and the planner compares its `networks.ts` with this one. The plan names, for each network the change adds or edits, the shard that runs it, or why none does: a shard holds it already, it is at `off`, no instance includes it, no probe case binds on it, or its probe cases are in test files not bound to the catalog yet, which a network shard doesn't run. A base whose `networks.ts` can't be read plans without probe slices, with a warning.

**A speed shard** is a set of stage-6 phases split off a shard onto a job of its own, so the shard's job ends sooner: `speed` in the `SHARDING` entry names its id and phases. Every shard but a probe slice is split, on every profile, so the nightly gives each part scheduled runs for its baselines. The part split off, `<shard>-<id>`, has the shard's networks, instances, presets and setup, the suites placed in its phases, and the executions of their files. The rest keeps the shard's id and everything else. A speed shard that would take none of what is left of a shard, or all of it, isn't split off. Each part's plan entry names the shard it came from (`speedOf`), and the shard's result is all of theirs. CLPR splits its `stress` phase, the `class:stress` and `known-issue` cases, as `primary-stress`. Only the nightly plans its cases, so only the nightly splits it off. To split another phase off, add a speed shard: its own setup gives it its own keys, so it shares no state with the rest, but it costs a job of setup.

**A shard's suites** are what stage 6 runs in it. A bound test file runs where the shard holds one of its cases, and gates when one of those executions does (a compatible binding of a case that isn't pinned or tagged `known-issue`). Every other suite, an unbound file or a vitest config like `unit`, runs through the shard's presets and gates as its preset does. The primary carries the run's presets, the nightly primary those it holds every network of, and a network shard those that name one of its networks and that no primary runs; a network shard of a group carries none, so it runs only bound files. A network shard's peers come from the primary's networks on every profile, so `eth1` joins no network shard.

**A plan file drives setup.** With `E2E_PLAN` naming a plan file, and `E2E_SHARD` one of its shards when it has several, the subcommands the stages call answer from that shard: `networks`, `wiring`, `scenario-ids` (its presets), `suites`, `record-provisioned` and `print-plan`. `--networks` refuses to run beside it, and so does a `--scenarios` other than the shard's presets.

### The plan-time check

Every capability value a plan's shards provide, that a case the plan asks for depends on, needs a planned execution in some shard that exercises it. A shard provides each node value of its networks, the edge values of each of its connections in both directions (the prover and verifier, and `rotation:followed` where it holds), and each instance's topology and harness values. `clpr:plan -- --profile <id>` exits 1 when a value has none, and `catalog:check` runs the check on every profile's plan. A plan that `--cases` or `--bind` narrows isn't checked.

**With a nightly primary,** the check also fails on each execution of the pull request's primary that no shard of the plan runs, nor one equivalent to it (equal signatures), so the nightly never runs less than a pull request does.

The check also fails a plan in which a shard runs a case on a binding without any of the cases it builds on (`buildsOn`), narrowed or not: the planner adds them, so this finding is the planner's defect.

**When it fails,** the finding names the value, the shards it is in and the cases that depend on it. A value goes unexercised when no case can bind where it is: a network leaves undeclared an axis a case requires (a probe, which `pr` doesn't run), no handle implementation fits the network, or the wiring can't wire the pair. `--explain` lists those cases under "can't run anywhere", with the reason. Fix the cause: taking the network out of its group only takes the value out of the plans.

## Changing what runs when

What a trigger runs comes from four places, which the planner combines: the default presets make the primary shard, each network's stage adds shards, the profile says which cases are eligible, and the impact rules say whether a change can affect the run.

**The plan job.** The e2e workflow plans every run in a `plan` job, before any cluster starts (`.github/scripts/plan-e2e.sh`). It picks the profile from the dispatch's `profile` input (default `manual`), uploads the plan, writes it to the job summary, and outputs its shards. A plan-time check gap is a warning there: `catalog:check` is the gate.

**One job per shard.** Each shard runs as a job of its own, `e2e (<shard>)`, in parallel, each with its own cluster, and its setup and tests take that shard of the plan (`E2E_PLAN`, `E2E_SHARD`). Each job's report has a Plan section. The `e2e` job then makes the run's one result: every shard gates, and it is the check to require.

The workflow runs on `workflow_dispatch` only. A dispatch plans the `manual` profile, or the one its `profile` input names, e.g. `gh workflow run e2e-report-clpr.yml --ref <branch> -f profile=nightly`, and is not scoped by a change.

A dispatch's `test_suites` names the presets the primary shard runs.

**Product scoping.** Given a change's paths (`--changed`), a run whose product no changed path affects plans no shard; its `e2e` result reads "no executions planned".

### Steps

| To change | Edit | Takes effect on |
|---|---|---|
| What runs on the primary networks | the default presets (`enabledByDefault` in `presets.ts`): [Adding a preset](../docs/scenario-catalog/README.md#adding-a-preset) | every profile |
| Where a network outside the primary runs | its group's `stage` in `SHARDING` (`profiles.ts`): `off`, `manual`, then `nightly`, then `pr` | the profiles whose shards reach that stage |
| Whether a network on the nightly joins the nightly primary or gets a shard of its own | its kind (`kindOf` in `profiles.ts`): the first network of a kind the nightly primary lacks joins it; a network of a kind it holds, or a default preset's network it leaves out, gets a network shard of its own | `nightly` |
| Which cases a trigger leaves out | the profile's `eligible` in `profiles.ts` | that profile |
| Which phases run in a job of their own | `speed` in the `SHARDING` entry (`profiles.ts`) | every profile |
| Whether a change to this harness's paths runs | a rule in `impact/clpr-e2e.ts` | plans with `--changed` |
| What a sibling's change adds to its baseline | a rule in `impact/<repo>.ts`, registered in `IMPACT_MAPS` (`impact.ts`) | plans with `--repo <repo>` |

**Impact rules.**
- Each path takes the first rule whose globs match it. `**` crosses directories, `*` and `{a,b}` don't, and a wildcard matches a leading dot.
- A rule names the products a matching path can affect, or none for a path no run reads. A path no rule matches affects every product the map lists.
- The cost of a mistake is lopsided. A path wrongly scoped to no product skips the run that would catch its regression; a path wrongly left to the product costs a cluster.
- This repo's rules all have scope `none`: its changes scope products and add no focus.

**A sibling's rules** (`impact/<repo>.ts`). A sibling's change plans each product its map lists, whatever paths it changed, and each path adds focus by its rule's `scope`:
- `specific`: the values it `affects` (`prover:qbft`; `*` matches within a value). A value no shard of the plan provides adds the network shard of each network at stage `pr` that provides it. Below `pr`, one probe slice exercises it: the slice of the first network in catalog order that provides it, and the plan's focus line names the others. A network at `off` adds nothing.
- `shared`, or a path no rule matches (`unmapped`): every `pr`-stage network shard, and the probe slice of each network below `pr`.
- `none`: nothing.
A repo with no map maps every path to `unmapped`, and so does a change whose paths the run couldn't get. A focused value no shard provides is listed as `no e2e path exercises <value>`, with why, and written to the plan file's `unsatisfiable`. The `cross-repo` profile (`--profile cross-repo --repo <repo>`) is a sibling PR's plan: `pr`'s baseline plus the focus. `--focus <values>` adds values by hand, on any repo's plan:

```bash
printf 'src/ClprService.sol\n' > changed.txt
npm run clpr:plan -- --profile cross-repo --repo smart-contracts --changed changed.txt   # focus shared (from src/ClprService.sol): adds qbftrot-probe, eth-probe
npm run clpr:plan -- --profile pr --focus prover:ethereum                             # focus prover:ethereum (from --focus): adds eth-probe
```

### Check it

```bash
printf 'clpr/test/helpers/connection-lifecycle.ts\n' > changed.txt
npm run clpr:plan -- --profile pr --changed changed.txt      # pr (clpr): 1 shard · …
npx vitest run -c shared/vitest.config.ts shared/scripts/catalog/impact-scope.spec.ts
```

The last command is the guard, which `npm run test:unit` also runs. It fails when a rule scopes to no product a file a run reaches, and prints the chain of files that reaches it. It starts from every file whose rule gives it the product, leaving out the specs, `shared/test/` and the plan-time tooling under `shared/scripts/catalog/`. It follows TypeScript imports, and the repo paths that shell and YAML files under `clpr/` name.

### Common mistakes

- **Scoping a file that a shared script runs.** The guard doesn't follow the paths that scripts under `shared/` name. For example, `shared/scripts/lib/stage-tasks.sh` runs `clpr/scripts/deploy/deploy-core.ts`. Read the shared scripts that name a file before you scope it to no product.
- **A rule after a broader one.** The first match wins. `docs/test-catalog/clpr/**` comes before `**/*.md`; otherwise CLPR's case specs, which its bound test files read, would count as prose.
- **Expecting a dispatch to be scoped.** Only a plan given `--changed` has a change to scope by.

## Checks and the gap report

`npm run catalog:check` checks the catalog and the tests against each other, with no cluster. The Catalog Check workflow runs it on every PR that touches the catalog (presets and topologies included), the test catalog, a test, a product's `scenarios.ts`, CLPR's wiring (`clpr/lib/wiring/`) or the catalog code. It annotates each finding, and puts the findings, [the plan diff](#the-plan-diff) and the gap report in the job summary. Errors fail the check; warnings don't.

| Check | Level | When | Fix |
|---|---|---|---|
| Suites | error | `shared/lib/scenarios/suite-catalog.spec.ts` fails: a test file isn't mapped, placed or run by a default preset | [A new test file](../docs/test-catalog/README.md#4b-a-new-test-file) |
| Schema | error | A `yaml case` block doesn't parse, or spells a capability the registry doesn't have | [Case fields](../docs/test-catalog/README.md#case-fields), [Adding a capability value](#adding-a-capability-value) |
| Vocabulary | error | A provisional value is past its `expires` | Provide it, move the date, or remove it |
| Orphans | warning | No network, scenario, `IMPLEMENTATIONS` entry or case refers to a registered value | Use it, or remove it |
| IDs | error | An ID is used twice in a product; a `coveredBy` or `followUp` names no case | [ID rules](../docs/test-catalog/README.md#id-rules) |
| Route inheritance | error | A `class:reject-sync` case inherits route legs from its file's defaults | `routes: []`, or legs of its own |
| Requires override | warning | A case's own `requires` leaves out a value of its file's `defaults.requires` | Repeat each default the case still needs ([Add the catalog entry](../docs/test-catalog/README.md#3-add-the-catalog-entry)) |
| Sensitivity | error | `varies` leaves out a default slot, or `varyAt` is set, with no `varyReason` | Give the reason, or widen `varies` |
| Builds on | error | A `buildsOn` names a case that isn't in the same area, comes after the case, has other roles, or isn't implemented while the case is | Name the earlier case the test actually runs first ([Case fields](../docs/test-catalog/README.md#case-fields)) |
| Engine boundary | error | A file under `shared/lib/catalog/` reaches `clpr/`, through any chain of imports | Hand the engine the product's data from `shared/scripts/catalog/input.ts` instead |
| Spec → code | error | No listed test carries an `implemented` case's ID (a skipped or `todo` test isn't listed), and no `coveredBy` explains why | Start the test's title `<ID> — `, or correct the lifecycle |
| Code → spec | error | An e2e test title carries no ID, or a title carries an ID the catalog doesn't have | [ID rules](../docs/test-catalog/README.md#id-rules) |
| Bindings | error | A bound test file (one that imports `bindCases` from `shared/lib/catalog/runtime.ts`) registers a test with `it` or `test` rather than `b.case` | [Write the test](../docs/test-catalog/README.md#4a-a-case-in-an-existing-file) |
| Facets | error | A bound file reaches a handle's facet other than through `b.facet`, names a `b.facet`'s role or interface other than as a string literal, or calls `b.facet(role, "<interface>")` in a case that doesn't require `interface:<interface>` on that role | Require the interface on the role, or reach the facet through `b.facet` ([Write the test](../docs/test-catalog/README.md#4a-a-case-in-an-existing-file)) |
| Collect | error | vitest can't collect a test file or unit spec under `E2E_PLAN=enumerate`: a `b.case` names an ID its area doesn't have, registers a case before a case it builds on, or the file fails to load | The error and its line are in the finding |
| Plan | error | A profile's plan has a capability value in its shards that a case it asks for depends on, and no planned execution exercises it; or a shard runs a case without the cases it builds on | [The plan-time check](#the-plan-time-check) |
| Plan diff | warning | With `--base`, the base can't be checked out, or a profile can't be planned there. The diff itself never fails the check. | [The plan diff](#the-plan-diff) |

The two code checks read every title from `vitest list --json` under `E2E_PLAN=enumerate`: each test file under `clpr/vitest.config.ts`, each unit spec under the config of the `unit` suite that runs it. Under the enumeration a bound file registers each case it binds once, on a placeholder binding, and nothing runs, so no environment is needed. A title carries IDs when one of its parts, past the binding label, starts with them. vitest doesn't list a skipped test or a `todo`, so a `describe` gated on an opt-in or on the environment (a sibling checkout, a provisioned pair) has to open under the enumeration, with `enumerating()` (`shared/lib/catalog/plan.ts`), or its cases count as untested.

### The plan diff

`npm run catalog:check -- --base <ref>` also compares the plan under each profile with the plan the base commit makes, and the Catalog Check workflow passes the pull request's base. So a pull request shows what it changes in every later run before it merges:

- **A row per changed plan,** with the profiles whose changes agree together: its shards (a cluster each, per run), its executions (`+` added, `−` removed) and its cases that can't run anywhere, before → after. Below each row, the detail: each shard added, removed or changed, with its networks, instances, suites and executions, and each case that newly can't run, with why, or runs now. The plans that don't change are listed by name.
- **The networks the change adds or edits,** and what a pull request runs on each: its [probe slice](#run-profiles-and-the-plan), or why it has none.

The base is planned by its own planner (`clpr/scripts/plan.ts --profile <id> --out <file>`, with `--repo clpr` for `cross-repo`, which plans the `pr` baseline the head plans), in a temporary git worktree with this checkout's `node_modules`, so a change to the planner shows as well as a change to the catalog. The worktree is removed afterwards. In CI each changed plan is also a notice annotation. The diff informs and never fails the check: a base it can't check out or plan is a warning, and the diff then counts that plan from nothing.

```bash
npm run catalog:check -- --base origin/main    # this branch's plans against main's, as its PR's check shows them
```

The base must be a commit this checkout has: fetch it first.

### The gap report

`npm run catalog:report` prints what no scheduled run exercises, as markdown. Scheduled means in the default presets (`enabledByDefault`), which the report calls scenarios. The report is computed from the catalog alone:

- **A case executes** in a preset when a test that carries its ID is in a file the preset's suites run, once per binding of its roles on the networks of the preset's scenario instances that a handle implementation reaches ([Handle implementations](#handle-implementations)). A binding found in several of the preset's instances counts once, and so do equivalent bindings: bindings whose signatures are equal (their values on the slots the case is sensitive to, and the topology) exercise the same code, and the first found executes. On besu1↔besu2, whose networks agree on every default-sensitive slot, that is `source=besu1 destination=besu2`.
- **A preset provides** what its scenario instances do (`catalog/topologies.ts`, without the pairs the wiring can't wire): each network's facts, the instance's connections, their topology and its dedicated channels (`channel:<name>`, one per curated connection), and the harness values its shape allows (`HARNESS_RULES` in `shared/lib/catalog/instances.ts`: `relay-outage` with any connection).
- **An execution exercises** the prover and verifier of each route leg it traverses, the topology of each instance it binds in, the values of the slots it is sensitive to, and the values that meet its requirements: its roles', its legs' and its own.

It lists:

- **Capability values that some case depends on and no scheduled execution exercises,** with what provides each and why not: nothing declares it, no scenario connects or includes what does, only opt-in scenarios provide it, or no scheduled case exercises it. The values no case depends on follow, with orphans marked.
- **Cases that no scheduled run executes,** with the first reason that applies: an open blocker, a missing capability, deferred, not implemented, no test, no scenario runs it, no handle implementation fits a network it binds to, no binding where it runs, or only opt-in scenarios run it.
- **Each network's undeclared axes,** and provisional values nothing provides yet.

Nothing it prints is committed.
