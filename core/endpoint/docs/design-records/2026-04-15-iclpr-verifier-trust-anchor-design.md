# IClprVerifier Trust Anchor Design

**Date:** 2026-04-15
**Status:** Draft
**Context:** Evolves `IClprVerifier` to support EVM-chain finality proofs whose signing keys rotate
over time (Ethereum sync committees, IBFT validator sets, BLS validator sets). Companion to
`2026-04-15-evm-proof-bytes-design.md`.

---

## 1. Problem Statement

The current `IClprVerifier.verifyBundle` is declared `view`. This is correct for Hiero verifiers,
which perform stateless signature checking against fixed validator keys. It is incompatible with
EVM verifiers, which must track a **mutable trust anchor** (e.g., the current Ethereum sync
committee) that advances as the source chain's signing keys rotate.

The naive fix — making the verifier stateful — creates operational problems: verifiers become
per-connection singletons with initialization logic, they cannot be shared or upgraded cleanly,
and state lives in a contract that is otherwise treated as a pure library.

**Solution:** keep the verifier stateless. Move the trust anchor into `ClprConnection`, where
state already lives. Pass the current anchor into `verifyBundle` as an input; receive the updated
anchor (if any) as an output.

---

## 2. Design

### 2.1 Updated `IClprVerifier` Interface

```solidity
function verifyBundle(
    bytes calldata proofBytes,
    bytes calldata trustAnchor
)
    external
    view
    returns (
        ClprTypes.QueueMetadata memory metadata,
        bytes[] memory messagePayloads,
        bytes memory newTrustAnchor
    );
```

- `trustAnchor` — the current trust anchor bytes read from `ClprConnection`. Opaque to the
  caller; the verifier defines its own encoding.
- `newTrustAnchor` — non-empty if and only if the verifier accepted a trust anchor rotation in
  this bundle. Empty otherwise.
- The function remains `view`. All state changes (updating the stored anchor) are performed by
  `BundleProcessor` after the call returns.

### 2.2 `ClprConnection` Struct

Add one field:

```solidity
bytes trustAnchor;
```

Written once at `completeConnection` with the initial anchor supplied by the registrant. Updated
by `BundleProcessor` whenever `newTrustAnchor.length > 0`.

### 2.3 `BundleProcessor` Changes

Replace the existing `verifyBundle` call site:

```solidity
// Before
(ClprTypes.QueueMetadata memory metadata, bytes[] memory messagePayloads) =
    IClprVerifier(conn.verifier).verifyBundle(proofBytes);

// After
(ClprTypes.QueueMetadata memory metadata, bytes[] memory messagePayloads, bytes memory newTrustAnchor) =
    IClprVerifier(conn.verifier).verifyBundle(proofBytes, conn.trustAnchor);

// Reject bundles that accomplish nothing: no messages delivered, no trust anchor
// advanced, and no new acks. Ack-only bundles (messages=[], but receivedMessageId
// advances conn.ackedMessageId) are valid and must still be accepted.
if (
    messagePayloads.length == 0
        && newTrustAnchor.length == 0
        && metadata.receivedMessageId <= conn.ackedMessageId
) {
    revert EmptyBundle();
}

if (newTrustAnchor.length > 0) {
    conn.trustAnchor = newTrustAnchor;
    // conn is persisted to storage as part of the normal end-of-call flush
}
```

The `EmptyBundle` error is new. The rest of the 12-step algorithm is unchanged — a bundle with
`messagePayloads.length == 0` but `newTrustAnchor.length > 0` (finality-only bundle) is already
handled correctly: the message loop runs zero iterations.

The three-part guard distinguishes the three legitimate work categories a bundle can perform:
delivering messages, advancing the trust anchor, and advancing the peer's ack counter. Only bundles
that do none of the three are rejected.

---

## 3. Trust Anchor Encodings Per Verifier Type

The `bytes trustAnchor` field is opaque to the protocol. Each verifier defines its own encoding.

|       Verifier Type        |                             `trustAnchor` Encoding                              |             Rotates When             |
|----------------------------|---------------------------------------------------------------------------------|--------------------------------------|
| Hiero (current)            | Empty (`""`) — verifier ignores it                                              | Never                                |
| IBFT / QBFT                | `keccak256` of the canonical validator set encoding (32 bytes)                  | Governance-triggered re-registration |
| Ethereum light client      | ABI-encoded `EthSyncCommittee` (512 pubkeys × 48 bytes + 48-byte aggregate key) | Every ~27 hours (256 epochs)         |
| BLS aggregate (BSC Parlia) | ABI-encoded aggregate BLS G1 pubkey (48 bytes) + validator set hash (32 bytes)  | Per BNB staking epoch                |

Tendermint and ZKP trust anchor encodings are deferred (see
`2026-04-15-evm-proof-bytes-design.md` §3.6–3.7).

---

## 4. Initialization at `completeConnection`

The registrant supplies the initial trust anchor as part of the connection configuration proof
submitted to `completeConnection`. The Hiero CLPR Service stores it in
`ClprConnection.trustAnchor`.

- **Hiero connections:** submit `trustAnchor = ""`.
- **EVM connections:** submit the chain-appropriate anchor bytes for the checkpoint they are
  bootstrapping from (e.g., the current Ethereum sync committee at the chosen start slot).

No `initialize` function is added to `IClprVerifier`. The verifier is stateless and
connection-agnostic.

---

## 5. Impact on Existing Code

### 5.1 `clpr-smart-contracts`

|                File                |                                      Change                                      |
|------------------------------------|----------------------------------------------------------------------------------|
| `src/interfaces/IClprVerifier.sol` | Add `trustAnchor` param; add `newTrustAnchor` return value                       |
| `src/ClprTypes.sol` (or equiv.)    | Add `bytes trustAnchor` to `ClprConnection` struct                               |
| `src/BundleProcessor.sol`          | Update call site; add `EmptyBundle` revert; write `newTrustAnchor` to connection |
| `test/mocks/MockClprVerifier.sol`  | Update signature; add `setNewTrustAnchor(bytes)` setter for test configuration   |
| All `.t.sol` test files            | Pass empty `trustAnchor` arg to `verifyBundle`; add tests for anchor advancement |
| `completeConnection` entry point   | Accept and store `trustAnchor` in new `ClprConnection` field                     |

### 5.2 `clpr-relay` (this project)

The Java relay calls `ClprService.submitBundle(connectionId, proofBytes)` — it does not call
`verifyBundle` directly. The trust anchor is entirely internal to the smart contracts.

Changes needed:
- **`EvmProofBytes` design spec** (`2026-04-15-evm-proof-bytes-design.md`): update §4 and §5 to
reflect that the trust anchor lives in `ClprConnection` and is passed through the verifier
interface, not stored in the verifier contract.
- **Java `ClprConnection` type** (if using ABI-generated types): regenerate to include the new
`trustAnchor` field if the relay reads connection state.
- No changes to bundle construction or submission logic.

---

## 6. What Is Not In This Design

- **EVM verifier implementations:** `IbftVerifier`, `EthereumLightClientVerifier`,
  `BlsAggregateVerifier` are not designed here. This spec defines only the interface they must
  implement.
- **Trust anchor encoding for Tendermint / ZKP:** deferred.
- **Gas optimization for large trust anchors:** the Ethereum sync committee is ~24 KB. Storing it
  in `ClprConnection` and passing it on every call is gas-intensive. A hash-based scheme (store
  `bytes32 trustAnchorHash`, require caller to supply the preimage) is a viable optimization but
  is out of scope for this design.
- **Trust anchor migration:** if a registered connection needs its trust anchor updated out-of-band
  (e.g., emergency re-registration after IBFT governance change), the process is not defined here.
