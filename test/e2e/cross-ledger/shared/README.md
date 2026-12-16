# shared/

Everything the harness shares across its layers — no duplication. Imported from `clpr/`
via the `#shared/*` subpath (see the root `package.json` `imports`).

```text
lib/                 shared TypeScript
  scenarios/         schema (types.ts), network catalog (networks.ts, re-exporting
                     catalog/networks.ts), resolve/plan helpers over the presets
                     and their scenario instances, planner (the CLI the shell
                     queries)
  catalog/           code that reads the catalog (facts.ts: a network's facts, and
                     how a capability requirement resolves against them; parse.ts:
                     the yaml case blocks; edges.ts: an edge's prover and verifier;
                     match.ts: a case's bindings on a scenario; instances.ts: what a
                     scenario instance provides; titles.ts: the IDs in test titles;
                     check.ts, report.ts: catalog:check's rules and the gap report).
                     It never imports clpr/: boundary.spec.ts enforces it
  state.ts           the generated runtime state store (replaces the .env bus)
  paths.ts           PROJECT_DIR / ENV_FILE / STATE_FILE / yahcli / sibling paths
  chains.ts          provider/signer resolution by network id
  codecs/, abis.ts, evm-signer.ts, clpr-ids.ts, yahcli.ts, …
charts/{besu,eth}    Helm charts for the chain networks
fixtures/            Solo props, wraps, TSS genesis, yahcli config, generated Besu genesis
scripts/
  helpers/           helpers.sh, set-env-vars.sh, ensure-prerequisites.sh, timeouts.sh
  networks/          stage 1 — setup-networks.sh + create-network-*-single-node.sh
                      primitives (besu/eth/hiero) + generate-besu-genesis.ts
  build/             the builds stage 1 (or CI's background task) runs ahead of stages 2-3,
                      outside any stage: build-clpr-relay-image.sh (build+load the relay
                      image), build-clpr-contracts.sh (smart-contracts/ + CLPR fixtures),
                      and prepare-contracts.sh (the forge builds concurrently, for CI)
  components/        stage 2 — relays-utils.lib.sh (helm-INSTALL each relay release: its
                      static shape — image, replicas, local networks, signing
                      secret — with NO clprServices; sourced). Relay signing keys
                      are provisioned into the generated store here.
  connections/       stage 5 — wire-relays.lib.sh: overlay ONLY the ClprService(s)
                      each ALREADY-INSTALLED relay serves (serviceAddress +
                      predefinedChannels, + discoverChannels where used) via
                      helm upgrade --reuse-values + rollout. Never installs a relay.
  teardown/          teardown.sh — full environment teardown (shared kind cluster)
  setup-scenarios.sh full pipeline orchestrator (stages 1-6, per-product entry point)
  utils/             run-stage-task.sh (the stage-task wrapper) and a runner smoke
  diagnostics/       save-logs.sh — pull cluster/relay logs (diagnostics helper)
  catalog/           catalog.ts — catalog:check and catalog:report; input.ts reads the
                      product's scenarios and suite files for the catalog engine
runtime/             gitignored cross-product runtime artifacts (e.g. yahcli keys)
e2e-refs.json        single source of truth for external sibling-repo refs (local + CI);
                     branch/tag = track tip, 40-hex SHA = pin. Override locally
                     via gitignored e2e-refs.local.json (see .example).
```

Static config lives in the user's read-only `.env`; generated values live in the
per-product `runtime/generated.json` store — never in `.env`.
