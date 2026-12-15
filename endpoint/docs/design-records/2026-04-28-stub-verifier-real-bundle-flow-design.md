# Design: StubClprVerifier — Real Bundle Flow in Integration Tests

**Date:** 2026-04-28
**Status:** Approved

## Problem

`OneWayMessageTest` (and all other integration tests) pre-configure `MockClprVerifier` with hard-coded bundle data before sending messages. This means the on-chain verifier never sees or validates the real protobuf bytes that the relay constructs from chain A's actual state. The test is structurally correct but semantically fake: the "verified" bundle is pre-scripted, not derived from what the relay actually sent.

The relay already does the right thing: `StubProofConstructor` reads chain A's real connection state and pending messages, serializes them as `"CLPRSTUB" + protobuf(ClprBundleContent)`, and sends those bytes to relay B. `PassThroughProofParser` (Java-side) already decodes them correctly. The only mock is `MockClprVerifier.sol`, which ignores the proof bytes and returns pre-configured data.

## Goal

Remove all `configureVerifierBundle()` calls from integration tests. Instead, have the on-chain verifier decode the real stub-bundle bytes that the relay sends, so that the full path — relay reads chain A state → encodes protobuf → relay B receives → on-chain verifier decodes → `BundleLib` validates running hashes → `receivedMessageId` advances — is exercised with no pre-scripted data.

Non-goal: real cryptographic proofs. The bundle payload is the actual data encoded as protobuf, not a ZK proof or state proof.

## Architecture

### New contract: `StubClprVerifier.sol`

Located at `clpr-smart-contracts/test/mocks/StubClprVerifier.sol`. Implements `IClprVerifier`.

**`verifyBundle(bytes calldata proofBytes, bytes calldata)`**

1. Asserts `proofBytes` starts with `"CLPRSTUB"` (8 bytes). Reverts with a descriptive message if not.
2. Strips the 8-byte prefix.
3. Parses the remaining bytes as `ClprBundleContent` protobuf using `ClprProtobufHelpers`:
   - Field 1 (wire type 2, length-delimited): nested `ClprQueueMetadata` — parse fields 1–5 into `QueueMetadata` struct.
   - Field 2 (wire type 2, length-delimited, repeated): each element is a raw message payload — collect into `bytes[]`.
4. Returns `(metadata, messagePayloads, new bytes(0))`.

`ClprQueueMetadata` proto → `ClprTypes.QueueMetadata` Solidity mapping:

|        Proto field        |      Type       |         Solidity field          |
|---------------------------|-----------------|---------------------------------|
| 1 `next_message_id`       | varint (uint64) | `nextMessageId`                 |
| 2 `sent_running_hash`     | bytes (32)      | `sentRunningHash` (bytes32)     |
| 3 `received_message_id`   | varint (uint64) | `receivedMessageId`             |
| 4 `received_running_hash` | bytes (32)      | `receivedRunningHash` (bytes32) |
| 5 `state`                 | varint (enum)   | `state` (uint8)                 |

**`verifyConfig(bytes calldata)`**

Returns pre-configured values set via `setVerifyConfigResult(string chainId, bytes serviceAddress, uint64 peerConfigTimestamp)`. Identical pattern to `MockClprVerifier.verifyConfig()`.

> TODO: eventually decode a real `ClprLedgerConfiguration` protobuf instead of requiring pre-configuration.

`MockClprVerifier.sol` is not modified.

### Java changes

**`DeployedContracts.java`** — add `stubVerifierAddress` field (alongside existing `mockVerifierAddress`).

**`ContractDeployer.java`** — deploy `StubClprVerifier` after the existing contract deployments and populate `stubVerifierAddress` in `DeployedContracts`.

**`IntegrationTestBase.java`** — two changes:
1. Call `setVerifyConfigResult()` on the stub verifier (same arguments as the current `configureVerifierConfig()` call on the mock verifier).
2. Pass `stubVerifierAddress` instead of `mockVerifierAddress` when registering connections via `registerActiveConnection(...)`.

**Test files** — remove `configureVerifierBundle()` calls:
- `OneWayMessageTest.java` — remove the entire pre-configuration block.
- `ReplyFlowTest.java` — remove `configureVerifierBundle()` calls for both A→B and B→A.
- `BidirectionalMessageTest.java` — remove `configureVerifierBundle()` calls.
- `RelayRecoveryTest.java` — remove `configureVerifierBundle()` calls.

## Data flow (after change)

```
chain A state change
  → EvmStateChangeListener.onStateChanged()
  → StubProofConstructor builds ClprBundleContent(real metadata, real payloads)
  → serialized as "CLPRSTUB" + protobuf bytes

relay A gRPC sync
  → peerSyncClient.sync() sends proof bytes to relay B

relay B ClprSyncHandler
  → PassThroughProofParser.verifyBundle() strips prefix, parses protobuf (Java-side)
  → EvmTransactionSubmitter.submitBundle() sends original proof bytes to chain B

chain B ClprService.submitBundle(connectionId, proofBytes)
  → BundleLib.processBundle()
  → StubClprVerifier.verifyBundle(proofBytes, trustAnchor)
      strips "CLPRSTUB" prefix
      parses ClprBundleContent protobuf
      returns (realMetadata, realPayloads, emptyTrustAnchor)
  → BundleLib validates running hashes (sha256 chain)
  → receivedMessageId advances
  → test assertion passes
```

## Error handling

`StubClprVerifier.verifyBundle()` reverts with explicit messages:
- `"StubVerifier: missing CLPRSTUB prefix"` — if prefix absent or proof too short.
- `"StubVerifier: metadata field missing"` — if protobuf field 1 absent.
- `"StubVerifier: running hash must be 32 bytes"` — if hash field length != 32.

This surfaces problems at the verifier call rather than causing an opaque `ClprReplayDetected` revert later in `BundleLib`.

## Correctness of real data

The running hash chain is:

```
chain A: sentRunningHash = sha256(zero32 || payload_1)
StubProofConstructor encodes: metadata.sentRunningHash = that hash

BundleLib on chain B:
  computedHash = sha256(receivedRunningHash_before || payload_1)
               = sha256(zero32 || payload_1)          // receivedRunningHash starts at zero
  assert computedHash == metadata.sentRunningHash     // ✓ matches
```

The replay defense check:

```
expectedFirstId  = receivedMessageId + 1 = 0 + 1 = 1
expectedCount    = metadata.nextMessageId - expectedFirstId = 2 - 1 = 1
messagePayloads.length == 1  // ✓ matches
```

Both checks pass with real data, confirming no pre-configuration is needed.

## Scope of changes

|               File                |         Repo         |                Change                |
|-----------------------------------|----------------------|--------------------------------------|
| `test/mocks/StubClprVerifier.sol` | clpr-smart-contracts | New file                             |
| (forge build)                     | clpr-smart-contracts | Rebuild artifacts                    |
| `DeployedContracts.java`          | clpr-relay           | Add `stubVerifierAddress`            |
| `ContractDeployer.java`           | clpr-relay           | Deploy StubClprVerifier              |
| `IntegrationTestBase.java`        | clpr-relay           | Use stub verifier for connections    |
| `OneWayMessageTest.java`          | clpr-relay           | Remove configureVerifierBundle block |
| `ReplyFlowTest.java`              | clpr-relay           | Remove configureVerifierBundle calls |
| `BidirectionalMessageTest.java`   | clpr-relay           | Remove configureVerifierBundle calls |
| `RelayRecoveryTest.java`          | clpr-relay           | Remove configureVerifierBundle calls |
