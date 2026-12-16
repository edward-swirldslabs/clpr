---
area: clpr/failure-cases
owner: unassigned
defaults:
  roles:
    source:      { requires: [role:clpr/endpoint] }
    destination: { requires: [role:clpr/endpoint] }
  routes:
    - { name: out,  from: source,      to: destination }   # the message
    - { name: back, from: destination, to: source }        # the reply
  distinct: [[source, destination]]
---
# CLPR failure replies — test specification

## Description

The `FC` cases check what CLPR does with a message it can't deliver as asked. The connector named in the send doesn't exist (`FC1`), or the target application reverts (`FC3`). A connector that can't pay for the delivery is in [`connector-economics.md`](connector-economics.md), as `CE2`. Each must end in a named rejection at the source or in a reply whose status says what went wrong, never in silence or a transport error. `FC4` checks that the service exposes `deleteChannel`. `FC5` checks the other side of delivery: an application accepts `onClprMessage` only from its own `ClprService`.

Closing a channel, and what the service does with traffic after a close, is specified in [`../transport/channel-close.md`](../transport/channel-close.md) and [`../transport/lifecycle.md`](../transport/lifecycle.md). The one-way messaging application that `FC5` attacks is specified in [`../apps/one-way-messaging.md`](../apps/one-way-messaging.md).

Out of scope: the service's connector accounting, execution charging, slashing and reply construction, which `ledgers/evm/`' Foundry tests and `hiero-consensus-node`'s own tests cover in process; and the relay's carrying of replies, which `core/endpoint/`'s tests cover. The cases here assert the outcome the source actually sees across two ledgers.

## Design

- **Roles.** A source and a destination ledger joined by their main channel, which other cases share. `FC1` sends from a Solidity `ClprService`. `FC3` sends from an application on the source's EVM. `FC4` never sends: it reads the interface of one Solidity `ClprService`. `FC5` sends nothing through CLPR: it calls a receiver deployed for it on one ledger directly, so it has a destination alone.
- **Sending.** A case that waits for a reply sends from a ping-pong application it deploys on the source, so the reply has an application to come back to: its `onClprResponse` receives the reply's status. A send from an externally owned account could not receive one. `FC1`'s send is first a static call of `sendMessage` from an account, which changes nothing.
- **Isolation.** `FC1` names a connector ID no one has registered, 32 random bytes, and an address with no application as the target. `FC3` targets an application deployed for it whose `onClprMessage` always reverts. None of them changes the shared channel or the shared connector.
- **What a pass proves.** A failure is reported to the sender, with the status that names it. A rejection counts only as a contract revert (`CALL_EXCEPTION`) with the expected name. A timeout or a network error is a failure of the case, not an acceptable outcome.
- **Verification.** Revert names decoded from the service's errors, and the `status` argument of the source application's `onClprResponse` (SUCCESS 0, APPLICATION_ERROR 1, CONNECTOR_NOT_FOUND 2, CONNECTOR_UNDERFUNDED 3). Each reply is awaited for at most 60 s, and a hard rejection in the relay's logs fails the wait at once.

## Cases

### FC1 — an unknown connector is refused

```yaml case
id: FC1
title: "connector not found: ClprConnectorNotFound revert (or CONNECTOR_NOT_FOUND reply if queued)"
roles:
  source:      { requires: [role:clpr/endpoint, clpr-service:solidity, interface:evm] }   # the send is a call to its ClprService
  destination: { requires: [role:clpr/endpoint] }
schedule: [clpr-service:native/hcn]          # one endpoint is Hiero on PR-type plans; any pair with a Solidity source could run it
routes: []                                   # the Solidity service refuses the send at the source; the queued alternative would use both legs
tags: [class:reject-sync]                    # the title also accepts a queued send answered with CONNECTOR_NOT_FOUND (failure-ack); the Solidity service always takes the synchronous path
status: { lifecycle: implemented }
```

**Asserts.** A `sendMessage` that names a connector not registered on the channel reverts at the source with `ClprConnectorNotFound`, and nothing is queued. If the source service queued the message instead, the source application's `onClprResponse` must receive CONNECTOR_NOT_FOUND. A transport error, or a revert with any other name, fails the case.

**Rationale.** A connector authorizes and pays for every message, so a send without one must not leave the source unanswered. The Solidity service checks the connector before it queues anything. The destination's CONNECTOR_NOT_FOUND reply covers a connector that exists at the source but not at the destination.

**Worked example.** On Besu, a static call of `sendMessage` on the Besu↔Hiero channel, with a connector ID nobody registered, an address with no application as the target and empty message data, reverts with `ClprConnectorNotFound`. No message is queued.

### FC3 — an application that reverts

```yaml case
id: FC3
title: "application revert: APPLICATION_ERROR reply for a target that reverts"
roles:
  source:      { requires: [role:clpr/endpoint, interface:evm], schedule: [clpr-service:native/hcn] }   # sends from an application it deploys on its EVM; Hiero on PR-type plans, any source could run it
  destination: { requires: [role:clpr/endpoint, interface:evm] }                            # hosts the application that reverts
tags: [class:failure-ack]
status: { lifecycle: implemented }
```

**Asserts.** A message to an application on the destination whose `onClprMessage` always reverts is delivered, the application reverts, and the source application's `onClprResponse` receives APPLICATION_ERROR within 60 s.

**Rationale.** An application's revert must come back to the sender as an answer, not stall the channel or vanish. This is the reply every CLPR application's error handling depends on. It is also a live round trip: if the relay can't carry the message and its reply, the case times out instead of passing.

**Worked example.** Hiero → Besu. A ping-pong application deployed on Hiero sends `ping` to an application deployed on Besu whose `onClprMessage` always reverts. Besu dispatches the message, the application reverts, and Hiero's application receives APPLICATION_ERROR.

### FC4 — `deleteChannel` is exposed

```yaml case
id: FC4
title: "deleteChannel ABI surface present (shape check, not a failure round-trip)"
roles:
  ledger: { requires: [role:clpr/endpoint, clpr-service:solidity, interface:evm] }   # the ClprService whose interface is read; nothing is called
routes: []                                   # nothing is sent
distinct: []
tags: [class:conformance]
status: { lifecycle: implemented }
```

**Asserts.** The service's interface has a function named `deleteChannel` taking exactly one `bytes32`, the channel ID.

**Rationale.** A shape check on the shared channel, which must stay open for the other cases. Closing a channel for real needs a channel of its own: [`CC3`](../transport/channel-close.md) checks that a closed channel rejects sends and a second close, and [`LC2`](../transport/lifecycle.md) a send on a closed connection.

**Worked example.** Besu's `ClprService` interface resolves `deleteChannel(bytes32)`.

### FC5 — a forged `onClprMessage`

```yaml case
id: FC5
title: "one-way messaging (on {destination}): onClprMessage called directly by an EOA reverts and stores nothing"
roles:
  destination: { requires: [role:clpr/endpoint, interface:evm] }   # the receiver is called directly over JSON-RPC
routes: []                                   # nothing travels through CLPR
distinct: []
tags: [class:reject-sync, usecase:clpr/one-way-messaging]
status: { lifecycle: implemented }
```

**Asserts.** An `onClprMessage` call to the one-way receiver from an externally owned account, not from the destination's `ClprService`, is refused. Where the destination's `ClprService` is the Solidity one, the call reverts with `NotClprService`, naming the caller. On Hiero, the transaction is mined with a failed status. Either way the receiver's `messageCount` is unchanged. The channel ID in the call is any 32 bytes: the receiver checks its caller before it reads the arguments.

**Rationale.** A CLPR application must trust only its own service: a message's connection, sender and payload are only as good as the service that delivered them. A receiver that accepted a direct call would store whatever anyone forged. On Hiero the revert data doesn't reliably come back through an EVM call, so that binding checks the mined transaction's status instead of the error's name.

**Worked example.** A one-way receiver is deployed on Besu, bound to Besu's `ClprService`. An account calls its `onClprMessage` with a random channel ID, an empty sender and the payload "one-way forged". The call reverts `NotClprService(account)`, and `messageCount` stays where it was. On Hiero the same call, sent as a transaction to a receiver deployed there, is mined with status 0, and that receiver's `messageCount` is unchanged too.
