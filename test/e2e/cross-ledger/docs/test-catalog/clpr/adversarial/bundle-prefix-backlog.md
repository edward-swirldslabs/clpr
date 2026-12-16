---
area: clpr/bundle-prefix-backlog
owner: unassigned
defaults:
  roles:
    source:      { requires: [role:clpr/endpoint, clpr-service:solidity, interface:evm] }   # its application is deployed and driven over JSON-RPC, and its queue read through its EVM ClprService's getChannel
    destination: { requires: [role:clpr/endpoint, clpr-service:solidity, interface:evm] }   # its application and its channel are read through its EVM ClprService
  routes:
    - { name: out,  from: source,      to: destination }   # the backlog, in several bundles
    - { name: back, from: destination, to: source }        # the replies
  distinct: [[source, destination]]
  # channel:backlog: the backlog builds on that dedicated channel, whose destination's relays are stopped.
  # env:local: the source's queue must start empty
  requires: [harness:relay-outage, channel:backlog, env:local]
---
# CLPR bundle-prefix backlog — test specification

## Description

A bundle doesn't have to carry the source's whole queue. Its size is capped by the peer's `maxMessagesPerBundle` and `maxSyncBytes`, and by the relay's own batch size, while a queue can hold far more. Once the backlog is larger than one bundle, each bundle carries a prefix of the queue: its oldest undelivered messages, up to the cap. `BP1` builds such a backlog and checks that the destination accepts the prefixes one after another until the queue is drained.

The case runs between two ledgers whose CLPR service is the Solidity `ClprService`, on a pair's dedicated `backlog` channel. Between two ledgers of the same kind, such as two Besu networks, both directions exercise the same code, so one of them runs.

Related cases:
- A short outage with a backlog smaller than one bundle is in [`relay-outage.md`](relay-outage.md).

Out of scope: how a relay picks the prefix and builds its proof, which `core/endpoint/`'s tests cover; and how a destination verifies a partial bundle and advances its cursor, which `ledgers/evm/`' Foundry tests cover in process. The case here asserts the end-to-end drain between two live ledgers.

## Design

- **Roles.** A source and a destination whose `ClprService` is the Solidity one, each with a relay, reached through their EVM interfaces. The backlog forms because every relay that submits into the destination is stopped while the source sends, which needs `harness:relay-outage`.
- **Applications.** Each side hosts an application deployed for the run, which records every message and reply it receives. The source's application sends the messages, and the destination's answers each one. The sends all go out at once from a fresh account of the case's own, on consecutive nonces, so they are mined together.
- **Isolation.** The dedicated `backlog` channel between the pair, whose queue must start empty. Before the case, the source's `nextMessageId − ackedMessageId − 1` must be zero. A backlog left by an earlier run would make the counts meaningless, so the case needs a fresh channel. Every payload carries a run token.
- **Sizes.** The backlog is 120 messages by default and must be larger than `maxMessagesPerBundle`, which is 100 by default. So no single bundle can carry the queue, even before the relay's own batch, 10 messages for QBFT, cuts it smaller. The drain waits are 300 s each by default.
- **What a pass proves.** A destination that refused a prefix bundle would never advance its `receivedMessageId`, so the drain would stall and the wait would time out. A pass means every message was delivered exactly once, every one was answered, and the connection stayed ACTIVE. The cursor can only have advanced by 120 through bundles of at most 100, so more than one bundle was accepted.
- **Verification.** From `getChannel` on each ledger: the channel's status, the source's `nextMessageId` and `ackedMessageId`, and the destination's `receivedMessageId`. Also the destination application's delivery count and payloads, and the source application's reply count. The case counts deliveries, not bundles.

## Cases

### BP1 — a backlog larger than one bundle

```yaml case
id: BP1
title: "delivers a backlog larger than maxMessagesPerBundle across multiple prefix bundles"
tags: [class:burst, slow]
status:
  lifecycle: implemented
  gaps:
    - { summary: "the number of bundles isn't counted: 'multiple prefix bundles' follows from the backlog exceeding maxMessagesPerBundle, not from reading the relay's submitBundle transactions" }
    - { summary: "the replies are counted but their status and reply data aren't checked, so a backlog answered with errors would pass" }
```

**Asserts.** With the destination's relays stopped, every one of the 120 sends is queued, the destination's `receivedMessageId` hasn't moved, and the source's queue depth is greater than `maxMessagesPerBundle`. After the relay returns, within the drain window:
- the destination's delivery count, the source's reply count and the destination's `receivedMessageId` each rise by exactly 120;
- both ledgers are ACTIVE;
- every delivered payload carries the run's prefix, and all 120 are distinct, so each message was delivered exactly once.

**Rationale.** Under load, and after any outage, the queue outgrows a bundle. A destination that only accepts a bundle carrying the whole queue, or a relay that can't build a valid prefix, wedges the channel for good the first time that happens. The case builds that backlog on purpose, so the failure shows on the first run instead of under load.

**Worked example.** Besu → Besu2, on a connection with an empty queue. With the relay into Besu2 stopped, Besu sends 120 pings at once, and all are queued: Besu's queue depth is 120 and Besu2's `receivedMessageId` is unchanged. The relay returns and delivers the queue in successive prefix bundles. Within 300 s Besu2 has delivered all 120 distinct pings and Besu has 120 replies. Besu2's `receivedMessageId` is 120 higher, and both channels are ACTIVE.
