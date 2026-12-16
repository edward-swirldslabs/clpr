---
area: clpr/pingpong
owner: unassigned
defaults:
  roles:
    source:      { requires: [role:clpr/endpoint] }
    destination: { requires: [role:clpr/endpoint] }
  routes:
    - { name: out,  from: source,      to: destination }   # the message
    - { name: back, from: destination, to: source }        # its reply
  distinct: [[source, destination]]
---
# CLPR ping-pong round trips — test specification

## Description

A ping-pong is the base CLPR round trip. An application on the source sends a message through its ledger's CLPR service, the destination's service delivers it to the target application's `onClprMessage`, and the bytes that call returns travel back as the reply, which the source's service hands to the sender's `onClprResponse` with status SUCCESS. This area covers that round trip on every direct pair, in both directions, plus two traffic shapes on one channel: messages sent both ways at once, and several messages one after another.

A message whose reply is never read is one-way messaging, in [`../apps/one-way-messaging.md`](../apps/one-way-messaging.md). Round trips on two channels of one service at once are in [`parallel.md`](parallel.md), and a round trip that carries a manifest update is in [`endpoint-manifest.md`](endpoint-manifest.md).

Out of scope: building and proving bundles, which `core/endpoint/`'s tests cover; the EVM `ClprService`'s queueing, dispatch and reply handling, which `ledgers/evm/`' Foundry tests cover in process; and Hiero's native CLPR service, which `hiero-consensus-node`'s tests cover. The cases here assert the end-to-end consequence across two real ledgers and their relays.

## Design

- **Roles.** A source and a destination, each a CLPR endpoint, on the direct channel between them. The message travels source → destination and its reply destination → source, so a round trip exercises both directions' prover and verifier. Every case runs on every direct pair the run provides, in both directions.
- **Applications.** Each endpoint runs an application of its own kind. On an endpoint with the Solidity `ClprService`, the application is armed with a reply payload (`setResponse`) before a message arrives, and records every `onClprMessage` and `onClprResponse` call it receives. On Hiero, the application echoes the payload it receives, so the reply carries the message back; it sends through Hiero's CLPR system contract and emits `MessageReceived` and `ResponseReceived`.
- **Isolation.** The applications are deployed for the run, one per endpoint of each pair, and nothing else sends to them or from them, so the cases share only the channel with other suites. Each case reads what its applications record after its own send: the calls past a count taken before it, or the events from the block after it. Its payloads are distinct per pair, direction, case and run.
- **What a pass proves.** The message reached the destination application on the right channel, and a reply with status SUCCESS and the expected payload reached the sender. A message that's lost, delivered to the wrong application, or answered with a failure status fails the case.
- **Verification.** The destination application's `onClprMessage` record (or its `MessageReceived` event) and the source application's `onClprResponse` record (or its `ResponseReceived` event): channel ID, reply status and reply payload.

## Cases

### PP1 — a round trip

```yaml case
id: PP1
title: "{source} -> {destination}: ping delivered to {destination}, pong returns to {source}"   # a test per direct pair and direction
tags: [class:happy, probe, usecase:clpr/bidirectional-messaging]
status: { lifecycle: implemented }
priority: P1
```

**Asserts.** The destination application receives the message on the channel, with the payload the source sent. The source application then receives the reply on the same channel, with status SUCCESS and the expected reply payload: the ping itself where the destination echoes it, the armed pong otherwise. Where the source's CLPR service is the Solidity `ClprService`, the send's receipt also holds its `MessageQueued`.

**Rationale.** The base guarantee of CLPR. Direction and pair are bindings of one case, not separate behaviors. The case keeps the default sensitivity (both legs' prover and verifier, both roles' VM and CLPR service, the topology), so it is the probe worth running on every channel a run can reach.

**Worked example.** besu1 → besu2. The besu2 application is armed to reply `PONG:<ping>`. The besu1 application sends `PING:besu1-besu2:PP1:<time>` to it through `sendMessage`, and the receipt holds besu1's `MessageQueued`. besu2's application records one more `onClprMessage` call, carrying the ping, and besu1's records one more `onClprResponse` call, with status SUCCESS and the pong. On hiero1 → besu1, hiero1's application sends the ping through Hiero's CLPR system contract, besu1's armed application records it, and hiero1's emits `ResponseReceived` with status SUCCESS and the pong. On besu1 → hiero1, hiero1's application emits `MessageReceived` with the ping and echoes it, so besu1's records the ping itself as the reply.

### PP2 — messages both ways at once

```yaml case
id: PP2
title: "bidirectional simultaneous messages"
tags: [class:happy, usecase:clpr/bidirectional-messaging]
status: { lifecycle: implemented }
```

**Asserts.** Both ledgers send a message to each other in the same moment, each with a payload of its own, after each has prepared the reply to the other's. Each sender receives a reply with status SUCCESS whose payload is the reply its peer prepared for its own message, not the other side's.

**Rationale.** A channel carries traffic in both directions at once, and each side's bundles then carry its own messages and the replies to the other side's. A relay or service that mixes up the two queues, or loses one direction while the other is busy, shows up here and not in a one-way round trip.

**Worked example.** besu1 → hiero1. besu1's application is armed to reply `PONG:<back>`; hiero1's echoes. In the same moment besu1's application sends `<out>` to hiero1's, and hiero1's sends `<back>` to besu1's. besu1's application records a reply with status SUCCESS and `<out>`, hiero1's echoed message, and hiero1's emits `ResponseReceived` with status SUCCESS and `PONG:<back>`.

### PP3 — several messages in a row

```yaml case
id: PP3
title: "multiple sequential messages from {source} to {destination}"
tags: [class:happy, usecase:clpr/bidirectional-messaging]
status: { lifecycle: implemented }
```

**Asserts.** Three messages are sent from the source one after another, each only once the previous one's reply has arrived. Each gets a reply with status SUCCESS and its own payload.

**Rationale.** A channel's second and third messages advance message IDs and running hashes that the first one only initializes. A service or relay that handles the first message but not the next ones on the same channel fails here.

**Worked example.** besu1 → hiero1. besu1's application sends a ping to hiero1's and waits for a reply with status SUCCESS that echoes it, then does the same twice more on the same channel, each time with a new ping.
