---
area: clpr/eth-sync-committee
owner: unassigned
defaults:
  roles:
    source:      { requires: [role:clpr/endpoint, proof:ethereum, interface:beacon] }   # its state is proven by its beacon chain's sync committees, read through its Beacon Node API
    destination: { requires: [role:clpr/endpoint] }                   # holds the trust anchor of the source's committees for the channel
  routes:
    - { name: out,  from: source,      to: destination }   # the message, proven by a sync-committee signature
    - { name: back, from: destination, to: source }        # its reply
  distinct: [[source, destination]]
---
# CLPR Ethereum sync-committee proofs — test specification

## Description

An Ethereum endpoint's state reaches its peer through a light-client proof: a beacon header signed by the chain's sync committee, a finality branch to a finalized header, and Merkle proofs down to the CLPR service's storage. The peer's verifier trusts the committees of two consecutive sync-committee periods, which it holds as the channel's trust anchor, and a bundle signed by a later committee carries the rotations that prove each committee after them. This area covers what the [ping-pong round trips](../transport/pingpong.md) leave to chance: a delivery after the committee window has moved on, a catch-up across several periods after the channel's relays were down, and a delivery whose signature lacks some of the committee.

Out of scope: the light-client proof's encoding and each check of the verifiers, which `core/endpoint/`'s, `ledgers/evm/`' and the Hiero verifier's own tests cover, and the Ethereum hard forks that change the signing domain or the proof's generalized indices.

## Design

- **Roles.** The source is an Ethereum endpoint, whose messages the destination accepts on the strength of its sync committees; the destination is any endpoint it has a direct channel with. A round trip also carries the reply back, so the reverse leg runs too, but the cases assert only on the source's proofs.
- **Applications.** The pair's ping-pong applications, as in [`pingpong.md`](../transport/pingpong.md): the destination's replies with the expected payload, and each case waits for that reply.
- **Periods.** The cases read the source's beacon API for the sync-committee period of its finalized checkpoint and for the participation bits of its newest sync aggregate, and the destination's channel for the trust anchor id it holds: the period of its first trusted committee, as eight big-endian bytes. The destination reads it from the channel the Solidity `ClprService` returns from `getChannel`, or from the channel Hiero writes to its state.
- **Isolation.** Each case sends from the pair's own applications, which nothing else on the channel uses, and waits for its own replies. `SC2` stops every relay that carries the channel, so it runs alone.
- **What a pass proves.** The destination keeps accepting the source's proofs after the committee that signs them has moved past the window it first trusted, also when one bundle has to prove several committees in a row, and when some of the committee did not sign. A destination that stops at its first window, rejects a multi-period catch-up, or rejects a signature with non-signers fails the cases.

## Cases

### SC1 — a delivery after the committee window moved on

```yaml case
id: SC1
title: "{source} -> {destination}: a message signed by a committee past {destination}'s trusted window is delivered, and the window advances"
tags: [class:happy, slow]
status: { lifecycle: implemented }
priority: P1
```

**Asserts.** A round trip delivers, and the destination then holds a trust anchor of some period `P`. Once the source's finalized checkpoint is two periods past `P`, outside the window `P`, `P + 1` the destination trusts, a second round trip delivers its message and returns its reply with status SUCCESS, and the destination then holds a trust anchor of a later period than `P`.

**Rationale.** A sync committee serves one period, so a destination that never rotates its trust anchor stops accepting the source's proofs within two periods of the channel opening. Ping-pong round trips run within minutes of each other, and rarely cross that boundary.

**Worked example.** eth1 → hiero1, with 64-slot periods of 2-second slots. The first ping is delivered and hiero1's channel holds the trust anchor id of period 5. The test waits until eth1's finalized checkpoint is in period 7, then sends a second ping, which hiero1 delivers. Its bundle carries one rotation, signed by the committee of period 6 over the committee of period 7, and hiero1's channel then holds the trust anchor id of period 6.

### SC2 — a catch-up across several periods after a relay outage

```yaml case
id: SC2
title: "{source} -> {destination}: a message sent while the channel's relays are down is delivered after they return, rotating {destination}'s trust anchor at least two periods"
requires: [harness:relay-outage]
tags: [class:fault, slow]
status: { lifecycle: implemented }
priority: P1
```

**Asserts.** A round trip delivers, and the destination then holds a trust anchor of some period `P`. With every relay that carries the channel stopped, the source sends a message, and the relays stay stopped until the source's finalized checkpoint is three periods past `P`. Once they are back, the message is delivered and its reply returns with status SUCCESS, and the destination then holds a trust anchor of period `P + 2` or later.

**Rationale.** A relay that was down, or a channel with no traffic, leaves the destination's window several periods behind. The bundle that catches it up must prove each committee from the window to the present in turn, each signed by the one before it, and the destination must accept them all at once.

**Worked example.** eth1 → hiero1. The first ping is delivered and hiero1 holds the trust anchor id of period 5. The relay of the channel is scaled to zero, eth1's application sends a second ping, and the test waits until eth1's finalized checkpoint is in period 8. The relay comes back and builds a bundle with the rotations to periods 7 and 8, signed by the committees of periods 6 and 7. hiero1 delivers the ping, its reply returns, and hiero1 holds the trust anchor id of period 7.

### SC3 — a signature without the whole committee

```yaml case
id: SC3
title: "{source} -> {destination}: a message proven by a sync aggregate that lacks some of the committee is delivered"
tags: [class:happy, probe]
status: { lifecycle: implemented }
priority: P1
```

**Asserts.** Before the send and after the reply, the source's newest sync aggregate has fewer participants than the committee has members, and at least two thirds of them. The message is delivered and its reply returns with status SUCCESS.

**Rationale.** A verifier checks a sync aggregate against the committee's aggregate key minus the keys of the members that did not sign, each proven a member of the committee. A chain where every member always signs never exercises that path, and real networks always have absent validators. Members that are offline never sign, so every aggregate of the periods the two reads fall in, which hold the bundle's signature, lacks them too.

**Worked example.** eth1 → hiero1, where 8 of eth1's 64 validators are offline. The newest sync aggregate has 28 of 32 bits set. eth1's application sends a ping, which hiero1 delivers, and the reply returns. The newest sync aggregate then still has 28 of 32 bits set.
