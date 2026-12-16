# Contributing

## Local setup

From a clone of this repository:

```bash
cd test/e2e/cross-ledger
npm run install:safe
```

Use `npm run install:safe`, not `npm install` — plain `npm install`/`npm ci` is
blocked (see the `install` script in [`package.json`](package.json)) so
dependency installs stay reproducible (`npm ci` under the hood).

Node 24 and JDK 25 are required — see [`.nvmrc`](.nvmrc) / [`.tool-versions`](.tool-versions)
for a version manager to pick up automatically, and the [README's Prerequisites](README.md#prerequisites)
for the rest of the toolchain (Docker, kind, kubectl, helm, Foundry).

## Which guide do I need?

| I want to… | Guide | Status |
|---|---|---|
| Add a test case | [docs/test-catalog/README.md: Adding a test case](docs/test-catalog/README.md#adding-a-test-case) | Written |
| Give a test an ID, or record its status, a pin or a blocker | [docs/test-catalog/README.md: Test IDs, statuses and blockers](docs/test-catalog/README.md#test-ids-statuses-and-blockers) | Written |
| Add a network (the onboarding checklist) | [docs/scenario-catalog/README.md: Adding a network](docs/scenario-catalog/README.md#adding-a-network) | Written |
| Add a preset (a named run: networks, suites) | [docs/scenario-catalog/README.md: Adding a preset](docs/scenario-catalog/README.md#adding-a-preset) | Written |
| Add a capability value | [catalog/README.md: Adding a capability value](catalog/README.md#adding-a-capability-value) | Written |
| Change what runs when (presets, network stages, profiles, product scoping) | [catalog/README.md: Changing what runs when](catalog/README.md#changing-what-runs-when) | Written |
| Add an impact rule (a sibling path → capability) | `catalog/README.md` | Not written yet |

The PR that writes a guide, or changes the procedure one describes, updates its row here.

## Running tests without a cluster

Most of this repo's own logic — ref resolution, the scenario planner,
the protobuf codecs — is covered by tests that need
no kind cluster, no sibling checkouts, and no cloud credentials:

```bash
npm run test:unit      # vitest specs — pure-logic TS (codecs, signers, scenario registry)
npm run test:scripts   # bash suites — e2e-refs resolution, besu-image-prep, ensure-prerequisites, wraps-staging, teardown, parallel-runner, test-tracks, test-results, stage-window, parse-steps, bg-task, plan-caches, plan-e2e, aggregate-shards, run-setup, queue-contract-builds, prune-forge-artifacts, stage-tasks, wire-relays, env-scope
npm run build          # tsc --noEmit — typecheck only, no cluster needed either
npm run catalog:check  # the test catalog against itself and the test titles (catalog/README.md#checks-and-the-gap-report)
                       # -- --base origin/main adds the plan diff (catalog/README.md#the-plan-diff)
```

Run these before opening a PR that touches `shared/`, `clpr/`
or `.github/scripts/`. `.github/workflows/e2e-script-tests.yml` (repo root) runs the first three, plus a
`bash -n` check of every tracked `*.sh`, on every PR into `main` that isn't docs-only.
`.github/workflows/e2e-catalog-check.yml` (repo root) runs `catalog:check` on every PR into `main` that
touches the catalog, the test catalog or a test.

## Running the full e2e suite

That does need a cluster (kind + Docker). See the [README's Quickstart](README.md#quickstart)
and the CLPR walkthrough ([`clpr/README.md`](clpr/README.md)) for how to run it locally.

## Branches

`main` is where PRs land.
