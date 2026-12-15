# Test catalog

The test catalog has one entry per test case. The entry says what the test proves, where it can run, and its status. The test code stays in `clpr/test/`. An entry and its test are tied together by the ID at the start of the test's title: `SR1 — ClprChannelNotFound: unknown channel`.

An entry can exist before its test, so a case can be specified, reviewed and tracked before anyone writes its test. This file is the part contributors need.

- [Layout](#layout)
- [Areas](#areas)
- [Reading an area spec file](#reading-an-area-spec-file)
- [Adding a test case](#adding-a-test-case)
- [Test IDs, statuses and blockers](#test-ids-statuses-and-blockers)

## Layout

```text
docs/test-catalog/
  README.md                   this file
  _template.md                the blank area spec file
  clpr/<folder>/<area>.md     one area spec file per CLPR test file
```

- **Every `.md` file under `clpr/` is an area spec file, and nothing else is.** This README and `_template.md` contain `yaml case` blocks only as examples.
- **One area spec file per test file**, at the path [Areas](#areas) gives.
- **An area whose cases are spread over several test files still gets one spec file.**
- **A test file has one stage-6 placement** (phase, track and sender in `SUITE_PLACEMENT`). Cases that need a different one, such as cases that stop a relay, go in a separate test file with its own spec file.
- **A case belongs to its test by ID, not by file.** Moving a case to another test file changes neither its ID nor its entry.

## Areas

Test files are relative to the repo root, spec files to `docs/test-catalog/`.

| Area | Test file(s) | Spec file | ID prefixes |
|---|---|---|---|
| CLPR ping-pong round trips | `clpr/test/transport/pingpong.test.ts` | `clpr/transport/pingpong.md` | `PP` |
| CLPR connection lifecycle | `clpr/test/transport/lifecycle.test.ts` | `clpr/transport/lifecycle.md` | `LC` |
| CLPR parallel connections | `clpr/test/transport/parallel.test.ts` | `clpr/transport/parallel.md` | `PC` |
| CLPR endpoint manifest | `clpr/test/transport/endpoint-manifest.test.ts`, `clpr/test/transport/endpoint-manifest-quiet.test.ts` (EM4) | `clpr/transport/endpoint-manifest.md` | `EM` |
| CLPR channel close | `clpr/test/transport/channel-close.test.ts` | `clpr/transport/channel-close.md` | `CC` |
| CLPR read APIs | `clpr/test/transport/read-apis.test.ts` | `clpr/transport/read-apis.md` | `RA` |
| CLPR Ethereum sync-committee proofs: committee rotation, multi-period catch-up, partial participation | `clpr/test/verifier/eth-sync-committee.test.ts` | `clpr/verifier/eth-sync-committee.md` | `SC` |
| CLPR one-way messaging | `clpr/test/apps/one-way-messaging.test.ts` | `clpr/apps/one-way-messaging.md` | `OW`. The receiver's forged-call guard is `FC5`, in the failure cases. |
| CLPR application use cases | `clpr/test/apps/<name>.test.ts`, one per spec file | `clpr/apps/oracle-relay.md`, `token-bridges.md`, `nft-bridge.md`, `cross-chain-governance.md` | `OR`, `TB`, `NB`, `GV`, one per spec file in that order |
| CLPR failure replies | `clpr/test/failure/failure-cases.test.ts` | `clpr/failure/failure-cases.md` | `FC` |
| CLPR service reverts | `clpr/test/failure/service-reverts.test.ts` | `clpr/failure/service-reverts.md` | `SR` |
| CLPR connector economics: charging, slashing, authorization, stake, pending withdrawals and the economic configuration | `clpr/test/failure/connector-economics.test.ts` | `clpr/failure/connector-economics.md` | `CE` |
| CLPR failure paths on Hiero: CLPR transactions Hiero rejects, and its failure replies to a Besu sender | `clpr/test/failure/hiero-failure-paths.test.ts` | `clpr/failure/hiero-failure-paths.md` | `HP` |
| CLPR adversarial bundles | `clpr/test/adversarial/bundle-adversarial.test.ts` | `clpr/adversarial/bundle-adversarial.md` | `AD` |
| CLPR relay outage | `clpr/test/adversarial/relay-outage.test.ts` | `clpr/adversarial/relay-outage.md` | `QR` |
| CLPR bundle-prefix backlog | `clpr/test/adversarial/bundle-prefix-backlog.test.ts` | `clpr/adversarial/bundle-prefix-backlog.md` | `BP` |
| CLPR stress | `clpr/test/load/stress.test.ts` | `clpr/load/stress.md` | `ST` |
| CLPR QBFT signer rotation: the destination's trust anchor following the source's validator set | `clpr/test/verifier/signer-rotation.test.ts` | `clpr/verifier/signer-rotation.md` | `VR` |
| CLPR QBFT contract mode: a validator contract's writes that header mode can't make, and the bundles that prove them | `clpr/test/verifier/qbft-contract-mode.test.ts` | `clpr/verifier/qbft-contract-mode.md` | `QC` |

CLPR numbers each area in one series, negative cases included, so its prefixes have no `N` form: `LC2` is the send on a closed connection, `AD1`–`AD5` are all rejections.

The PR that writes an area's first entry fills in a cell that reads *not assigned yet*. For a prefix, pick one that no other area uses. For a spec file, pick the folder in the layout that fits.

## Reading an area spec file

An area spec file has frontmatter, three prose sections, and one entry per case. [`_template.md`](_template.md) is the blank file.

- **Frontmatter:**
  - `area` is the area ID. It is short (`clpr/pingpong`, `clpr/service-reverts`) and unique.
  - `owner` is the team that reviews the file.
  - `defaults` holds the fields most of the file's cases share (`roles`, `routes`, `requires`, …). Every case inherits them. A case that sets a field replaces that field's default.
- **Description:** what the area covers, and what it leaves to other suites, with links to the upstream suites that own those mechanics.
- **Design:** how the cases are exercised: the role pattern they share, how they isolate themselves, what a pass proves, and how results are verified.
- **Cases:** one section per case. Each section has a `### <ID> — <title>` heading and one `yaml case` block, then three short paragraphs:
  - **Asserts** names the observable outcomes, and the wrong outcome the test races against.
  - **Rationale** says why the case exists.
  - **Worked example** walks through one concrete run.
- **A spec comes before its test, so it names only the system's observable interface.** The paragraphs, and the file's Description and Design, name contract entrypoints, events and errors, response codes, protocol messages, record fields and config properties. They don't name the harness's helpers or files, the tests, the product's internal classes, or this repo's issues and PRs, and they say nothing about the case's state ("skipped", "not yet", "a draft implements it"). Everything that changes with the case's state goes in the `yaml case` block: `status` (lifecycle, gaps, blockers, pins), `requires`, `refs` and `coveredBy`. A status change then edits only the block.

`npm run test:unit` parses every `yaml case` block. A misspelled field or capability, a route, `distinct` group or `varies` slot naming a role the case doesn't have, or a block whose `id` differs from its heading fails it, naming the file, line and case. `npm run catalog:check` checks across cases and against the tests: duplicate IDs, references to cases that don't exist, a synchronous rejection that inherits legs, a narrowed `varies` without a reason, a `requires` that drops a file default, a `buildsOn` that doesn't name an earlier case of the area with the same roles, and test titles against entries. [Checks and the gap report](../../catalog/README.md#checks-and-the-gap-report) lists every check.

### Case fields

| Field | Meaning | Set it |
|---|---|---|
| `id` | The case's ID ([ID rules](#id-rules)) | Always |
| `title` | The test title after `<ID> — `. It may use `{role}` placeholders, which a binding fills in: `"{source} -> {destination}: …"` | Always |
| `roles` | Named slots that a network fills (`source`, `destination`), each with the capabilities it `requires` | When the file's defaults don't fit |
| `routes` | Directed legs between roles: `{ name, from, to }`, and optionally the edge values the leg's edge must provide, in `requires`: `{ name: out, from: source, to: destination, requires: [rotation:followed] }`. A leg binds only over an edge that provides each of them. A case covers a connection's prover and verifier only through its legs. | `routes: []` when the case never leaves the source chain but the defaults declare legs; a leg's `requires` when the case means something only over some edges |
| `distinct` | Groups of roles that must bind to different networks: `[[source, destination]]` | When two roles can't share a network |
| `requires` | Capabilities the whole scenario must provide: `harness:relay-outage`, and `env:local` when the case's assertions hold only on chains this run alone has used. A network value here must hold on the networks the case binds: `env:local` on every one of them, and any other on at least one. An edge value goes on a route leg instead. A case that sets its own `requires` replaces the file's, so it repeats each default it still needs; `npm run catalog:check` warns when one is left out | When the case needs one |
| `schedule` | Beside a `requires` (the case's, or a role's): a capability held only for scheduling, never because the case's code needs it, such as a pin to `clpr-service:native/hcn` that keeps a PR plan short. It resolves as `requires` does on `pr`, `push` and `manual` plans and in a local run with no plan file; the nightly lifts it and runs the bindings it rules out. A case's real needs stay in `requires` | When a requirement exists only to keep PR plans short |
| `varies`, `varyReason` | The slots (`<role>.<axis>` or `<leg>.<axis>`) whose values change the code path. Leaving `varies` out means every slot counts. A narrower list needs a reason, because narrowing trades coverage for cost. | When you know the behavior doesn't depend on some network property |
| `varyAt` | Compares a hierarchical value at a shallower depth: `{ vm: 1 }` treats every `evm/*` value as one | Rarely, with a `varyReason` |
| `tags` | One `class:` (`happy`, `failure-ack`, `replay`, `burst`, `race`, `reject-sync`, `fault` for a case that injects a relay outage or a refusing contract, `stress` for a sustained load or throughput run, `conformance` for a check against a source of truth rather than a flow: a codec check, drift guard, wiring check or harness self-test). Add `probe` for a cheap representative worth running on every network (a pull request that adds or edits a network's catalog entry runs the cases tagged with it there: its probe slice), `slow` where true, `known-issue` for a case that fails while a known product defect stands and passes once it is fixed (only the nightly runs it, non-gating, and a dispatch whose `--cases` picks it), and `usecase:<doc id>` if the case covers a documented use case. | Always, for the `class:` |
| `status` | `lifecycle`, plus whatever is missing or blocked ([Statuses](#statuses)) | Always, for `lifecycle` |
| `priority` | `P1`, `P2` or `P3` | When known |
| `star` | A highlight (⭐) for a case its tracking issue singles out | When the issue stars it |
| `refs` | Issues, external matrix IDs and design-doc IDs the case traces: `"#<issue>"`, `"#<matrix issue>:<id>"`, `"<design doc>:<id>"` | When it traces any |
| `coveredBy` | Another case whose execution covers this one: `{ case, kind: full \| partial, note }` | When this case has no test of its own |
| `buildsOn` | Earlier cases of the same area, with the same roles, whose state this case uses: `[CC1, CC2]`. On each binding the case runs on, every plan also runs each of them that binds there, whatever would have left it out (equivalence, a profile's exclusions, `--cases`), and the case runs only where one of them does. Its test comes after theirs in the file. vitest's `-t` doesn't follow it | When the case can't set up that state itself, as when an earlier case closes a channel for good ([4a](#4a-a-case-in-an-existing-file)) |

Capability values (`role:clpr/endpoint`, `clpr-service:solidity`, `topology:direct/two-relays`, …) are registered in `catalog/capabilities.ts` ([the catalog README](../../catalog/README.md#capabilities) explains them). `npm run test:unit` rejects a value that isn't registered, so copy one from the registry instead of inventing a new spelling. To add one, follow [Adding a capability value](../../catalog/README.md#adding-a-capability-value).

## Adding a test case

Test files register their cases through bindings:

- **A bound file** registers its cases through `bindCases`, and each case runs on every binding of its roles that the plan holds. Its tests name roles, never networks. Every CLPR test file is bound.
- **In CI, stage 6 runs suites concurrently** in phases and tracks (`SUITE_PLACEMENT`, `TEST_PHASES` in `clpr/scenarios.ts`).

Every test has two parts: a **catalog entry**, which says what the test proves, and the **test code**, which proves it. They're tied together by the ID at the start of the test's title.

### Before you start: a new case, or the same case somewhere else?

A new case is a new *behavior* with its own assertions.

If your test does what an existing case does, only in the other direction or on another network, it is **the same case**. Reuse that case's ID in your test's title. For example, a ping-pong round trip in both directions is `PP1`. Don't mint a new ID for a direction or a network: in the catalog, those are bindings of one case.

### 1. Find the area

[Areas](#areas) gives each behavior's test file, spec file and ID prefixes.

- **If the spec file doesn't exist yet,** copy [`_template.md`](_template.md) to its path. Fill in the frontmatter, Description and Design.
- **If nothing fits,** you're adding a new test **file**, which needs step 4b and a new row in [Areas](#areas).

### 2. Pick an ID

- **Take the area's prefix and the next unused number in that series.** CLPR numbers negative cases in the same series: `SR16`, `LC3`.
- **If the area has no prefix yet,** pick one that no other area uses, and record it in [Areas](#areas) in the same PR.
- **Check that the ID is free:**

  ```bash
  grep -rnw "SR16" docs/test-catalog/clpr clpr/test
  ```

  This should print nothing.
- **Never renumber existing IDs.** Issues, reports and filters refer to IDs by name.
- **An ID from an external matrix goes in `refs`, not in the title.**

### 3. Add the catalog entry

In the area's spec file, add a section with a heading, a `yaml case` block, and three short paragraphs. The file's `defaults` supply the roles and routes, so a typical entry is short. This is the entry for a synchronous rejection in the service-reverts spec (`SR1`, in `clpr/test/failure/service-reverts.test.ts`), whose file defaults set `routes: []`:

````markdown
### SR1 — ClprChannelNotFound: unknown channel

```yaml case
id: SR1
title: "ClprChannelNotFound: unknown channel"
varies: [source.vm]
varyReason: "Decided by the source's ClprService before anything crosses the channel; the destination only names the channel"
tags: [class:reject-sync]
status: { lifecycle: implemented }
```

**Asserts.** `sendMessage` on a channel ID the service never registered reverts with `ClprChannelNotFound`.

**Rationale.** A send must name a channel the service knows; otherwise there is no peer, no throttles and no queue to put it in.

**Worked example.** On the source, a static call of `sendMessage(randomId, connectorId, target, 0x01)` reverts `ClprChannelNotFound`.
````

- **A new case with no test yet** is `lifecycle: proposed`, or `ready` once it's runnable.
- **A case whose assertions hold only on chains this run alone has used** requires `env:local`: a fresh state (a channel nothing has closed, an empty queue), or exact totals on shared contracts (a pending count that grows by exactly the burst). Exact deltas on contracts the case deploys for itself don't need it. A `requires` on the case replaces the file's default, so if the file's defaults hold `env:local`, repeat it there.
- **A case that means something only over some edges** requires the edge value on the leg it checks, not on a role: whether a destination's trust anchor follows a source's signing set depends on the pair, so the rotation cases require `rotation:followed` on the leg into the destination whose anchor they check.
- **The other fields:** [Case fields](#case-fields) says what each one is for and when to set it. [Test IDs, statuses and blockers](#test-ids-statuses-and-blockers) covers gaps, pins and blockers.

### 4. Write the test

#### 4a. A case in an existing file

**In a bound file** (it calls `bindCases`). The example is `clpr/test/failure/service-reverts.test.ts`:

```ts
bindCases("clpr/service-reverts", (b) => {
  let h: { source: ClprEndpoint; destination: ClprEndpoint };
  beforeAll(async () => {
    h = await loadRoleHandles(b);
    evm = b.facet<ClprEvmFacet>("source", "evm");
    // …
  }, SETUP_TIMEOUT_MS);

  b.case("SR1", async () => {
    await expectRevert(send(randomId(), "0x01"), "ClprChannelNotFound");
  });
});
```

- **Register the case with `b.case("<ID>", fn, timeout)`** inside the file's `bindCases` body, never with `it`. `catalog:check` fails a bound file that registers a test any other way.
  - The runtime titles the test `<ID> — <the catalog's title>`, with each `{role}` filled in with the bound network.
  - It registers the test only on the bindings the plan holds for the case: one `describe` per binding, labelled `[<area>] {role=network …}`.
  - An ID the area doesn't have fails at collection.
  - One test for several cases is `b.case("<ID>+<ID>", …)`. It registers where the plan holds all of them.
- **Roles, not networks.** `loadRoleHandles(b)`, in `beforeAll`, gives one handle per role (`h.source`, `h.destination`), built for the network the binding assigns to it.
  - Call the handle's operations.
  - When the case needs one that the handle doesn't have, add it to the handle (`clpr/test/helpers/role-handles.ts`), where it maps onto each kind of network.
- **Facets on a non-EVM role.** A role's facets are the interfaces its network exposes. A network without an EVM has no `evm` facet, so a case that needs a ClprService read, as RA1 and EM1 do, requires `interface:evm` on the role and never binds there.
- **Facets.** A check about one interface itself, such as a bundle submitted to an EVM `ClprService`, reaches it through `b.facet("<role>", "evm")`, and the case then requires `interface:evm` on that role. `catalog:check` fails three things:
  - a facet reached as a property (`h.source.evm`) or by destructuring;
  - a role or interface that isn't a string literal;
  - a `b.facet` in a case that doesn't require the interface.
- **Isolation per binding.**
  - `await b.recipient("<ID>", "<role>")` is a fresh identity on the role's network, unique to the case and the binding, and the same on every run.
- **Fresh-chain checks.** `b.provides("env:local")` says whether every network the binding uses is one this run created. Exact global totals hold only there:
  - gate a check against a global baseline on `b.provides("env:local")`, or give its cases `env:local`.
- **A case pinned to a known product bug** needs only `status.pin` in its entry: the runtime registers it as `it.fails`. Put the `// PINNED:` comment above its `b.case`.

**Every file:**

- **Concurrency rule:** a case may rely on state that earlier files *in its own track* left behind, because the files in a track run in order. It must never rely on anything another track in the same phase does. If it needs to, the file's placement has to change, and that's a reviewed change to `SUITE_PLACEMENT` with a `reason`.
- **State an earlier case of the file leaves:** a plan decides each case on its own, so it can run a later case on a binding where the earlier one doesn't run. Where it's cheap, the later case sets up what it uses when the earlier case hasn't, e.g. completes the connector unless `hasConnector` already reports it. Where it can't (the earlier case closes a channel for good, or the later case exists to re-read what the earlier one did), declare the earlier case in the later one's `buildsOn` ([Case fields](#case-fields)), and have the later case fail at once when the state isn't there, instead of passing on nothing.
- **Gated files:** if a file that isn't bound has its `describe` gated (`describe.runIf(…)` or `describe.skipIf(…)`), put the case inside the gate, so it skips with the rest of the file when its scenario isn't provisioned. A bound file has no gate: its cases bind only where the environment provides what they require. The exception is an opt-in switch that keeps a run from doing something risky unless asked, such as stopping a relay: wrap the `bindCases` call in `describe.skipIf(!ENABLED && !enumerating())`, never a gate inside its body. `enumerating()` (`#shared/catalog/runtime.js`) holds under `E2E_PLAN=enumerate`, so `catalog:check` still lists the cases. A unit spec gated on the environment, such as a sibling checkout, opens its gate the same way.
- **Gas headroom:** an EVM write that sends a CLPR message can run out of gas at the bare estimate when a relay bundle lands first. Where the file already sends such writes through `sendWithGasHeadroom` (`shared/lib/gas-headroom.ts`) or a wrapper of it, do the same.
- **A case pinned to a known product bug** has a `// PINNED:` comment that names the defect, and its entry gets `status.pin` ([Statuses](#statuses)). In a file that isn't bound, write it as `it.fails`; a bound file registers it that way itself.

#### 4b. A new test file

A new file needs everything in 4a, bound with `bindCases` from the start, plus this wiring:

1. **Map it to exactly one suite ID** in `SUITE_FILES` (`clpr/scenarios.ts`).
2. **Declare its placement** in `SUITE_PLACEMENT`: a phase from `TEST_PHASES`, optionally a shared `track`, and a `sender` (`"own"` by default, `"deployer"` for owner-gated calls, `"none"` if it sends no EVM transaction). Give a `reason` for a named track or the deployer.
3. **Add the suite ID to a preset** (`suites` in `catalog/presets.ts`).
4. **Check:** `npx vitest run -c shared/vitest.config.ts shared/lib/scenarios/suite-catalog.spec.ts` names anything missing. `node_modules/.bin/tsx clpr/scripts/plan.ts schedule <file>` shows the phase and track the file got.

### 5. Run it locally

Stand up an environment that includes the networks your test needs, or reuse a live one. `*:setup` and `*:test` default to `E2E_TEST_POOL_SIZE=4`, so stage 6 runs concurrently, as in CI:

```bash
npm run clpr:setup           # default CLPR set (besu1, besu2, hiero1)
# cheapest live loop (Besu only):
npm run clpr:setup -- --scenarios clpr-dual-evm-two-relays --no-run-tests
```

Then run only your case. Vitest needs the keys and sibling dirs that `set-env-vars.sh` exports:

```bash
bash -c 'source shared/scripts/helpers/set-env-vars.sh clpr \
  && npx vitest run -c clpr/vitest.config.ts \
       clpr/test/transport/pingpong.test.ts -t " PP4 — "'
```

- **A bound file runs on what setup provisioned.** Every setup run that runs any of stages 1–5 records the scenario instances it wires for the selected presets in the state store, and the runtime binds the file's cases to them, so the same command runs on any environment that provides the case's roles.
  - With no state store, the file fails at collection, naming the setup command.
  - On an environment set up before setup recorded this, it fails naming the command that records it: `node_modules/.bin/tsx clpr/scripts/plan.ts record-provisioned --state-file clpr/runtime/generated.json --scenarios <ids>`.
  - With nothing to run there, it reports one skipped test that says why. On CI it fails instead.
  - `E2E_PLAN=<plan file>` runs a plan's executions instead, and `E2E_SHARD` picks the plan's shard.
- **The leading space and the ` — ` in the `-t` pattern** keep `SR1` from also matching `SR11`.
- **A `-t` that matches nothing reports every case skipped and exits 0.** Read the `Test Files` line, not just the exit code. `npx vitest list` (same environment) prints the names.
- **To run one file the way stage 6 does** (no `-t`): `npm run clpr:test -- --track-file <file>`.
- **If you touched a shared helper, run the whole suite as well:** `npm run clpr:test`.

### 6. Check it and open the PR

- **Run `npm run build` (typecheck), `npm run test:unit` and `npm run catalog:check`.**
  - `test:unit` parses your catalog entry.
  - `catalog:check` runs `suite-catalog.spec.ts`, then checks the catalog across cases and against the test titles. It reads every file's titles with `vitest list` under `E2E_PLAN=enumerate`, which registers each case a bound file binds once and runs nothing.
  - It fails when an implemented case has no listed test carrying its ID (a skipped test isn't listed), and when a title carries an ID the catalog doesn't have.
  - The PR runs it too, and shows its findings in the Catalog Check job.
- **Find your case in the gap report.** `npm run catalog:report` lists every case that no scheduled run executes, with the reason. A case meant to run in the default scenarios must not be in it.
- **Put the catalog entry and the test in the same PR.** In the PR description, say which networks you ran it on.

### Common mistakes (test cases)

- **Minting a new ID for the other direction or another network.** It's the same case.
- **A synchronous rejection without `routes: []`** in a file whose defaults declare route legs. The case then claims proof-path coverage it doesn't provide. `catalog:check` rejects it.
- **Narrowing `varies` without a `varyReason`.** `catalog:check` rejects it.
- **A `requires` on the case that drops a file default,** such as `env:local`. The case's list replaces the file's, so the case no longer requires it. `catalog:check` warns.
- **Exact totals on shared contracts without `env:local`.** On a network other people use, someone else's traffic moves them.
- **Renumbering existing IDs.**
- **Asserting absolute balances** on shared, long-lived contracts. Always assert deltas against a baseline.
- **Relying on another track's state,** or leaving shared state changed for the next suite in your track.
- **A raw deployer `Wallet`** instead of the track's signer. It nonce-clashes in concurrent CI.
- **A Hiero-only case without a Hiero requirement on its role.** It runs on every endpoint.
- **A title that doesn't match the shape exactly** (`SR16: …`, `(SR16) …`).
- **An `it` in a bound file.** Its tests register through `b.case`, so the plan decides where they run. `catalog:check` fails it.
- **Reaching a facet directly** (`h.source.evm`), or **`b.facet(role, "evm")` in a case that doesn't require `interface:evm` on that role.** `catalog:check` fails both.
- **An exact-totals check on a binding that isn't `env:local`.** Other traffic on that network breaks it. Gate it on `b.provides("env:local")`.
- **Implementation or state in a spec's prose** (a harness helper, a test file's path, an internal class name, "skipped today", "a draft implements it"). Name only the observable interface, and put state in the `yaml case` block.
- **A new file without a `SUITE_FILES` entry, a placement, or a default preset.** `suite-catalog.spec.ts` fails, naming it.

## Test IDs, statuses and blockers

For test authors and triage: the rules every ID follows, and how to record a case's status, gaps, pins and blockers as data in its entry. The notation tracking issues use (✅, ⚠️, ▶️, …) maps onto these fields one for one.

### ID rules

1. **An ID is unique.**
2. **IDs are never renumbered.** A case that goes is deleted: its entry, and its ID in every test title.
3. **External matrix IDs are references, not IDs.** They go in `refs`, and the case gets a native ID in its area's sequence.
4. **When a design doc and the code disagree on an ID, the code wins,** because its titles are what reports have been showing. The design's ID goes in `refs`.
5. **Direction and network are never part of an ID.** A round trip in both directions is `PP1`. When tests that differed only in network or direction become one case, it binds each of those networks and directions, and the old IDs go.
6. **Titles start `<ID> — `:** the ID, a space, an em dash, a space. When one execution discharges several cases, join their IDs with `+`: `<ID>+<ID> — …`. Every title must match `^([A-Z][A-Za-z0-9-]*)(\+[A-Z][A-Za-z0-9-]*)* — `.
7. **Prefixes are conventions** ([Areas](#areas)), and an `N` in the prefix marks a negative case. Uniqueness is the only hard rule.

### Statuses

`status.lifecycle` is one of:

- `proposed`: specified, but it can't be written yet;
- `ready`: it can be written now;
- `implemented`: a test carries its ID.

Record anything else about the case's status as follows:

| The case is… | In issues | Write |
|---|---|---|
| Implemented, with assertions that match its title | ✅ | `lifecycle: implemented` |
| Implemented, but weaker than its title | ⚠️ | `lifecycle: implemented`, plus `gaps: [{ summary, followUp }]`. `followUp` names the case that closes the gap, if one exists. |
| Runnable, not written yet | ▶️ | `lifecycle: ready` |
| Waiting for a capability that no network or scenario provides | 🟡, or 🔴 on a capability blocker | `lifecycle: ready`, and the capability in `requires` (on a role or the case). The case is blocked exactly while nothing provides it, so nobody has to re-tag it when that changes. |
| Waiting for a decision | 🔴 on a decision blocker | `lifecycle: proposed`, `blockedBy: [<blocker>]` |
| Covered upstream: only the integration consequence is tested here | ↺ | `upstream: { coveredBy: "<upstream suite>", scope: "<what this case still checks>" }` |
| Consciously not now | ⚪ | `deferred: "<reason>"` |
| Pinned to a known product bug, so expected to fail until the bug is fixed | `it.fails` | `pin: { issue: "<issue URL>" }`, and `it.fails` in a test that isn't bound (a bound file registers it that way itself) |
| Implemented, but its test runs only when switched on or when the environment has something (a `skipIf` / `runIf` gate) | — | `lifecycle: implemented`, plus a `gaps` entry that names the gate and its reason. The gate also opens under `enumerating()`, or `catalog:check` lists no test for the case. A missing capability also goes in `requires`. |
| Written, but its test can't run (`it.skip`) | — | Not `implemented`: vitest doesn't list a skipped test, so `catalog:check` fails the case. Delete the body and record the case as `ready`, or `proposed` with `deferred`, with a `gaps` entry that says why. |
| Replaced by another case | — | Delete its entry, and its ID from every test title. |
| Highlighted, prioritized | ⭐, P1 | `star: true`, `priority: P1`. These are top-level fields, not part of `status`. |
| The same behavior as another case, on other networks or in the other direction | — | Delete it, and let the other case bind those networks: widen its roles, and list in its `varies` any axis that isn't sensitive by default but tells the bindings apart (such as each leg's `proof`) |
| Proven by another case's execution | — | `coveredBy: [{ case: <ID>, kind: partial, note: "…" }]`, or an `<ID>+<ID> — …` title once the test asserts both |

### Blockers

Record a blocker by what the case waits for:

| The case waits for… | Kind | Record it as |
|---|---|---|
| A capability that no network or scenario provides yet: a harness feature, a config setting | Capability blocker | The capability, in `requires`: `requires: [harness:relay-outage]`. Nothing else: the case is blocked exactly while nothing provides it. |
| A decision that a person has to make | Decision blocker | `status.blockedBy: [<blocker ID>]` |
| More networks of a kind than the catalog has | Not a blocker | `distinct` over the roles that need different networks |
| A scheduled run that includes it | Not a blocker | Nothing: it is a gap in the schedule, not in the case, and `npm run catalog:report` lists it |

Blocker IDs have the form `B-<NAME>`.

### Steps

1. **Find the entry:** `grep -rn "^### QR3 " docs/test-catalog/clpr`.
2. **Set `status.lifecycle`.**
3. **Record what is missing** with the [Statuses](#statuses) and [Blockers](#blockers) tables.
4. **To drop a case,** delete its section, and take its ID out of every test title.
5. **To pin a case,** give its test a `// PINNED:` comment that names the defect, and set `status.pin` to the issue that tracks the defect. In a file that isn't bound, also write its test as `it.fails`. If there is no issue, file one first: the issue is how anyone learns the pin can be lifted.
6. **To lift a pin** once its bug is fixed (the `it.fails` test then fails, because the case now passes): remove `status.pin`, and in a file that isn't bound turn the test back into `it`, in the PR that picks up the fix.

### Example

Two real cases with gaps:

````markdown
### LC2 — send on a closed connection reverts (ClprInvalidChannelStatus)

```yaml case
id: LC2
title: "send on a closed connection reverts (ClprInvalidChannelStatus)"
status:
  lifecycle: implemented
  gaps:
    - { summary: "the revert's name isn't checked: any rejection of the send passes" }
```

### QR3 — the queue limit at its boundary

```yaml case
id: QR3
title: "enforces the configured queue quota at the exact boundary"
tags: [class:fault]
status:
  lifecycle: ready
  gaps:
    - { summary: "no test is registered for it: …" }
```
````

A pin looks like this. The case asserts what the spec requires, and a relay defect stops the ledger from getting there (an illustration: no test carries `CC4`):

```ts
// PINNED: once Besu reads CLOSED, the relay stops syncing the channel, so Hiero never sees
// Besu's final status and stays DRAINED.
it.fails(
  "CC4 — Hiero follows Besu to CLOSED, and both ledgers are drained",
```

Its entry sets `status: { lifecycle: implemented, pin: { issue: "<issue URL>" } }`, the issue for that relay defect.

### Check it

```bash
npm run catalog:check                            # one entry per ID, every coveredBy and followUp resolves, every test ID names a case
npm run catalog:report                           # each case no scheduled run executes, with why: a blocker, a missing capability, …
grep -rn -A1 "it\.fails(" clpr/test               # the pins in files that aren't bound; each needs status.pin
```

### Common mistakes (IDs and statuses)

- **`lifecycle: implemented` on a test that asserts less than its title,** without `gaps`.
- **An `it.fails` without `status.pin`, or a pin without an issue.**
- **`blockedBy` for a missing capability.** Write the `requires`; `blockedBy` is only for decisions.
- **Recording "needs more networks" or "not scheduled" as a blocker.** They follow from `distinct` and from the schedule.
- **A network or direction in an ID, or an external matrix ID in a title.**
- **Renumbering IDs to close the gaps in a series.**
