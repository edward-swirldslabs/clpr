---
area: clpr/stress
owner: unassigned
defaults:
  roles:
    # proof:qbft: a Besu source, whose blocks are final at once; the deadlines and completion ratios assume it, and an Ethereum source's bundles wait for its finality
    source:      { requires: [role:clpr/endpoint, clpr-service:solidity, proof:qbft, interface:evm] }   # its application is deployed and driven over JSON-RPC, and each send's message ID read from its ClprService's MessageQueued
    destination: { requires: [role:clpr/endpoint, interface:evm] }                         # the application that answers is deployed over JSON-RPC
  routes:
    - { name: out,  from: source,      to: destination }   # the messages
    - { name: back, from: destination, to: source }        # the replies
  distinct: [[source, destination]]
  # One endpoint is Hiero: the cases are scheduled Besu → Hiero, the direction whose destination connector setup
  # funds for hundreds of deliveries. Nothing else in them depends on the destination's CLPR service.
  requires: [clpr-service:native/hcn]
---
# CLPR stress — test specification

## Description

The `ST` cases keep a channel busy for minutes and check that it keeps up. `ST1` sends for 60 seconds, `ST2` sends a fixed batch of 100 messages, and `ST3` sends for five minutes under backpressure. Each then checks how many of the sent messages were answered, and `ST3` also checks how many sends were refused. They measure sustained delivery, not a backlog: the number of messages in flight is held below the relay's bundle batch throughout.

A backlog larger than a whole bundle, built on purpose, is [`../adversarial/bundle-prefix-backlog.md`](../adversarial/bundle-prefix-backlog.md) (`BP1`).

Out of scope: the relay's throughput limits and batching policy, which `core/endpoint/`'s own load tests would cover; and gas and fee accounting per message, which `ledgers/evm/`' Foundry tests cover in process. The cases here only check that a busy channel delivers and answers what it accepts.

## Design

- **Roles.** A Besu source, whose blocks are final at once and whose `ClprService` is the Solidity one, and a Hiero destination: the Besu → Hiero direction of the pair's `main` channel, which the round-trip cases share. Each side hosts a ping-pong application deployed for the run: the source's application sends through its `ClprService`, and the destination's echoes each message as its reply, so every message has a real application to answer.
- **Backpressure.** At most 6 messages are in flight at once: queued at the source with no reply yet. Each case sends from a fresh account of its own, as many at once as the window has room for, on consecutive nonces. When the window is full, the sender polls for replies every second and waits instead of sending. This holds the queue below the relay's batch of about 10 messages, so no backlog forms.
- **Funding.** Every delivered message is charged to the channel's connector's prepaid execution balance on the destination, and these cases deliver hundreds. The connector is funded for that. A `ClprConnectorNotFound` in the middle of a run means it ran dry and was slashed, not that the channel failed.
- **Isolation.** Replies are counted from the run's first message ID up, by the source application's `ResponseReceived` events on the channel. Message IDs rise monotonically per channel, so replies to earlier traffic don't count.
- **What a pass proves.** The channel keeps delivering and answering at the rate the window allows, for the whole duration, without refusing sends. The cases assert completion ratios, not a throughput or latency figure; the rates and latency percentiles are reported only.
- **Verification.** The `MessageQueued` ID of each accepted send, the decoded revert of each refused one, and the replies counted per run. While a case waits for replies, a hard rejection in the relay's logs fails it at once.

## Cases

### ST1 — sixty seconds of sends

```yaml case
id: ST1
title: "throughput: sustained send rate for 60 seconds"
tags: [class:stress, slow]
status:
  lifecycle: implemented
  gaps:
    - { summary: "no send rate or throughput is asserted: the rate is only logged, and the case passes on any positive number of sends with more than half of them answered" }
```

**Asserts.** For 60 seconds, the source sends whenever the window has room. Within 120 s after the last send, more than half of the accepted messages have replies, and at least one message was accepted.

**Rationale.** The cheapest of the three. It shows that the channel moves a minute's worth of traffic and that the replies keep up with it, rather than drifting further behind.

**Worked example.** Besu → Hiero for 60 s, with at most 6 messages in flight. Say Besu accepts 70 messages. Within 120 s, more than 35 of them have replies on Besu.

### ST2 — a batch of one hundred

```yaml case
id: ST2
title: "burst: send messages rapidly"
tags: [class:stress, slow]
status:
  lifecycle: implemented
  gaps:
    - { summary: "not a burst: at most 6 messages are ever in flight, below the relay's bundle batch, so the 100 messages go out paced by the replies and never form a backlog; BP1 builds one larger than a bundle" }
```

**Asserts.** The source attempts exactly 100 sends, as fast as the window allows. All 100 are accepted, and within 300 s every one has a reply.

**Rationale.** Unlike `ST1` and `ST3`, it allows no loss: a fixed number of messages, every one accepted and every one answered. A shortfall in accepted sends usually means the connector's balance ran out partway.

**Worked example.** Besu → Hiero. Besu sends 100 pings, never more than 6 unanswered at once. All 100 are queued, and within 300 s all 100 replies have arrived on Besu.

### ST3 — five minutes under backpressure

```yaml case
id: ST3
title: "sustained load: 5 minutes under backpressure"
tags: [class:stress, slow]
status: { lifecycle: implemented }
```

**Asserts.** For 300 seconds, the source sends whenever the window has room. Fewer than 1% of the attempted sends are refused, at least one is accepted, and within 120 s after the last send more than 95% of the accepted messages have replies.

**Rationale.** A long run shows what a short one hides: a connector balance that drains, a relay that slowly falls behind, or sends that start being refused. The case pairs each send's time with its reply's block time to report latency percentiles.

**Worked example.** Besu → Hiero for five minutes, with at most 6 messages in flight. Say Besu attempts 300 sends and accepts all of them: the refusal rate is 0%. Within 120 s, more than 285 have replies.
