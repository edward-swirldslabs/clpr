---
area: clpr/lifecycle
owner: unassigned
defaults:
  roles:
    source:      { requires: [role:clpr/endpoint, clpr-service:solidity, interface:evm] }   # closes the connection with deleteChannel and reads getChannel
    destination: { requires: [role:clpr/endpoint, clpr-service:solidity, interface:evm] }   # its status is read with getChannel
  routes:
    - { name: out,  from: source,      to: destination }   # the queued message, and the close
    - { name: back, from: destination, to: source }        # its reply, and the peer's confirmation
  distinct: [[source, destination]]
  # env:local: the cases close a connection nothing has closed before. channel:lifecycle: they close the
  # pair's dedicated lifecycle channel, never one another area uses.
  requires: [env:local, channel:lifecycle]
---
# CLPR connection lifecycle — test specification

## Description

The `LC` cases close a connection between two EVM ledgers from one side, with a message still queued, and check the close handshake end to end. The queued message is delivered and answered, both ledgers converge to CLOSED, and a send on the closed connection is refused at the source. The close travels through both real relays, so each ledger learns the other's status only from proven bundles.

Closing a channel between an EVM ledger and Hiero is in [`channel-close.md`](channel-close.md). Those cases close from either side, one of them with traffic in flight each way. The two areas stay separate cases: they run on different pairs, with different stimuli and assertions.

Out of scope: the status state machine and its per-status rules inside `ClprService`, which `ledgers/evm/`' Foundry tests cover in process; and the relay's handling of a closing connection against a stub peer, which `core/endpoint/`'s tests cover. The cases here assert the two-ledger, two-relay consequence.

## Design

- **Roles.** The source closes the connection, and the destination is its peer. Both have the Solidity `ClprService`, each with its own relay: Besu and Besu2. The two directions are equivalent, so the cases run once, from Besu to Besu2. Each ledger's status is read with `getChannel`.
- **Ordering.** A closed connection can't be reopened, so the area runs on a connection of its own, the pair's `lifecycle` channel, which no other area uses, and the cases run in order: `LC2` checks the connection `LC1` closed. A second run needs a fresh connection.
- **Applications.** The cases deploy an application of their own on each side of the connection. It is armed with a reply payload (`setResponse`) before a message arrives, and records every `onClprMessage` and `onClprResponse` call.
- **What a pass proves.** A close doesn't drop a message queued before it, both ledgers reach CLOSED rather than stopping in CLOSING or DRAINED, and a closed connection takes no new traffic.
- **Verification.** `getChannel(...).status` on both ledgers, polled until it reaches the expected status. The destination application's `onClprMessage` record (channel ID and payload) and the source application's `onClprResponse` record (status and payload), the first each records after the send.

## Cases

### LC1 — graceful close with a message queued

```yaml case
id: LC1
title: "graceful close: queued message drains, both chains converge to CLOSED"
tags: [class:happy]
status:
  lifecycle: implemented
  gaps:
    - { summary: "nothing checks that the message was still undelivered when the close landed: a relay that delivers it first turns the case into a round trip followed by an idle close" }
```

**Asserts.** Both ledgers report ACTIVE before the close. The destination application is armed with a reply, the source sends one message, and the source's owner then calls `deleteChannel`. Right after the close, the source reports CLOSING, DRAINED or CLOSED. The destination application then records the message on the connection, the source application records its reply with status SUCCESS and the armed payload, and both ledgers reach CLOSED.

**Rationale.** A close must be graceful: what was queued before it still arrives and is answered, and the close completes on both ledgers. That needs each ledger to learn the other's status through the relays, which a single relay against a stub peer can't show.

**Worked example.** Besu → Besu2. Besu2's application is armed to reply `PONG:<ping>`. Besu's application sends `PING:besu1-besu2:LC1:<time>`, and Besu's owner calls `deleteChannel` on the connection, after which Besu reports CLOSING. Besu2's application records an `onClprMessage` call carrying the ping, and Besu's an `onClprResponse` call with status SUCCESS and the pong. `getChannel` then reports CLOSED on Besu and on Besu2.

### LC2 — no send on a closed connection

```yaml case
id: LC2
title: "send on a closed connection reverts (ClprInvalidChannelStatus)"
routes: []                                   # the send is refused on the source
varies: [source.vm]
varyReason: "Synchronous revert inside the source's ClprService.sendMessage; no message leaves the source"
buildsOn: [LC1]                              # it sends on the connection LC1 closed
tags: [class:reject-sync]
status:
  lifecycle: implemented
  gaps:
    - { summary: "the revert's name isn't checked: any rejection of the send passes" }
```

**Asserts.** The source no longer reports ACTIVE, and a send on the connection reverts with `ClprInvalidChannelStatus`.

**Rationale.** Once a connection has closed, the source must refuse new traffic at `sendMessage`, before anything is queued for a peer that has stopped accepting it.

**Worked example.** Besu, after `LC1`. `getChannel` reports CLOSED, and Besu's application sending `PING:besu1-besu2:LC2:<time>` on the connection reverts.
