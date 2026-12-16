---
area: clpr/parallel
owner: unassigned
defaults:
  roles:
    source:      { requires: [role:clpr/endpoint] }
    destination: { requires: [role:clpr/endpoint] }
  routes:
    - { name: out,  from: source,      to: destination }   # the two messages
    - { name: back, from: destination, to: source }        # their replies
  distinct: [[source, destination]]
  requires: [channel:parallel]   # the second channel, wired next to the pair's main
---
# CLPR parallel connections — test specification

## Description

One CLPR service hosts many connections at once, and its relays must keep them apart. The `PC` case runs a ping-pong on two connections between the same two services at the same time and checks that each message is delivered on its own connection, to its own application, and that each reply comes back to its own sender.

A single round trip is in [`pingpong.md`](pingpong.md).

Out of scope: how the relay routes bundles by connection ID, which `core/endpoint/`'s tests cover against a stub peer; and the per-connection queues inside `ClprService`, which `ledgers/evm/`' Foundry tests cover in process. The case here asserts that two real connections don't leak into each other across two ledgers and their relays.

## Design

- **Roles.** A source and a destination, each a CLPR endpoint, with two connections between the same two services: the pair's `main` and its `parallel` channel, which only a pair that wires it has. Each connection has a connector of its own, and the case deploys an application of its own on both sides of each. The case runs on Besu ↔ Besu2, over two relays. Its two directions are equivalent, so it runs once, from Besu to Besu2.
- **Concurrency.** Both destination applications are armed with a reply first, then both pings are sent back to back, so both connections normally have a message in flight at the same time. Only then does the case wait for deliveries and replies, on both connections at once.
- **Isolation.** Each connection uses a payload of its own, sent to an application of its own that no other suite sends to or from, so a message routed to the wrong connection can't satisfy another connection's checks. Each application is read for the first call it records after the send.
- **What a pass proves.** With two connections busy at once, neither message is lost, delivered on the other connection, or delivered to the other connection's application, and each reply returns to its own sender with SUCCESS.
- **Verification.** Each destination application's `onClprMessage` record (channel ID and payload) and each source application's `onClprResponse` record (channel ID, status and payload).

## Cases

### PC1 — two connections at once, no cross-talk

```yaml case
id: PC1
title: "{source} -> {destination}: delivers ping-pong on two concurrent connections (same service) with no cross-talk"   # a test per direction
tags: [class:happy]
status: { lifecycle: implemented }
```

**Asserts.** On each of the two connections, the destination application records one more `onClprMessage` call, carrying that connection's payload and that connection's channel ID. The source application on that connection then records one more `onClprResponse` call, on that connection's channel ID, with status SUCCESS and that connection's reply payload.

**Rationale.** A service with several connections is the normal case once a ledger talks to more than one peer or application. The relay must route every message and every reply by its connection, and a stub peer can't show that a message on one connection never lands on another's application.

**Worked example.** Besu → Besu2. Besu's two applications send `PING:besu1-besu2:main:<time>` and `PING:besu1-besu2:parallel:<time>`, one per connection, back to back, without waiting for either to be delivered. Besu2's two applications, armed beforehand, reply `PONG:<ping>` to their own. Each of Besu2's applications records its own ping on its own channel ID, and each of Besu's records its own pong on its own channel ID, with status SUCCESS.
