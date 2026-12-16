---
area: clpr/one-way-messaging
owner: unassigned
defaults:
  roles:
    source:      { requires: [role:clpr/endpoint, interface:evm] }   # the sender is a contract the case deploys and drives
    destination: { requires: [role:clpr/endpoint, interface:evm] }   # so is the receiver
  routes:
    - { name: out,  from: source,      to: destination }   # the message
    - { name: back, from: destination, to: source }        # its reply
  distinct: [[source, destination]]
---
# CLPR one-way messaging — test specification

## Description

One-way messaging is the documented CLPR use case in which an application sends a message and expects nothing back. A `SimpleMessageSender` on the source is bound to one connection, one connector and one target. Its `sendMessage(messageData)` calls `ClprService.sendMessage`. The `SimpleMessageReceiver` on the destination stores every message it is delivered (the connection ID, the sender, the payload and the block timestamp), emits `MessageReceived`, and returns empty bytes. The sender has no `onClprResponse`. The CLPR reply still travels back to the source, and the source's service still processes it.

This area covers what the receiver stores, in both directions between two endpoints, on the pair's main channel. It also covers the reply being acknowledged at the source although the sender can't receive it, and the receiver's own guards and views. The receiver's forged-call guard (a direct `onClprMessage` from an EOA reverts and stores nothing) is `FC5`, specified in [`../failure/failure-cases.md`](../failure/failure-cases.md).

Out of scope: the transport itself. Delivery, ordering, bundles and proofs belong to the transport areas, such as [`../transport/pingpong.md`](../transport/pingpong.md), and to the own tests of `ledgers/evm/`, `core/endpoint/` and the hiero-consensus-node repository. The demo applications' own logic is the demos'.

## Design

- **Roles.** A source and a destination, each a CLPR endpoint, whose applications are contracts on its EVM. On Hiero the CLPR service is the native one, which applications reach, and which delivers, through its system contract. `OW1` and `OW2` run in either direction between any two endpoints. `OW3` reads the outbound queue depth through an EVM `ClprService` view, so its source has one. `OW4` makes eth_calls to the receiver as the `ClprService`, so it runs on a destination with an EVM `ClprService` alone, and it sends no message.
- **Isolation.** Each direction deploys its own receiver and sender, so the stored messages belong to that direction alone. Each case reads `messageCount` before it sends, and asserts the messages it added from that index on. Every payload carries the direction and a timestamp, so no two cases send the same bytes. `OW4` deploys a receiver of its own, which has stored nothing.
- **What a pass proves.** A message sent once lands once at the destination, intact and attributed. The connection ID, the sender's address and the payload are what the source sent, and the receiver appends in delivery order. The source's service accepts the reply even though the sending application has no handler for it.
- **Verification.** `MessageReceived` on the destination, matched by payload. `messageCount`, `getMessage(index)` and `getLatestMessage()` on the receiver. `getQueueDepth(connectionId)` on the source's `ClprService`. The custom errors `IndexOutOfBounds` and `NoMessages` from the receiver's views.

## Cases

### OW1 — the receiver stores what was sent

```yaml case
id: OW1
title: "one-way messaging ({source} -> {destination}): receiver stores connection, sender, payload and timestamp"
schedule: [clpr-service:native/hcn]   # one endpoint is Hiero on PR-type plans; any pair of endpoints could run it
tags: [class:happy, usecase:clpr/one-way-messaging]
status: { lifecycle: implemented }
```

**Asserts.** After `sendMessage(payload)` on the source, the receiver emits `MessageReceived` with that payload. `messageCount` rises by exactly one. The new entry, `getMessage` at the old count, holds the connection ID the sender is bound to, the sender's address as its sender, the payload as its data, and a non-zero timestamp. `getLatestMessage()` returns the same payload. The wrong outcomes are a message stored twice, or stored with another connection, sender or payload.

**Rationale.** A one-way message is the smallest thing CLPR delivers, and the receiver has nothing to check it against except what CLPR hands it. The connection ID and the sender are what a receiver uses to decide whether to trust a message, so they must arrive exactly as sent.

**Worked example.** Besu → Hiero. The sender on Besu sends the UTF-8 bytes of `one-way hello <time>`. The receiver on Hiero emits `MessageReceived` with those bytes, and its count goes from n to n+1. `getMessage(n)` returns the connection ID, the Besu sender's address, the same bytes and a block timestamp. `getLatestMessage()` returns the same bytes. The reverse binding sends from a sender on Hiero to a receiver on Besu, with the same checks.

### OW2 — a second message is appended

```yaml case
id: OW2
title: "one-way messaging ({source} -> {destination}): a second message is appended after the first"
schedule: [clpr-service:native/hcn]   # one endpoint is Hiero on PR-type plans; any pair of endpoints could run it
tags: [class:happy, usecase:clpr/one-way-messaging]
status: { lifecycle: implemented }
```

**Asserts.** Two messages, sent one after the other, each arrive with `MessageReceived`, and the count rises by two. `getMessage` at the old count holds the first payload, the next index holds the second, and `getLatestMessage()` returns the second. The wrong outcomes are the second overwriting the first, and the two stored in the other order.

**Rationale.** A receiver that keeps history depends on deliveries arriving in the order they were sent, and on each one being appended rather than replacing the last.

**Worked example.** Hiero → Besu. The sender on Hiero sends `one-way first <time>`, then `one-way second <time>` once the first has arrived. The receiver on Besu goes from n to n+2 messages. `getMessage(n)` is the first, `getMessage(n+1)` is the second, and `getLatestMessage()` is the second.

### OW3 — the reply is acknowledged without a handler

```yaml case
id: OW3
title: "one-way messaging ({source} -> {destination}): the reply is acknowledged although the sender has no onClprResponse"
roles:
  source:      { requires: [role:clpr/endpoint, clpr-service:solidity, interface:evm] }   # reads the outbound queue depth from the EVM ClprService
  destination: { requires: [role:clpr/endpoint, interface:evm] }
schedule: [clpr-service:native/hcn]   # one endpoint is Hiero on PR-type plans; any EVM ClprService source could run it
tags: [class:happy, usecase:clpr/one-way-messaging]
status:
  lifecycle: implemented
  gaps:
    - { summary: "the check passes once the queue depth falls back to its pre-send value; if an earlier message on the connection is still awaiting its reply, that can be the earlier message's acknowledgement rather than this one's" }
```

**Asserts.** The source's `getQueueDepth(connectionId)` is read before the send. The message is delivered: `MessageReceived` on the destination, and the count rises by one. The source's queue depth then falls back to at most its pre-send value. A message leaves the outbound queue only once its reply has been processed, so this shows the reply was accepted. The wrong outcome is a depth that stays raised, meaning the source's service is holding the message because the sender couldn't take the reply.

**Rationale.** A one-way sender has no `onClprResponse`. The reply CLPR sends back must still be processed and the message retired. Otherwise every one-way message would hold a queue slot forever, and the connection would fill.

**Worked example.** Besu → Hiero. The queue depth on Besu reads d. The sender sends `one-way ack <time>`, the receiver on Hiero stores it, and Besu's queue depth returns to d or below.

### OW4 — empty return bytes and the view guards

```yaml case
id: OW4
title: "one-way messaging (on {destination}): onClprMessage returns empty bytes; view guards revert with their errors"
roles:
  destination: { requires: [role:clpr/endpoint, clpr-service:solidity, interface:evm] }   # eth_call to onClprMessage made as the ClprService
routes: []                                   # nothing is sent: an eth_call and two views
distinct: []
varies: [destination.vm]
varyReason: "Checks the receiver contract on the destination by eth_call and views; no CLPR message is sent"
tags: [class:reject-sync, usecase:clpr/one-way-messaging]
status: { lifecycle: implemented }
```

**Asserts.** On a newly deployed receiver, which has stored nothing: an eth_call to its `onClprMessage(connectionId, sender, data)`, made as the `ClprService`, returns empty bytes; `getMessage(messageCount)` reverts with `IndexOutOfBounds`; and `getLatestMessage()` reverts with `NoMessages`.

**Rationale.** The reply a one-way receiver returns is empty by design: the use case carries nothing back. The views must refuse an index past the end and an empty history with their named errors, not return a zeroed entry that reads as a real message.

**Worked example.** On Besu, a newly deployed receiver: an eth_call from the `ClprService`'s address to `onClprMessage` with a channel ID, an empty sender and `one-way probe` returns `0x`. The receiver has stored nothing, so `getMessage(0)` reverts `IndexOutOfBounds`, and `getLatestMessage()` reverts `NoMessages`.
