# CLPR Relay Integration Tests Design

## Goal

Prove that two CLPR relay instances can exchange messages end-to-end: one relay
picks up an outbound message from its on-chain CLPR Service contract, syncs it
to the peer relay via gRPC, and the peer submits the bundle to its own CLPR
Service contract. The test runs against a real Besu network started via
Testcontainers and uses real deployed contracts from the `clpr-smart-contracts`
repository.

## Architecture

Two relay instances share a single Besu dev-mode chain. Each relay has its own
set of deployed contracts (ClprService, BundleProcessor, ConnectorManager,
MockClprVerifier, MockClprApplication) and its own signing key. The relays
communicate via gRPC.

```
┌─────────────────────────────────────────────────────┐
│                   Besu (Testcontainer)              │
│                                                     │
│  ┌──────────────┐            ┌──────────────┐       │
│  │ ClprService A │            │ ClprService B │      │
│  │ BundleProc A  │            │ BundleProc B  │      │
│  │ ConnMgr A     │            │ ConnMgr B     │      │
│  │ MockVerifier A│            │ MockVerifier B│      │
│  │ MockApp A     │            │ MockApp B     │      │
│  └──────┬───────┘            └──────┬───────┘       │
│         │ JSON-RPC                  │ JSON-RPC      │
└─────────┼───────────────────────────┼───────────────┘
          │                           │
   ┌──────┴───────┐            ┌──────┴───────┐
   │   Relay A     │◄──gRPC──►│   Relay B     │
   │  port 9001    │           │  port 9002    │
   └──────────────┘            └──────────────┘
```

Both relays connect to the same Besu JSON-RPC endpoint but are configured with
different contract addresses. Connection A→B is registered on Service A with a
MockClprVerifier that returns the correct queue metadata when `verifyBundle` is
called. The symmetric connection B→A is registered on Service B.

## Prerequisite: EVM Layer Completion

The current `EvmTransactionSubmitter` and `EvmContractStateReader` contain
placeholder implementations. Before integration tests can work, these must be
completed.

### Web3j Integration

Add `org.web3j:core` as a dependency to the `clpr-relay-evm` module.

**EvmTransactionSubmitter changes:**
- Use Web3j's `RawTransactionManager` for EIP-1559 transaction signing and
submission
- Use Web3j's `Function` and `TypeEncoder` for ABI encoding of
`submitBundle(bytes32,bytes,bytes)`
- Remove the placeholder `SUBMIT_BUNDLE_SELECTOR` and `abiEncodeSubmitBundle`
stub
- `NonceTracker` and `GasPriceStrategy` are replaced by Web3j's
`RawTransactionManager`, which manages nonce and gas internally

**EvmContractStateReader changes:**
- Use Web3j's ABI decoding for `getConnection()`, `getMessage()`, and
`getLedgerConfiguration()` return values
- Replace placeholder returns with real decoded data

**Configuration changes:**
- Replace `ecdsaSigningKeyFile` with a hex private key string in
`RelayConfig.EvmConfig`

**What stays the same:**
- `EvmJsonRpcClient` API and retry logic (used for read operations)
- `EvmStateChangeListener` polling logic
- Core interfaces (`InboundBundleQueue`, `ContractStateReader`)

## Prerequisite: Relay Instance Builder

Extract relay wiring from `ClprRelayMain.main()` into a programmatic
`RelayInstance` class that can be started and stopped from tests.

Wire the gRPC client into `ConnectionSyncTask` so the outbound sync path
actually calls the peer endpoint (completing the "Task 10" TODO). `ClprRelayMain`
becomes a thin wrapper that builds a `RelayInstance` from system properties.

## Integration Test Module

### Module: `clpr-relay-integration-tests`

**Dependencies:**
- `clpr-relay-app` (full relay)
- `org.testcontainers:testcontainers` and `org.testcontainers:junit-jupiter`
- `org.web3j:core` (contract deployment and state verification)
- JUnit 5, AssertJ

### Besu Container

- Image: `hyperledger/besu:latest`
- Dev mode: `--miner-enabled`, `--network-id=1337`, `--rpc-http-enabled`
- Instant mining with a pre-funded dev account
- Single shared container per test class (`@Testcontainers` + `static` field)
- Exposed port: 8545

### Contract Deployment

A `ContractDeployer` helper class uses Web3j to deploy the full contract set
twice (once per "network"):

1. Deploy ConnectorManager, ClprService, BundleProcessor using the
   predict-deploy pattern from `Deploy.s.sol`
2. Configure economic parameters and ledger configuration
3. Deploy MockClprVerifier and MockClprApplication on each side
4. Register connectors
5. Create paired connections via commit-reveal (Service A ↔ Service B)
6. Pre-configure each MockClprVerifier to return correct queue metadata

Contract artifacts (ABI JSON + bytecode) are read from
`../clpr-smart-contracts/out/` at test time.

### Relay Instances

Two `RelayInstance` objects started in-process:
- Relay A: Service A's contract address, gRPC port 9001, signing key A
- Relay B: Service B's contract address, gRPC port 9002, signing key B
- Each relay's peer list is seeded with the other's gRPC endpoint

### Assertion Utility

An `awaitCondition(Duration timeout, Supplier<Boolean> check)` utility that
polls on-chain state every 500ms until the condition is met or timeout expires.

## Test Scenarios

### Test 1: One-Way Message Delivery

1. Send a message on Service A via `sendMessage()` (Web3j from test)
2. Wait for Relay A to pick it up and sync to Relay B via gRPC
3. Relay B calls `submitBundle()` on Service B
4. Assert: the message appears on Service B via `getMessage()`

### Test 2: Bidirectional Message Exchange

1. Send a message on Service A
2. Wait for it to arrive on Service B
3. Send a message on Service B
4. Wait for it to arrive on Service A
5. Assert both sides received the correct messages

### Test 3: Reply Flow

1. Send a message on Service A
2. Wait for it to arrive on Service B (MockApp B processes and queues a reply)
3. Wait for the reply to flow back to Service A
4. Assert: the reply is visible on Service A

### Test 4: Relay Recovery After Restart

1. Send a message on Service A
2. Stop Relay A before it syncs
3. Restart Relay A
4. Assert: the message still gets delivered to Service B

## CI Integration

Add an `integration-test` job to `.github/workflows/build.yml`:

```yaml
integration-test:
  needs: build
  runs-on: ubuntu-latest
  steps:
    - Checkout clpr-relay
    - Checkout clpr-smart-contracts (into ../clpr-smart-contracts)
    - Setup Java 25
    - Install Foundry (foundry-rs/foundry-toolchain)
    - forge build (in clpr-smart-contracts)
    - ./gradlew integrationTest (in clpr-relay)
```

The `integrationTest` task is separate from the normal `test` task so
`./gradlew build` does not run them.
