# CLPR EVM Relay — Design Specification

> **⚠️ Superseded (2026-07-07):** The per-payload **endpoint signature** described in this document —
> the `endpoint_signature` field on `ClprSyncPayload`, the `EndpointSigner` / `EndpointSignatureVerifier`
> classes, and the per-endpoint `ecdsa_signing_key` — was **removed**, both from the on-chain contract/state
> and from the relay code. Sections below that describe endpoint signing (notably §4.3) are retained as a
> historical record of the original design and no longer reflect the implementation.

A standalone Java 25 application that acts as a CLPR endpoint for any EVM-compatible blockchain. It
communicates with peer endpoints (Hiero nodes, other EVM relays) via gRPC, reads on-chain CLPR Service
contract state via standard JSON-RPC, and submits `submitBundle()` transactions to the EVM chain's
mempool.

For the authoritative CLPR protocol design, see
[clpr-spec](https://github.com/LFDT-CLPR/clpr-spec).

---

## 1. Architecture Overview

### 1.1 Integration Model

The relay is a standalone process — not embedded in any EVM client. It connects to any EVM node
(Geth, Besu, Reth, Nethermind, etc.) via standard JSON-RPC and Beacon API. This decouples the CLPR
endpoint from the specific EVM client implementation.

A single relay process manages multiple connections, each with its own commitment level (`FINALIZED`,
`SAFE`, `LATEST`). This enables different applications to choose their own finality/latency trade-off
through different connections to the same peer ledger.

Endpoint registration and bond management are operator-driven. The operator registers the endpoint
on-chain separately (via CLI tooling or direct contract calls). The relay assumes it is already
registered and focuses on the sync loop.

```
                        ┌──────────────────────────────────────────────┐
                        │               CLPR EVM Relay                 │
                        │                                              │
Peer Endpoints          │  ┌───────────┐       ┌──────────────────┐   │
(Hiero nodes,    <----->│  │ gRPC      │       │ Sync             │   │
 other EVM relays)      │  │ Server +  │<----->│ Orchestrator     │   │
                        │  │ Client    │       │ (per-connection) │   │
                        │  └─────┬─────┘       └──────┬───────────┘   │
                        │        │                    │               │
                        │        │  reads latest      │ reads latest  │
                        │        │  cached proof      │ cached proof  │
                        │        │          ┌─────────┘               │
                        │        │          v                         │
                        │  ┌─────┴──────────────────────────────────┐ │
                        │  │         Proof Engine                    │ │
                        │  │                                         │ │
                        │  │  ┌──────────────┐  ┌────────────────┐  │ │
                        │  │  │ Proof        │  │ Proof          │  │ │
                        │  │  │ Constructor  │  │ Verifier       │  │ │
                        │  │  │ (stubbed)    │  │ (stubbed)      │  │ │
                        │  │  └──────┬───────┘  └────────────────┘  │ │
                        │  │         │ rebuilds on state change      │ │
                        │  └─────────┼──────────────────────────────┘ │
                        │            v                                │
                        │  ┌──────────────────────────────────────┐   │
                        │  │            EVM Module                 │   │
                        │  │                                       │   │
                        │  │  ┌──────────────┐  ┌──────────────┐  │   │
                        │  │  │ Contract     │  │ Tx Submitter │  │   │
                        │  │  │ State Reader │  │ (nonce, gas, │  │   │
                        │  │  │ (JSON-RPC)   │  │ EIP-1559)    │  │   │
                        │  │  └──────────────┘  └──────────────┘  │   │
                        │  └──────────────┬───────────────────────┘   │
                        └─────────────────┼───────────────────────────┘
                                          │
                        ┌─────────────────v───────────────────────────┐
                        │  Any EVM Node (Geth, Besu, Reth, etc.)      │
                        │  - JSON-RPC (eth_getProof, eth_call, ...)   │
                        │  - Beacon API (light client updates)        │
                        └─────────────────────────────────────────────┘
```

**Data flow:**

- **State Reader** monitors the EVM chain for state changes (new blocks, queue updates)
- **Proof Constructor** subscribes to state changes and rebuilds/caches proofs per connection.
  The latest proof is always ready for the next sync.
- **Sync Orchestrator** and **gRPC Server** read the latest cached proof when initiating or
  responding to a sync — they never trigger proof construction directly.
- **Proof Verifier** is called by the sync/gRPC path when a peer's inbound proof arrives.
- **Tx Submitter** is called after successful proof verification to call `submitBundle()`.

### 1.2 Tech Stack

- **Java 25** with virtual threads for concurrency
- **Gradle** multi-module build with `org.hiero.gradle.build` convention plugins
- **PBJ** (`com.hedera.pbj:pbj-compiler:0.14.5`) for protobuf code generation — wire-compatible
  with the Hiero consensus node
- **Helidon 4.x** for gRPC server (`pbj-grpc-helidon`) and client (`helidon-webclient-grpc`)
- **Hiero infrastructure modules** from Maven:
  - `swirlds-config-api` / `swirlds-config-impl` for configuration
  - `swirlds-logging` for structured logging
  - `swirlds-metrics-api` / `swirlds-metrics-impl` for Prometheus metrics
- **PBJ Runtime** (`com.hedera.pbj:pbj-runtime`) for serialization

### 1.3 Module Structure

```
clpr-relay/
  clpr-relay-proto/       # Proto files + PBJ-generated types
  clpr-relay-core/        # Relay-specific interfaces using PBJ types
  clpr-relay-grpc/        # Helidon gRPC server + client
  clpr-relay-evm/         # JSON-RPC client, contract reader, tx submitter
  clpr-relay-sync/        # Sync orchestrator, peer selector, scheduling
  clpr-relay-app/         # Entry point, config, DI wiring, lifecycle
```

**Dependency flow:**

```
clpr-relay-app
  ├── clpr-relay-sync
  │     ├── clpr-relay-core
  │     └── clpr-relay-grpc
  ├── clpr-relay-evm
  │     └── clpr-relay-core
  └── clpr-relay-grpc
        └── clpr-relay-core

clpr-relay-core
  └── clpr-relay-proto
```

All modules depend on `clpr-relay-proto` (transitively through `core`).

**Besu fork reuse:** `clpr-relay-core`, `clpr-relay-grpc`, and `clpr-relay-sync` can be pulled in
as library dependencies. The Besu fork provides its own `evm` module implementations backed by
internal Besu APIs instead of JSON-RPC.

---

## 2. Proto Module

`clpr-relay-proto` contains the protobuf definitions copied from the Hiero consensus node and produces
PBJ-generated Java types. These types serve as the domain model throughout the relay — no separate
domain layer.

### 2.1 Proto Files

The relevant proto files from the Hiero consensus node are copied into this module:

**Wire protocol (gRPC service and sync payloads):**
- `clpr_endpoint_service.proto` — `ClprEndpointService` gRPC definition (`sync`,
`discoverEndpoints`)
- `clpr_sync_payload.proto` — `ClprSyncPayload` (connection_id, proof_bytes,
endpoint_signature)

**State model (represents on-chain CLPR Service contract state, read via JSON-RPC):**
- `clpr_connection.proto` — `ClprConnection`, `ClprConnectionStatus`
- `clpr_message.proto` — `ClprMessage`, `ClprMessageReply`, `ClprControlMessage`,
`ClprMessagePayload`, `ClprMessageValue`
- `clpr_connector.proto` — `ClprConnector`
- `clpr_ledger_configuration.proto` — `ClprLedgerConfiguration`, `ClprThrottles`, `ClprEndpoint`

**Note on state storage:** The relay is stateless. All CLPR protocol state lives on-chain in the
CLPR Service contract — the relay reads it via JSON-RPC (`eth_call`, `eth_getStorageAt`). The
PBJ-generated types are used to deserialize ABI-encoded data returned from the contract.

At runtime, the relay holds in-memory caches (contract state, pre-built proofs, peer endpoints,
nonce counter). All of this is recoverable on restart by re-reading on-chain state and
re-discovering peers from seed endpoints. No database or disk persistence is required beyond the
configuration file.

**Startup recovery — no event scanning required.** The relay does not need to process blockchain
history or scan event logs. Since it is configured with specific connection IDs, it reads current
contract state directly:

|                             Data needed                             |                     Method                     |                    Cost                     |
|---------------------------------------------------------------------|------------------------------------------------|---------------------------------------------|
| Connection state (status, queue metadata, peer config)              | `eth_call` / `eth_getStorageAt` on known slots | 1 call per connection                       |
| Pending outbound messages (`ackedMessageId+1` to `nextMessageId-1`) | Direct storage reads from queue mapping        | Bounded by `maxQueueDepth` (typically 1000) |
| Ledger configuration                                                | `eth_call` to `getLedgerConfiguration()`       | 1 call                                      |
| Signing account nonce                                               | `eth_getTransactionCount(address)`             | 1 call                                      |
| Peer endpoints                                                      | Gossip from seed endpoints (off-chain)         | N/A                                         |

A relay serving 5 connections with full queues needs approximately 5,000 RPC calls at startup.
With batched JSON-RPC requests, this completes in seconds regardless of how busy the underlying
chain is or how much unrelated blockchain history exists.

### 2.2 PBJ Generation

PBJ generates clean Java records from the proto definitions. These are used directly as model
objects throughout the relay. Key generated types:

- `ClprSyncPayload` — the gRPC request/response for sync
- `ClprConnection` — full connection state including queue metadata
- `ClprMessagePayload` — a single message (data, response, or control)
- `ClprMessageValue` — stored message with running hash
- `ClprQueueMetadata` — queue positions and running hashes
- `ClprLedgerConfiguration` — chain config with throttles and seed endpoints
- `ClprEndpoint` — endpoint identity (service endpoint, signing key, account)

### 2.3 Migration Path

The proto files are copied for now (approach A). When the Hiero consensus node project publishes a shared
proto artifact, this module is replaced by a Maven dependency on that artifact.

---

## 3. Core Module

`clpr-relay-core` defines the relay-specific interfaces and the small number of types that don't
belong in the wire protocol. All interfaces use PBJ-generated types from `clpr-relay-proto`.

### 3.1 Interfaces

```java
/**
 * Constructs and caches proof_bytes from local chain state. Rebuilds
 * proofs reactively when the ContractStateReader detects state changes
 * (new messages in queue, config updates). The gRPC server and sync
 * orchestrator read the latest cached proof — they never trigger
 * construction directly.
 *
 * Stubbed initially — real implementation involves Merkle-Patricia trie
 * proofs and beacon chain attestations.
 */
public interface ProofConstructor {
    /** Get the latest cached bundle proof for a connection. */
    @NonNull Optional<Bytes> getLatestBundleProof(@NonNull final Bytes connectionId);

    /** Get the latest cached metadata proof for a connection. */
    @NonNull Optional<Bytes> getLatestMetadataProof(@NonNull final Bytes connectionId);

    /** Called by the state change listener to trigger proof rebuild. */
    void onStateChanged(@NonNull final Bytes connectionId, @NonNull final ClprConnection connectionState,
            @NonNull final List<ClprMessageValue> pendingMessages);
}

/**
 * Pre-validates a peer's proof locally before paying gas to submit.
 * Equivalent to calling the verifier contract via eth_call.
 * Stubbed initially.
 */
public interface ProofParser {
    @NonNull ParsedBundle verifyBundle(@NonNull final Bytes connectionId, @NonNull final Bytes proofBytes);

    @NonNull ParsedMetadata verifyMetadata(@NonNull final Bytes connectionId, @NonNull final Bytes proofBytes);
}

/**
 * Reads CLPR Service contract state from the local chain.
 * The CommitmentLevel parameter determines which block tag is used for
 * the underlying JSON-RPC calls (finalized, safe, or latest), ensuring
 * that each connection reads state at its configured finality level.
 */
public interface ContractStateReader {
    @NonNull ClprConnection readConnectionState(
            @NonNull final Bytes connectionId,
            @NonNull final CommitmentLevel commitmentLevel);

    @NonNull List<ClprMessageValue> readQueuedMessages(
            @NonNull final Bytes connectionId,
            final long fromId, final long toId,
            @NonNull final CommitmentLevel commitmentLevel);

    @NonNull ClprLedgerConfiguration readLedgerConfiguration(
            @NonNull final CommitmentLevel commitmentLevel);
}

/**
 * Submits signed transactions to the local chain.
 */
public interface TransactionSubmitter {
    @NonNull SubmissionResult submitBundle(
            @NonNull final Bytes connectionId,
            @NonNull final Bytes proofBytes,
            @NonNull final Bytes remoteEndpointSignature);
}
```

### 3.2 Relay-Specific Types

```java
/** Commitment level for reading chain state. Determines finality guarantees. */
public enum CommitmentLevel { FINALIZED, SAFE, LATEST }

/** Result of pre-validating a peer's bundle proof. */
public record ParsedBundle(
        @NonNull ClprQueueMetadata metadata,
        @NonNull List<ClprMessagePayload> messages) {}

/** Result of pre-validating a peer's metadata proof. */
public record ParsedMetadata(@NonNull ClprQueueMetadata metadata) {}

/** Outcome of a submitBundle transaction submission. */
public record SubmissionResult(
        @NonNull Bytes txHash,
        @NonNull SubmissionStatus status) {}

public enum SubmissionStatus { SUBMITTED, ALREADY_PROCESSED, REVERTED, FAILED }
```

---

## 4. gRPC Module

`clpr-relay-grpc` implements the CLPR endpoint gRPC protocol using Helidon and PBJ-generated
service stubs.

### 4.1 Server

Hosts the `ClprEndpointService` gRPC service:

```protobuf
service ClprEndpointService {
  rpc sync(ClprSyncPayload) returns (ClprSyncPayload);
  rpc discoverEndpoints(ClprDiscoverEndpointsRequest)
      returns (ClprDiscoverEndpointsResponse);
}
```

**`sync` RPC (inbound flow):**

1. Receive peer's `ClprSyncPayload` (connection_id, proof_bytes, endpoint_signature)
2. Pre-validate the peer's proof via `ProofParser.verifyBundle()`
3. If valid, submit directly via `TransactionSubmitter.submitBundle()` (the inbound path
   bypasses the sync orchestrator's scheduling — the orchestrator manages outbound timing only)
4. Construct our own `ClprSyncPayload` as the response:
   - Read the latest cached proof from `ProofConstructor` (pre-built on state change)
   - Sign with this endpoint's ECDSA secp256k1 key
5. Return our payload to the peer

**`discoverEndpoints` RPC:**

Returns this endpoint's known peers for the requested connection, backed by the peer endpoint
cache maintained by the sync module.

**Server configuration:**

- Configurable bind port (default: 9545)
- TLS optional, configurable (endpoint's RSA certificate for transport when enabled)
- Max inbound message size derived from `maxSyncBytes` in ledger configuration
- Helidon virtual thread executor

### 4.2 Client

`ClprEndpointClient` initiates outbound syncs and endpoint discovery:

```java
public class ClprEndpointClient {
    /** Initiate a sync with a peer endpoint. */
    ClprSyncPayload sync(ClprEndpoint peer, ClprSyncPayload outboundPayload);

    /** Discover endpoints from a peer. */
    ClprDiscoverEndpointsResponse discoverEndpoints(
        ClprEndpoint peer, ClprDiscoverEndpointsRequest request);
}
```

- Uses Helidon's `helidon-webclient-grpc` for outbound connections
- TLS client support when enabled
- Configurable timeout (default: 30 seconds)

### 4.3 Endpoint Signing

> **Superseded (2026-07-07):** endpoint signing was removed (see the banner at the top of this
> document). The paragraph below describes the original design only.

Every outbound `ClprSyncPayload` includes an `endpoint_signature` — ECDSA secp256k1 over
`keccak256(connection_id || proof_bytes)`. The signing key is loaded from a configurable keyfile
at startup.

---

## 5. EVM Module

`clpr-relay-evm` implements the chain-facing interfaces, talking to any EVM node via standard
JSON-RPC.

### 5.1 JSON-RPC Client

`EvmJsonRpcClient` is a thin wrapper over HTTP calls to the EVM node. Uses Helidon's
`helidon-webclient` for HTTP.

**Methods:**

|                    Method                     |           Purpose           |
|-----------------------------------------------|-----------------------------|
| `ethCall(to, data, blockTag)`                 | Read-only contract call     |
| `ethGetStorageAt(address, slot, blockTag)`    | Direct storage read         |
| `ethGetProof(address, storageKeys, blockTag)` | MPT proofs (future)         |
| `ethSendRawTransaction(signedTx)`             | Submit signed transaction   |
| `ethGetTransactionReceipt(txHash)`            | Check inclusion/status      |
| `ethGetTransactionCount(address, blockTag)`   | Nonce query                 |
| `ethGasPrice()`                               | Legacy gas price            |
| `ethMaxPriorityFeePerGas()`                   | EIP-1559 priority fee       |
| `ethBlockNumber()`                            | Latest block number         |
| `ethGetBlockByNumber(blockTag)`               | Block header (for base fee) |

The `blockTag` parameter is derived from the connection's `CommitmentLevel`:
- `FINALIZED` -> `"finalized"`
- `SAFE` -> `"safe"`
- `LATEST` -> `"latest"`

This is where finality flows through the system — a connection configured for `FINALIZED` only
ever reads finalized state.

### 5.2 Contract State Reader

`EvmContractStateReader` implements `ContractStateReader`:

- Uses `eth_call` to invoke view functions on the CLPR Service contract
  (`getLedgerConfiguration()`, `getQueueDepth()`, `getConnector()`)
- Uses `eth_getStorageAt` for direct storage slot reads when needed (Connection struct fields,
  message queue entries)
- All calls include the block tag corresponding to the connection's commitment level

The CLPR Service contract address and ABI are configured at startup.

### 5.3 State Change Listener

`EvmStateChangeListener` polls the EVM chain for new blocks and, for each configured connection,
reads the current queue state. When the queue state changes (new messages, ack advances, config
update), it calls `ProofConstructor.onStateChanged()` to trigger a proof rebuild.

```
State change listener loop (per connection):
  1. Wait for new block at the connection's commitment level
  2. Read connection state via ContractStateReader
  3. Compare with previously cached state
  4. If changed:
     a. Read pending messages from queue
     b. Call ProofConstructor.onStateChanged(connectionId, state, messages)
  5. Loop
```

This runs on its own virtual thread per connection, independent of the sync orchestrator.
The proof constructor caches the result, and the sync orchestrator / gRPC server read
the cache when they need a proof.

### 5.4 Transaction Submitter

`EvmTransactionSubmitter` implements `InboundBundleQueue`:

```
submitBundle flow:
  1. ABI-encode submitBundle(connectionId, proofBytes, remoteEndpointSignature)
  2. Estimate gas via eth_call simulation (catch reverts early)
  3. Query current base fee + priority fee
  4. Compute EIP-1559 gas params:
     maxFeePerGas = baseFee * 2 + priorityFee
  5. Apply operator's max gas price cap (reject if exceeded)
  6. Get next nonce from NonceTracker
  7. Build EIP-1559 (Type 2) transaction
  8. Sign with endpoint's ECDSA secp256k1 key
  9. Submit via eth_sendRawTransaction
  10. Return SubmissionResult with tx hash
```

### 5.5 Nonce Tracker

`NonceTracker` serializes nonce assignment across all connections (they share one signing account):

- Maintains a pending nonce counter (atomic)
- Syncs with on-chain nonce on startup and periodically
- Recycles nonces when transactions are dropped
- Thread-safe via synchronization

### 5.6 Gas Price Strategy

- EIP-1559: `maxFeePerGas = baseFee * multiplier + priorityFee`
  - Default multiplier: 2.0 (accommodates one base fee doubling)
  - Default priority fee: 2 gwei
- Configurable max gas price cap — relay won't submit during gas spikes above this
- Optional profitability check: skip if expected reimbursement < gas cost

### 5.7 Transaction Monitor

After submission, monitors for outcome:

- Polls `eth_getTransactionReceipt` for inclusion
- **On revert:** logs reason. Common causes: replay (another endpoint submitted first — benign),
  state change between estimation and inclusion
- **On timeout** (configurable, default 20 blocks): option to speed up (resubmit same nonce,
  higher gas) or cancel (self-transfer at same nonce)

---

## 6. Sync Module

`clpr-relay-sync` coordinates the sync lifecycle across all connections.

### 6.1 Sync Orchestrator

The central scheduler. On startup, reads the configured connections and creates a
`ConnectionSyncTask` for each, running on its own virtual thread.

```
Orchestrator lifecycle:
  1. On startup: read configured connections from config
  2. For each connection: create a ConnectionSyncTask on a virtual thread
  3. Each task runs its own sync loop independently
  4. On shutdown: gracefully stop all tasks, drain in-flight syncs
```

### 6.2 Connection Sync Task

Each connection gets its own independent sync loop:

```
ConnectionSyncTask loop:
  1. Read connection status via ContractStateReader
     - CLOSED -> stop task entirely
     - ACTIVE, PAUSED, CLOSING, DRAINED -> continue
  2. Check outbound queue: next_message_id > acked_message_id?
     - No pending messages -> sleep, remain available as responder only
     - Pending messages -> proceed to sync
  3. Compute sync interval:
     sync_interval_ms = 1000 * num_local_endpoints / max_syncs_per_sec
  4. Select peer endpoint via PeerSelector
  5. Get latest cached proof from ProofConstructor
     (proof was pre-built when state reader detected queue changes)
  6. Sign payload with endpoint ECDSA key
  7. Call peer via ClprEndpointClient.sync()
  8. On response:
     a. Pre-validate peer's proof via ProofParser (stubbed)
     b. If valid: submit via TransactionSubmitter.submitBundle()
     c. If invalid: log warning, update peer reputation
  9. Wait for sync interval, then loop
```

Inbound and outbound syncs for the same connection are serialized — at most one sync in flight
per connection at a time. This prevents duplicate submissions and simplifies nonce coordination.

### 6.3 Peer Selector

Manages known peer endpoints per connection and selects which peer to sync with.

**Bootstrap:** Seed endpoints from the connection configuration (up to 10).

**Discovery:** Periodically calls `discoverEndpoints` on known peers to learn about new ones.

**Selection strategy:**
- Weighted random based on past sync success rate
- New peers start with a default weight
- Failed peers get exponential backoff (temporarily excluded)
- Randomization prevents persistent pairing (Sybil resistance)
- Round-robin fallback when no history is available

### 6.4 Peer Endpoint Cache

Per-connection, in-memory cache of known peer endpoints. Not stored on-chain per the CLPR spec —
peer endpoint data is ephemeral.

```java
public class PeerEndpointCache {
    void addPeer(ClprEndpoint peer);
    Optional<ClprEndpoint> selectPeer();
    void recordSuccess(ClprEndpoint peer);
    void recordFailure(ClprEndpoint peer);
    void removePeer(ClprEndpoint peer);
    List<ClprEndpoint> allPeers();
}
```

### 6.5 Inbound Sync Handling

When the gRPC server receives an inbound `sync` call:

1. Look up the connection for the requested connection_id
2. Get latest cached proof from ProofConstructor (pre-built on state change)
3. Return our `ClprSyncPayload` as the response (with cached proof + signature)
4. Pre-validate the peer's proof via ProofParser
5. If valid, submit via TransactionSubmitter.submitBundle()

### 6.6 Throttle Enforcement

**Outbound:** Respects peer's `maxSyncsPerSec` via the sync interval formula.

**Inbound:** Tracks per-remote-endpoint sync frequency. If a peer endpoint exceeds its fair share
(`maxSyncsPerSec / num_peer_endpoints` with ~10% tolerance), it is shunned — further sync
requests from that endpoint are rejected.

---

## 7. App Module

`clpr-relay-app` is the executable module that wires everything together.

### 7.1 Configuration

Uses the Hiero `swirlds-config` module. Configuration loaded from YAML with environment variable
overrides.

```yaml
relay:
  # Endpoint identity
  ecdsaSigningKeyFile: /path/to/secp256k1-key.pem
  tlsCertificateFile: /path/to/tls-cert.pem        # optional
  tlsPrivateKeyFile: /path/to/tls-key.pem           # optional

  # gRPC server
  grpc:
    port: 9545
    tlsEnabled: false

  # EVM chain connection
  evm:
    jsonRpcUrl: http://localhost:8545
    beaconApiUrl: http://localhost:5052              # for proof construction (future)
    clprServiceContractAddress: "0x..."
    chainId: 1
    maxGasPriceCap: 100000000000                     # 100 gwei, optional
    gasPriorityFee: 2000000000                       # 2 gwei
    gasBufferMultiplier: 1.2
    txTimeoutBlocks: 20

  # Connections this relay serves
  connections:
    - connectionId: "0xabcd..."
      commitmentLevel: FINALIZED
      seedEndpoints:
        - host: peer1.example.com
          port: 50211
        - host: peer2.example.com
          port: 50211
    - connectionId: "0x1234..."
      commitmentLevel: SAFE
      seedEndpoints:
        - host: peer3.example.com
          port: 9545
```

### 7.2 Component Wiring

Straightforward constructor injection in `main()`:

```
main():
  1. Load config via swirlds-config
  2. Initialize metrics via swirlds-metrics
  3. Initialize logging via swirlds-logging
  4. Create EvmJsonRpcClient(config.evm.jsonRpcUrl)
  5. Create NonceTracker(jsonRpcClient, signingKey.address)
  6. Create EvmContractStateReader(jsonRpcClient, config.evm.contractAddress)
  7. Create EvmTransactionSubmitter(jsonRpcClient, nonceTracker, signingKey, gasConfig)
  8. Create StubProofConstructor()
  9. Create StubProofParser()
  10. Create SyncOrchestrator(contractStateReader, proofConstructor,
                              proofVerifier, txSubmitter, config.connections)
  11. Create ClprGrpcServer(syncOrchestrator, config.grpc)
  12. Start gRPC server
  13. Start sync orchestrator
  14. Register shutdown hook
```

### 7.3 Lifecycle

- **Startup:** config -> components -> gRPC server -> sync orchestrator
- **Shutdown hook:** orchestrator stops (drains in-flight syncs) -> gRPC server stops -> metrics
  flushed
- **Health check:** simple HTTP endpoint reporting whether the relay is running and connected to
  the EVM node

### 7.4 Metrics

Key metrics via `swirlds-metrics`:

|            Metric             |   Type    |                 Description                  |
|-------------------------------|-----------|----------------------------------------------|
| `clpr_sync_outbound_total`    | Counter   | Outbound syncs initiated, per connection     |
| `clpr_sync_inbound_total`     | Counter   | Inbound syncs received, per connection       |
| `clpr_sync_duration_seconds`  | Histogram | Sync round-trip time, per connection         |
| `clpr_bundle_submitted_total` | Counter   | submitBundle txs sent, per connection        |
| `clpr_bundle_confirmed_total` | Counter   | submitBundle txs confirmed, per connection   |
| `clpr_bundle_reverted_total`  | Counter   | submitBundle txs reverted, per connection    |
| `clpr_queue_depth`            | Gauge     | Current outbound queue depth, per connection |
| `clpr_gas_spent_wei`          | Counter   | Total gas spent on submissions               |
| `clpr_peer_count`             | Gauge     | Known peers, per connection                  |

### 7.5 Logging

Structured logging via `swirlds-logging` with connection ID as a consistent MDC field.

Key log events:
- Sync initiated/completed/failed (INFO)
- Bundle submitted/confirmed/reverted (INFO/WARN)
- Peer discovered/shunned (INFO/WARN)
- Proof validation failure (WARN)
- Configuration loaded, startup/shutdown (INFO)

---

## 8. Stub Implementations

Proof construction and verification are stubbed behind the `ProofConstructor` and `ProofParser`
interfaces. The stubs allow the full sync flow to be exercised end-to-end.

### 8.1 Stub Proof Constructor

On `onStateChanged()`, packages queue metadata and messages into a simple length-prefixed
envelope with a magic bytes prefix (`0xCLPRSTUB`) and caches the result. `getLatestBundleProof()`
and `getLatestMetadataProof()` return the cached bytes. The stub format is immediately
distinguishable from real proofs and will be rejected by any production verifier contract.

### 8.2 Stub Proof Verifier

Accepts proofs with the stub magic bytes prefix. Extracts and returns the packaged queue metadata
and messages. Rejects anything without the stub prefix — prevents accidentally running a stub
verifier in production.

### 8.3 What the Stubs Enable

- Full sync loop: orchestrator -> peer selection -> gRPC exchange -> transaction submission
- gRPC server/client: real payload exchange with structurally valid messages
- Contract state reading: real on-chain reads
- Transaction submission: real `submitBundle()` calls (which will fail on-chain at the verifier
  step, but the submission machinery is fully exercised)
- Integration testing between two stub relays talking to each other

### 8.4 Swap Path

When real proof logic is implemented, swap the wiring in the app module — no changes needed in
sync, grpc, or evm modules. The interfaces are the seam.

---

## 9. Error Handling and Resilience

### 9.1 Retry Strategy

- **JSON-RPC calls:** Retry with exponential backoff on transient failures (connection refused,
  timeout, 429/503). No retry on semantic errors (revert, invalid params).
- **gRPC calls:** Per-call timeout (configurable, default 30s). Failed syncs retried on the next
  sync interval with potentially a different peer.
- **Transaction submission:** No automatic retry on revert (likely replay — benign). Retry on
  timeout via nonce replacement (higher gas, same nonce).

### 9.2 Circuit Breaker on EVM Node

If the JSON-RPC endpoint becomes unreachable:
- Pause all outbound sync activity
- Continue accepting inbound gRPC calls (return errors gracefully)
- Resume when the EVM node is reachable again
- Logged and surfaced via metrics

### 9.3 Per-Connection Isolation

Each connection fails independently — a problem with one connection does not affect others:
- Connection enters CLOSED on-chain -> sync task stops and logs
- All seed endpoints unreachable -> sync task backs off, retries discovery periodically

### 9.4 Graceful Shutdown

- JVM shutdown hook triggers graceful stop
- In-flight syncs complete (up to a configurable timeout)
- In-flight transactions are not cancelled (already in the mempool)
- gRPC server drains existing calls before stopping
