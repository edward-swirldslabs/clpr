---
area: clpr/service-reverts
owner: unassigned
defaults:
  roles:
    source:      { requires: [role:clpr/endpoint, clpr-service:solidity, interface:evm] }   # the ledger whose ClprService is called
    destination: { requires: [role:clpr/endpoint, clpr-service:solidity, interface:evm] }   # its peer on the channel
  routes: []                                   # every case but SR15 is decided at the source; nothing crosses the channel
  distinct: [[source, destination]]
---
# ClprService user-facing reverts — test specification

## Description

The `SR` cases check the custom errors the Solidity `ClprService` raises when a user, an application, a connector admin or the owner calls its public API with a precondition that doesn't hold. Each case names one error and one precondition: sending on an unknown channel or with an oversized payload, topping up a connector's stake wrongly, opening a channel that exists, on a codeless verifier or under an ID its salt and verifiers don't derive, creating a connector under an ID its key and salt don't derive, on a codeless contract, with another key's signature or a second time, deleting a connector that is not the caller's or still has a message in flight, registering or removing an endpoint wrongly, calling an owner-only function, re-initializing the service, and collecting a pull payment that isn't there.

Errors that the deployment's configuration makes unreachable are out of scope: `ClprInsufficientBond` (the minimum endpoint bond is 0), `ClprEndpointManifestFull`, `ClprTooManyChannels` and `ClprTooManyConnectors` (their limits are 0, meaning none), and `ClprQueueQuotaExceeded` (it needs hundreds of unacknowledged messages from one connector). The service's internal accounting and every branch of these checks are covered in process by `smart-contracts/`' Foundry tests. The cases here assert what a caller sees from a deployed service on a live ledger.

What happens to a message the service accepts but cannot deliver is in [`failure-cases.md`](failure-cases.md).

## Design

- **Roles.** The source is the EVM ledger whose `ClprService` is called, and the destination is its peer on their main channel. The cases run on a Besu↔Besu channel, each ledger with its own relay, against the source's service. Both ends run the same service on the same EVM, so one direction covers both.
- **Calls.** Each assertion is an `eth_call` with an explicit `from`: it costs no gas or nonce and can't change state, so the cases can't disturb the shared channel. A case that needs a verifier or a live connector of its own first sets one up with mined transactions.
- **Isolation.** Channel and connector IDs, salts and operator keys are random per run. The channels the ID cases open, only as `eth_call`s, are on an `E2EVerifier` deployed for them, which reports a made-up peer. The one connector the cases create is backed by a connector contract deployed for them, locks a stake that outlives the slash its message's CONNECTOR_NOT_FOUND reply brings, and is deleted again in `SR15`, after that reply. The shared channel, its connector and the registered endpoints are only read.
- **What a pass proves.** The call reverts with a `CALL_EXCEPTION` whose decoded custom error is the expected one. A revert with any other name, an undecodable revert or a call that succeeds fails the case.
- **Verification.** Revert names decoded against the service's and its logic contracts' error fragments, and, where a case says so, the service's getters (`getChannel`, `hasConnector`, `getEndpointEntry`).

## Cases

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

### SR2 — ClprPayloadTooLarge: payload above the peer's maxMessagePayloadBytes

```yaml case
id: SR2
title: "ClprPayloadTooLarge: payload above the peer's maxMessagePayloadBytes"
varies: [source.vm]
varyReason: "Decided by the source's ClprService before anything crosses the channel; the destination only names the channel"
tags: [class:reject-sync]
status: { lifecycle: implemented }
```

**Asserts.** A `sendMessage` whose payload is one byte longer than the channel's `peerThrottles.maxMessagePayloadBytes` reverts with `ClprPayloadTooLarge`.

**Rationale.** The source must refuse a payload the peer has declared it won't accept, rather than queue a message that can never be delivered.

**Worked example.** `getChannel(channel).peerThrottles.maxMessagePayloadBytes` is N; `sendMessage` with N + 1 bytes reverts `ClprPayloadTooLarge`.

### SR3 — ClprInsufficientStake: amount of 0

```yaml case
id: SR3
title: "ClprInsufficientStake: amount of 0"
varies: [source.vm]
varyReason: "Decided by the source's ClprService before anything crosses the channel; the destination only names the channel"
tags: [class:reject-sync]
status: { lifecycle: implemented }
```

**Asserts.** `topUpConnectorStake` with an amount of 0 reverts with `ClprInsufficientStake`.

**Rationale.** A top-up that adds nothing is a caller error, and must not emit a stake event as if it had.

**Worked example.** `topUpConnectorStake(channel, connectorId, 0)` reverts `ClprInsufficientStake`.

### SR4 — ClprNativeValueMismatch: amount without the matching msg.value

```yaml case
id: SR4
title: "ClprNativeValueMismatch: amount without the matching msg.value"
varies: [source.vm]
varyReason: "Decided by the source's ClprService before anything crosses the channel; the destination only names the channel"
tags: [class:reject-sync]
status: { lifecycle: implemented }
```

**Asserts.** `topUpConnectorStake` with an amount of 1 and no value attached reverts with `ClprNativeValueMismatch`.

**Rationale.** A stake top-up in the native token must carry exactly the amount it credits, or a connector's stake could grow without funds behind it.

**Worked example.** `topUpConnectorStake(channel, connectorId, 1)` with `msg.value` 0 reverts `ClprNativeValueMismatch`.

### SR5 — ClprChannelAlreadyExists: the channel is already open

```yaml case
id: SR5
title: "ClprChannelAlreadyExists: the channel is already open"
varies: [source.vm]
varyReason: "Decided by the source's ClprService before anything crosses the channel; the destination only names the channel"
tags: [class:reject-sync]
status: { lifecycle: implemented }
```

**Asserts.** `createChannel` for the channel that is already open reverts with `ClprChannelAlreadyExists`.

**Rationale.** An open channel's configuration must not be overwritten by a second opening.

**Worked example.** `createChannel(openChannelId, …)` reverts `ClprChannelAlreadyExists`.

### SR8 — ClprInvalidVerifierContract: verifier has no code

```yaml case
id: SR8
title: "ClprInvalidVerifierContract: verifier has no code"
varies: [source.vm]
varyReason: "Decided by the source's ClprService before anything crosses the channel; the destination only names the channel"
tags: [class:reject-sync]
status: { lifecycle: implemented }
```

**Asserts.** `createChannel` for a new channel ID naming a verifier address with no code reverts with `ClprInvalidVerifierContract`.

**Rationale.** A channel whose verifier can't verify anything would accept no bundles; the service must refuse to open it.

**Worked example.** `createChannel(randomId, salt, verifier = codelessAddress, …)` reverts `ClprInvalidVerifierContract`.

### SR24 — ClprInvalidChannelId: channel ID not derived from the given salt

```yaml case
id: SR24
title: "ClprInvalidChannelId: channel ID not derived from the given salt"
tags: [class:reject-sync]
status: { lifecycle: implemented }
```

**Asserts.** On a verifier that reports a peer, `createChannel` with the ID derived from both sides and a salt succeeds as an `eth_call`, and the same call with another salt reverts with `ClprInvalidChannelId`.

**Rationale.** A channel ID binds both services, both verifiers and the salt, so both ledgers derive the same ID; a salt that doesn't derive the ID names some other channel.

**Worked example.** The verifier reports chain `clpr-e2e:service-reverts` and a random service address. The ID is derived from the source's chain ID, service and verifier, that peer with a random peer verifier, and salt S. `createChannel(id, S, verifier, peerVerifier, 0x, 0x)` succeeds; `createChannel(id, otherSalt, …)` reverts `ClprInvalidChannelId`.

### SR25 — ClprInvalidChannelId: channel ID not derived from the given peer verifier

```yaml case
id: SR25
title: "ClprInvalidChannelId: channel ID not derived from the given peer verifier"
tags: [class:reject-sync]
status: { lifecycle: implemented }
```

**Asserts.** `createChannel` with the ID derived for one peer verifier, naming another, reverts with `ClprInvalidChannelId`.

**Rationale.** The peer's verifier is part of the ID: a channel opened with a peer verifier the peer doesn't use would have an ID the peer never derives.

**Worked example.** As `SR24`, with the right salt: `createChannel(id, S, verifier, otherPeerVerifier, 0x, 0x)` reverts `ClprInvalidChannelId`.

### SR9 — ClprInvalidConnectorId: connector id not derived from the given salt

```yaml case
id: SR9
title: "ClprInvalidConnectorId: connector id not derived from the given salt"
varies: [source.vm]
varyReason: "Decided by the source's ClprService before anything crosses the channel; the destination only names the channel"
tags: [class:reject-sync]
status: { lifecycle: implemented }
```

**Asserts.** `createConnector` with a salt other than the one the connector ID was derived from reverts with `ClprInvalidConnectorId`.

**Rationale.** A connector ID is derived from the operator key and the salt. With another salt, the ID is not the key's to claim.

**Worked example.** The connector ID is keccak256(pubKey || salt). `createConnector(channel, connectorId, pubKey, otherSalt, sig, contract, admin)` with the stake attached reverts `ClprInvalidConnectorId`.

### SR11 — ClprInvalidConnectorContract: connector contract has no code

```yaml case
id: SR11
title: "ClprInvalidConnectorContract: connector contract has no code"
varies: [source.vm]
varyReason: "Decided by the source's ClprService before anything crosses the channel; the destination only names the channel"
tags: [class:reject-sync]
status: { lifecycle: implemented }
```

**Asserts.** `createConnector` naming a connector contract address with no code reverts with `ClprInvalidConnectorContract`.

**Rationale.** The service calls the connector contract to authorize every send; a codeless address would make every send through the connector fail.

**Worked example.** `createConnector(channel, connectorId, …, connectorContract = codelessAddress, admin)`, signed for that address and with the stake attached, reverts `ClprInvalidConnectorContract`.

### SR12 — ClprInvalidSignature: registration signed by another key

```yaml case
id: SR12
title: "ClprInvalidSignature: registration signed by another key"
varies: [source.vm]
varyReason: "Decided by the source's ClprService before anything crosses the channel; the destination only names the channel"
tags: [class:reject-sync]
status: { lifecycle: implemented }
```

**Asserts.** `createConnector` whose registration is signed by a key other than the one the connector ID was derived from reverts with `ClprInvalidSignature`, and `hasConnector` stays false.

**Rationale.** Only the key that owns a connector ID may create the connector.

**Worked example.** `createConnector(channel, connectorId, pubKey, salt, signatureByOtherKey, …)` reverts `ClprInvalidSignature`; `hasConnector(channel, connectorId)` is false.

### SR13 — ClprConnectorAlreadyExists: creating the same connector twice

```yaml case
id: SR13
title: "ClprConnectorAlreadyExists: creating the same connector twice"
varies: [source.vm]
varyReason: "Decided by the source's ClprService before anything crosses the channel; the destination only names the channel"
tags: [class:reject-sync]
status: { lifecycle: implemented }
```

**Asserts.** After a mined `createConnector`, the same `createConnector` reverts with `ClprConnectorAlreadyExists`.

**Rationale.** A live connector's contract, admin and stake must not be replaced by a second creation.

**Worked example.** `createConnector(channel, connectorId, …)` with a stake of the minimum plus twice the base penalty is mined; the same call then reverts `ClprConnectorAlreadyExists`.

### SR14 — ClprConnectorUnauthorized: deletion by an account that is not the admin

```yaml case
id: SR14
title: "ClprConnectorUnauthorized: deletion by an account that is not the admin"
varies: [source.vm]
varyReason: "Decided by the source's ClprService before anything crosses the channel; the destination only names the channel"
tags: [class:reject-sync]
status: { lifecycle: implemented }
```

**Asserts.** `deleteConnector` called by an account other than the connector's admin reverts with `ClprConnectorUnauthorized`.

**Rationale.** Deleting a connector releases its stake; only its admin may do that.

**Worked example.** `deleteConnector(channel, connectorId, recipient)` from a fresh account reverts `ClprConnectorUnauthorized`.

### SR15 — ClprConnectorHasInflightMessages: deletion while a message awaits its reply

```yaml case
id: SR15
title: "ClprConnectorHasInflightMessages: deletion while a message awaits its reply"
routes:
  - { name: out,  from: source,      to: destination }   # the message
  - { name: back, from: destination, to: source }        # its CONNECTOR_NOT_FOUND reply
tags: [class:reject-sync]
status: { lifecycle: implemented }
```

**Asserts.** While a message sent through the connector awaits its reply, the admin's `deleteConnector` reverts with `ClprConnectorHasInflightMessages`. Once the reply has come back, and the source has slashed the connector for it, the admin's `deleteConnector` is mined and `hasConnector` is false.

**Rationale.** A connector pays for its messages' replies; deleting it with a message in flight would leave the reply with no one to charge. The case also checks the guard lifts once the reply arrives, so a connector is never stuck.

**Worked example.** The source sends `0x01` through the connector to an address on the destination. The destination has no such connector, so it answers CONNECTOR_NOT_FOUND, and the source slashes the connector's stake by the base penalty. Before the reply, `deleteConnector` reverts `ClprConnectorHasInflightMessages`; within two minutes it is accepted, and `hasConnector` is false.

### SR16 — ClprEndpointAlreadyRegistered: the relay registers again

```yaml case
id: SR16
title: "ClprEndpointAlreadyRegistered: the relay registers again"
varies: [source.vm]
varyReason: "Decided by the source's ClprService before anything crosses the channel; the destination only names the channel"
tags: [class:reject-sync]
status: { lifecycle: implemented }
```

**Asserts.** The relay's signing account has a registered endpoint (`getEndpointEntry(...).status` is not 0), and a second `registerEndpoint` from it reverts with `ClprEndpointAlreadyRegistered`.

**Rationale.** One account has one endpoint entry; a second registration must not replace it or double its bond.

**Worked example.** `registerEndpoint(127.0.0.1:9545)` from the account of the relay that submits the destination's bundles to the source reverts `ClprEndpointAlreadyRegistered`.

### SR17 — ClprInvalidEndpointAddress: IPv4 octet above 255

```yaml case
id: SR17
title: "ClprInvalidEndpointAddress: IPv4 octet above 255"
varies: [source.vm]
varyReason: "Decided by the source's ClprService before anything crosses the channel; the destination only names the channel"
tags: [class:reject-sync]
status: { lifecycle: implemented }
```

**Asserts.** `registerEndpoint` with an IPv4 address whose first octet is 256 reverts with `ClprInvalidEndpointAddress`.

**Rationale.** A peer dials the endpoints in the manifest; an address no one can dial must not enter it.

**Worked example.** `registerEndpoint(256.0.0.1:9545)` from a fresh account reverts `ClprInvalidEndpointAddress`.

### SR18 — ClprEndpointNotRegistered: removing an account that never registered

```yaml case
id: SR18
title: "ClprEndpointNotRegistered: removing an account that never registered"
varies: [source.vm]
varyReason: "Decided by the source's ClprService before anything crosses the channel; the destination only names the channel"
tags: [class:reject-sync]
status: { lifecycle: implemented }
```

**Asserts.** `removeEndpoint` for an account with no endpoint, called by that account, reverts with `ClprEndpointNotRegistered`.

**Rationale.** Removing nothing is a caller error, and must not emit a removal or change the manifest.

**Worked example.** `removeEndpoint(freshAccount)` from `freshAccount` reverts `ClprEndpointNotRegistered`.

### SR19 — ClprEndpointUnauthorized: removing another account's endpoint

```yaml case
id: SR19
title: "ClprEndpointUnauthorized: removing another account's endpoint"
varies: [source.vm]
varyReason: "Decided by the source's ClprService before anything crosses the channel; the destination only names the channel"
tags: [class:reject-sync]
status: { lifecycle: implemented }
```

**Asserts.** `removeEndpoint` for the relay's endpoint, called by another account, reverts with `ClprEndpointUnauthorized`.

**Rationale.** Anyone able to remove a relay's endpoint could take a ledger off the channel.

**Worked example.** `removeEndpoint(relayAccount)` from a fresh account reverts `ClprEndpointUnauthorized`.

### SR20 — OwnableUnauthorizedAccount: a non-owner calls an owner-only function

```yaml case
id: SR20
title: "OwnableUnauthorizedAccount: a non-owner calls an owner-only function"
varies: [source.vm]
varyReason: "Decided by the source's ClprService before anything crosses the channel; the destination only names the channel"
tags: [class:reject-sync]
status: { lifecycle: implemented }
```

**Asserts.** `setClprEnabled(false)` from an account that isn't the owner reverts with `OwnableUnauthorizedAccount`, whose argument is the caller.

**Rationale.** Disabling the service halts every channel on the ledger; only the owner may do it.

**Worked example.** `setClprEnabled(false)` from a fresh account reverts `OwnableUnauthorizedAccount(freshAccount)`.

### SR21 — ClprAlreadyInitialized: the owner calls initialize a second time

```yaml case
id: SR21
title: "ClprAlreadyInitialized: the owner calls initialize a second time"
varies: [source.vm]
varyReason: "Decided by the source's ClprService before anything crosses the channel; the destination only names the channel"
tags: [class:reject-sync]
status: { lifecycle: implemented }
```

**Asserts.** `initialize`, called by the owner with the service's current ledger configuration and economic configuration, reverts with `ClprAlreadyInitialized`.

**Rationale.** Re-initialization would let the owner silently reset the ledger's identity and economics underneath its open channels; even the owner must not be able to do it.

**Worked example.** With `getLedgerConfiguration` and `getEconomicConfig`'s values passed back in, `initialize(...)` from the owner reverts `ClprAlreadyInitialized`.

### SR22 — ClprNothingToCollect: collecting a zero balance

```yaml case
id: SR22
title: "ClprNothingToCollect: collecting a zero balance"
varies: [source.vm]
varyReason: "Decided by the source's ClprService before anything crosses the channel; the destination only names the channel"
tags: [class:reject-sync]
status: { lifecycle: implemented }
```

**Asserts.** `collectPending` from an account with no pending payment reverts with `ClprNothingToCollect`.

**Rationale.** A pull payment of nothing is a caller error, and must not emit a payout.

**Worked example.** `collectPending()` from a fresh account reverts `ClprNothingToCollect`.

### SR23 — ClprZeroRecipient: collecting to the zero address

```yaml case
id: SR23
title: "ClprZeroRecipient: collecting to the zero address"
varies: [source.vm]
varyReason: "Decided by the source's ClprService before anything crosses the channel; the destination only names the channel"
tags: [class:reject-sync]
status: { lifecycle: implemented }
```

**Asserts.** `collectPendingTo(address(0))` reverts with `ClprZeroRecipient`.

**Rationale.** A payout to the zero address burns the caller's funds; the service must refuse it.

**Worked example.** `collectPendingTo(0x0000…0000)` from a fresh account reverts `ClprZeroRecipient`.
