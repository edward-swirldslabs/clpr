---
area: clpr/relay-outage
owner: unassigned
defaults:
  roles:
    source:      { requires: [role:clpr/endpoint, clpr-service:solidity, interface:evm] }   # its application is deployed and driven over JSON-RPC, and its channel read through its EVM ClprService's getChannel
    destination: { requires: [role:clpr/endpoint, clpr-service:solidity, interface:evm] }   # its application, its channel and its MessageDispatched events are read through its EVM ClprService
  routes:
    - { name: out,  from: source,      to: destination }   # the messages
    - { name: back, from: destination, to: source }        # the replies
  distinct: [[source, destination]]
  # channel:adversarial-2: the outage runs on that dedicated channel, whose destination's relays are stopped.
  # env:local: the cases assert the channel's delivery state exactly, and QR3 needs an empty queue
  requires: [harness:relay-outage, channel:adversarial-2, env:local]
---
# CLPR relay outage — test specification

## Description

The `QR` cases stop the relay that submits bundles into the destination, send while it is gone, and bring it back. Messages sent during the outage must wait in the source's queue without being lost or delivered early. Once the relay is back, each must be delivered exactly once and answered (`QR1`), and no duplicate may follow later (`QR2`). With the relay gone, the source's queue limit must hold at its exact boundary (`QR3`). The connection must stay ACTIVE and carry new traffic afterwards (`QR4`).

The cases run between two ledgers whose CLPR service is the Solidity `ClprService`, on a pair's dedicated `adversarial-2` channel. Between two ledgers of the same kind, such as two Besu networks, both directions exercise the same code, so one of them runs.

Hostile bundle submissions are in [`bundle-adversarial.md`](bundle-adversarial.md). A backlog larger than one bundle, built the same way, is in [`bundle-prefix-backlog.md`](bundle-prefix-backlog.md).

Out of scope: how a relay rebuilds its view of a channel after a restart and decides what to resubmit, which `core/endpoint/`'s tests cover; and the queue and quota arithmetic of `sendMessage`, which `ledgers/evm/`' Foundry tests cover in process. The cases here assert what both ledgers show across a real outage.

## Design

- **Roles.** A source and a destination whose `ClprService` is the Solidity one, each with a relay, reached through their EVM interfaces. The outage stops every relay that submits into the destination, whatever the channel, since any of them delivers any channel's bundles, so the source keeps accepting sends while nothing reaches the destination. Stopping and restoring a relay needs `harness:relay-outage`.
- **Applications.** Each side hosts an application deployed for the run, which records every message and reply it receives. The source's application sends the messages, and the destination's answers each one.
- **The outage.** The destination's relays are scaled to zero and must be fully gone before the sends. Afterwards it is scaled back to its original replica count and must be ready again. Before the cases, the relay must be at one ready replica and a health round trip on the connection must succeed. After the cases, the relay is restored and checked whatever the outcome.
- **Ordering.** The cases run in order and build on each other. `QR2` re-reads the batch `QR1` sent. `QR4` re-checks every batch sent before it.
- **Isolation.** The dedicated `adversarial-2` channel between the two ledgers. Its only other use is one refused hostile submission from the adversarial cases, which reverts and changes nothing. Every payload carries a run token, so deliveries are matched to this run's sends.
- **What a pass proves.** No message sent during the outage is lost, delivered before the relay returns, or delivered twice. Each destination dispatch has status SUCCESS, every reply is SUCCESS, and the connection stays ACTIVE on both ledgers throughout. A hard rejection in the relay's logs fails a case at once instead of at a timeout.
- **Verification.** The destination application's delivery count, the source application's reply count, and from `getChannel` on each ledger the channel's status, `nextMessageId` and `receivedMessageId`. Each delivered payload is matched to its message ID. The destination's `MessageDispatched` events are filtered to the connection and the batch's IDs, and every reply's status is checked. Each wait after a restore lasts at most 90 s.

## Cases

### QR1 — five messages across an outage

```yaml case
id: QR1
title: "delivers five messages exactly once after the destination relay returns"
tags: [class:fault, slow]
status: { lifecycle: implemented }
```

**Asserts.** With the destination's relay stopped, five sends are queued with five distinct message IDs, and the first equals the source's `nextMessageId` from before the outage. For a 15 s window nothing happens: the destination's delivery count, the source's reply count and the destination's `receivedMessageId` don't move, and both ledgers stay ACTIVE. After the relay returns:
- the delivery count, the reply count and the destination's `receivedMessageId` each rise by exactly five, and both ledgers are ACTIVE;
- the five delivered payloads, on this connection, map one to one onto the five IDs sent;
- the destination's `MessageDispatched` events for the batch name exactly those five IDs, each with status SUCCESS;
- each of the five messages gets a SUCCESS reply.

**Rationale.** A relay can restart at any time, and messages sent meanwhile must wait in the source's queue. When the relay comes back it must deliver them all once, in bundles the destination accepts, without dropping one or delivering any again. The quiet window rules out a delivery that didn't need the relay, or a send that was refused.

**Worked example.** Besu → Besu2, with the relay into Besu2 stopped. Besu queues five pings on the connection with consecutive IDs, say 41 to 45, and Besu's `nextMessageId` was 41 before the outage. For 15 s Besu2 delivers nothing. The relay returns, and within 90 s Besu2 has delivered the five pings and dispatched IDs 41–45 with status SUCCESS. Besu has five SUCCESS replies, and Besu2's `receivedMessageId` is five higher.

### QR2 — no duplicate after the batch settles

```yaml case
id: QR2
title: "emits no duplicate delivery after the outage batch settles"
buildsOn: [QR1]                              # it re-reads the batch QR1 sent during the outage
tags: [class:fault]
status: { lifecycle: implemented }
```

**Asserts.** For 20 s after `QR1`'s batch settled, the destination's delivery count, the source's reply count and both ledgers' `receivedMessageId` stay exactly as `QR1` left them, and both ledgers stay ACTIVE. Afterwards the batch's delivery count is still five more than before the outage, and the destination's `MessageDispatched` events still name each of the five IDs exactly once.

**Rationale.** A restarted relay rebuilds its view of the channel and may resubmit what it thinks was not delivered. The destination must refuse a bundle it has already processed, or the relay must not send one. Either way, a resubmission must not show up as a second delivery some seconds after the first.

**Worked example.** After `QR1`, Besu2's and Besu's counts and cursors are polled every second for 20 s and never change. The five IDs from `QR1` each still have exactly one `MessageDispatched` on Besu2.

### QR3 — the queue limit at its boundary

```yaml case
id: QR3
title: "enforces the configured queue quota at the exact boundary"
tags: [class:fault]
status:
  lifecycle: ready
  gaps:
    - { summary: "no test is registered for it: the source's queue depth is ledger-wide (maxQueueDepth 1024) and the connector quota is 50% of it, so reaching the boundary takes hundreds of sends; it waits for an isolated, authoritative per-connection limit" }
    - { summary: "a test must bound its fill by the smaller of maxQueueDepth and the per-connector quota (connectorQueueQuotaPct, 50% by default), which refuses sends at half the depth: filling to maxQueueDepth from one connector fails before the boundary unless the quota allows the whole depth" }
```

**Asserts.** The source's queue starts empty, and its configured depth is at most 32. With the destination's relay stopped, exactly that many sends are queued. The next one reverts with `ClprQueueFull` or `ClprQueueQuotaExceeded` and changes nothing: the delivery count, the reply count, both statuses and every cursor on both ledgers are as before it. For 15 s nothing is delivered. After the relay returns, every accepted message is delivered exactly once, dispatched with status SUCCESS and answered with SUCCESS.

**Rationale.** A queue limit that is off by one either drops a message the sender was told was queued or lets the queue grow past what the peer can be sent. The boundary can only be reached while nothing drains the queue, so the relay is stopped. The refused send must leave no trace, and the messages accepted up to the limit must all still arrive.

**Worked example.** On a Besu → Besu2 connection whose queue limit is 16, with the relay into Besu2 stopped, Besu queues 16 messages. The 17th `sendMessage` reverts with `ClprQueueFull` and changes no count or cursor. The relay returns, and Besu2 delivers the 16, each dispatched with SUCCESS and answered with SUCCESS.

### QR4 — fresh traffic after the outage

```yaml case
id: QR4
title: "keeps the connection active and carries fresh traffic after restore"
buildsOn: [QR1]                              # it follows QR1's outage, and re-checks QR1's batch
tags: [class:fault]
status: { lifecycle: implemented }
```

**Asserts.** A new message sent after the outage is delivered and answered. The destination's delivery count, the source's reply count and the destination's `receivedMessageId` each rise by exactly one, both ledgers are ACTIVE, and the reply carries the new message's ID with status SUCCESS. The batches sent during the outage still show each message delivered once and dispatched once, with every reply SUCCESS.

**Rationale.** Recovery isn't complete until the channel carries new traffic. A relay that came back and delivered only its old backlog, or a cursor left out of step by the outage, would show here as a missing delivery or a second one.

**Worked example.** Besu → Besu2, after `QR1` and `QR2`. Besu sends one more ping. Besu2 delivers it within 90 s, Besu gets a SUCCESS reply for its ID, and each count and Besu2's `receivedMessageId` are up by one. The five pings from `QR1` are still delivered once each.
