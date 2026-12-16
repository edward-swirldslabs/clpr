# Module Structure

Thirteen Gradle subprojects. Ten implement the relay (each network has a module of its own); three are
test-only (`test-harness`, `integration-tests`, `e2e-tests`).
Every implementation module ships one Java module (JPMS) named `org.hiero.clpr.relay.<suffix>`.

The Gradle build root is `core/endpoint/`. The runtime and test modules live there. The ledger modules live
with their ledger and are included by path in `settings.gradle.kts`: `clpr-relay-evm-common` in
`ledgers/evm/endpoint/`, `clpr-relay-qbft` in `ledgers/besu/endpoint/`, `clpr-relay-ethereum` in
`ledgers/ethereum/endpoint/` and `clpr-relay-hiero` in `ledgers/hiero/endpoint/`. The three test-only modules live in
`test/e2e/endpoint/`.

- **`clpr-relay-proto`** (`proto`) — `.proto` files + PBJ-generated types for the gRPC sync
  protocol and on-chain state shapes. Hand-editing generated PBJ output is forbidden.
- **`clpr-relay-core`** (`core`) — Pure interfaces and value types: `ClprChannelOps`, `ChannelLookup`,
  `InboundBundleQueue`, `ContractStateReader`, `BundleConstructor`, `BundleRequestConstructor`,
  `BundlePayloadCodec`, `BundleTrimmer`, `PeerEndpointCache`, `CommitmentLevel`, `ParsedBundle`,
  `BundleWithConstructionMetadata`, `RelayProtocol`. No I/O.
- **`clpr-relay-evm-common`** (`evm.common`) — Code shared by every EVM-compatible network.
  `AccountTransactionSubmitter` and `ContractStateReader` against EVM JSON-RPC. ABI codec (`AbiCodec`),
  ECDSA signer (`EthSigner`), EIP-1559 gas pricing. Threading and queueing model: see `conventions.md`.
- **`clpr-relay-qbft`** (`qbft`) — Besu QBFT: bundle constructors, config providers and `QbftProofCodec`,
  plus the `QbftLedgerConfigurationPayload` proto.
- **`clpr-relay-ethereum`** (`ethereum`) — Ethereum proof-of-stake: bundle constructor, codecs, beacon client,
  SSZ, plus the Ethereum payload proto.
- **`clpr-relay-hiero`** (`hiero`) — Hiero, inbound only: `HieroProofCodec` and its envelope. No bundle
  construction.
- **`clpr-relay-grpc-server`** (`grpc.server`) — Helidon PBJ gRPC server (`ClprGrpcServer`,
  `ClprSyncService`, per-stream `ClprSyncSession` built by `ClprSyncHandler`, `ClprInfoService` +
  `GetLedgerConfigurationHandler`, `ThrottleEnforcer`). There is no payload-level endpoint signature;
  bundle integrity comes from the verified state proofs.
- **`clpr-relay-grpc-client`** (`grpc.client`) — Outbound peer client (`ClprEndpointClient`).
  Wraps the gRPC stub used by `clpr-relay-sync`.
- **`clpr-relay-sync`** (`sync`) — Per-channel sync loops (`ChannelSyncTask`), peer
  selection (`PeerSelector` + `PeerStats`). Depends on `core` and `grpc-client`; no JSON-RPC or
  gRPC wire format knowledge.
- **`clpr-relay-app`** (`app`) — Entry point (`ClprRelayMain`), YAML config loader
  (`RelayConfig`), composition root (`RelayInstance.build`), Prometheus metrics. No DI framework.
- **`clpr-relay-integration-tests`** (test only) — Testcontainers end-to-end suite against
  Anvil + Besu. Not a runtime dependency.

**Dependency direction:** `app → {sync → grpc-client, grpc-server, qbft, ethereum, hiero} → core → proto`;
`qbft` and `ethereum` also depend on `evm-common`. A network module compiles the `.proto` files of its own
payloads from its ledger's `bundle/proof/<scheme>/` folder. `clpr-relay-proto` compiles the messages shared by
all networks from `core/schema/`, plus the EVM bundle content format from `ledgers/evm/bundle/data/` (core code
uses `ClprBundleContent`). The EVM-only `BlockHeader` and `StorageProofEntry` stay in `clpr-relay-evm-common`.
`sync` depends on `grpc-client`; `grpc-client` and `grpc-server` do not depend on each other;
composition happens in `RelayInstance.java`.

## Layout per module

```
clpr-relay-<suffix>/
├── build.gradle.kts                 # plugin: org.hiero.gradle.module.{library,application}
└── src/
    ├── main/
    │   ├── java/
    │   │   ├── module-info.java     # JPMS module descriptor (requires/exports/uses/provides)
    │   │   └── org/hiero/clpr/relay/<suffix>/...
    │   └── resources/               # e.g. relay-config-example.yaml in app, .proto files in proto
    └── test/
        ├── java/
        │   ├── module-info.java     # test module-info (additional opens/requires for Mockito etc.)
        │   └── org/hiero/clpr/relay/<suffix>/...
        └── resources/
```

## `hiero-dependency-versions/`

Single-purpose subproject pinning versions for the whole repo. Not a Java module. Touch only this
file to bump a transitive dependency.

## `settings.gradle.kts` — JPMS patches

Patches JPMS metadata onto non-modular transitive jars. Any jar on a `module-info`-driven
classpath that ships without `module-info` needs an explicit `module(...)` entry here — don't edit
individual subproject build files for transitives.

## `deploy/endpoint/charts/`

Single Helm chart, in the repository's `deploy/endpoint/` with the `Dockerfile`, `docker-entrypoint.sh` and the
`dev/` environments. Templates: `deployment.yaml`, `service-grpc.yaml` (gRPC port 9545),
`service-metrics.yaml` (metrics port 9547), `configmap.yaml`, gated
`servicemonitor.yaml` + `podlogs.yaml`. `Chart.yaml`'s `appVersion` tracks `core/endpoint/version.txt`.

## `docs/`

- `docs/README.md` — Always-load index.
- `docs/architecture.md` — Module layout, abstractions, threading model.
- `docs/evm-integration.md` — ABI, gas, signing, dedup, contract state reads.
- `docs/sync-protocol.md` — Peer sync, gRPC server/client, proof flow, peer selection.
- `docs/configuration.md` — YAML schema, system properties, running, integration tests.
- `docs/development/` — Conventions, build commands and this module map.
- `docs/design-records/` — The original design documents, dated by file name. They record the design as
  first written; the docs above describe the current code.

## CI workflows

The workflows live in the repository root's `.github/workflows/`:

- `endpoint-200-flow-pr-checks.yaml` — `./gradlew build`, then the integration suite. PR + push to `main`
  and `release/*`, only when files under `core/` or `ledgers/` change.
- `pr-formatting.yaml` — PR title conventional-commit check, shared by the whole repository.

**Naming standards:** file `ddd-xxxx-<name>.yaml`; `name:` field `ddd: [XXXX] <Name>`. Prefix
categories: 000 user-centric, 100 operational, 200 PR/CITR, 300 main-branch, 700 AI, 800
reusable, 900 cron. Codes: `user`/`flow`/`call`/`cron`/`disp` (file) and `[USER]`/`[FLOW]`/
`[CALL]`/`[CRON]`/`[DISP]` (name).
