---
area: clpr/bundle-adversarial
owner: unassigned
defaults:
  roles:
    source:      { requires: [role:clpr/endpoint, clpr-service:solidity, interface:evm] }   # its application is deployed and driven over JSON-RPC, and its channels read through its EVM ClprService's getChannel
    destination: { requires: [role:clpr/endpoint, clpr-service:solidity, interface:evm] }   # bundles are submitted to an EVM ClprService's submitBundle
  routes:
    - { name: out,  from: source,      to: destination }   # the message, and the captured bundle that carried it
    - { name: back, from: destination, to: source }        # the reply
  distinct: [[source, destination]]
  # the pair's two dedicated channels: the bundle is captured on adversarial, and AD5 submits it under adversarial-2.
  # env:local: the cases assert both channels' delivery state exactly, which other traffic would move
  requires: [channel:adversarial, channel:adversarial-2, env:local]
---
# CLPR adversarial bundles — test specification

## Description

`submitBundle` is permissionless: anyone can submit a proof to a destination's `ClprService`, not only the relay. The `AD` cases submit bundles a relay never would and check that the destination refuses each one with a named error and changes nothing. The bundles are a verbatim replay (`AD1`), the same replay from another account (`AD2`), proof bytes with single bits flipped (`AD3`), truncated and padded proofs (`AD4`), and a valid proof submitted under another channel's ID (`AD5`). `AD6` then checks that the channel still carries a fresh round trip.

The cases run between two ledgers whose CLPR service is the Solidity `ClprService`, wherever a pair has both dedicated channels, `adversarial` and `adversarial-2`, wired. Between two ledgers of the same kind, such as two Besu networks, both directions exercise the same code, so one of them runs.

A relay that stops and resumes is in [`relay-outage.md`](relay-outage.md). A backlog larger than one bundle is in [`bundle-prefix-backlog.md`](bundle-prefix-backlog.md).

Out of scope: the proof formats and the verifiers' decoding, which `ledgers/evm/`' Foundry tests cover in process, error by error; and how a relay builds and submits bundles, which `core/endpoint/`'s tests cover. The cases here take a proof the relay really submitted on a live chain and check what the deployed service does with it, altered or not.

## Design

- **Roles.** A source and a destination whose `ClprService` is the Solidity one on both sides, reached through their EVM interfaces: the cases call the destination's `submitBundle` directly, and read each ledger's channels through its `getChannel`. Every hostile submission is checked by the destination's verifier for the `out` leg, so the proof type it alters is the source's: a QBFT proof between two Besu networks. The verification errors `AD3`, `AD4` and `AD5` allow are that verifier's, with the `ClprService`'s own around it: `QbftHeaderModeVerifier`'s for a QBFT proof checked on a Solidity endpoint.
- **Applications.** Each side hosts an application deployed for the run, which records every message and reply it receives. The source's application sends the messages, and the destination's answers each one with the reply it was set to give. No other suite sends to them or from them.
- **The captured bundle.** Before the cases run, one message goes from the source's application to the destination's on the `adversarial` channel. It must be dispatched with status SUCCESS and answered with SUCCESS and the expected reply. The relay's `submitBundle` transaction that carried it is read back from the destination chain. That transaction is the one that emitted the message's `MessageDispatched`, and its proof bytes are what every case replays or alters.
- **Isolation.** Two dedicated channels between the same pair: `adversarial`, the one the bundle was captured on, and `adversarial-2`, used only by `AD5`. Each case submits from a fresh account of its own, funded for its gas, never the relay. The cases run in order, and `AD6` runs last.
- **What a pass proves.** Every hostile submission reverts with a name from the case's allowed set, and leaves both channels exactly as they were: the destination application's delivery count and the source application's reply count on the channel, each ledger's channel status from `getChannel` (ACTIVE) and each ledger's `receivedMessageId`. A revert with a name outside the set fails the case, even though the call was refused, because it means the refusal came from somewhere other than the check under test.
- **Verification.** Revert names decoded from the service's and verifier's errors. When a mined revert carries no data, the call is replayed at its block to name it. The state is read before and after each submission and compared field by field. `AD2` also reads the submitter's balance and its `pendingWithdrawals` credit.

## Cases

### AD1 — a verbatim replay

```yaml case
id: AD1
title: "rejects a verbatim replay without another delivery"
routes: [ { name: out, from: source, to: destination } ]   # the replayed bundle's leg; nothing travels back
tags: [class:replay]
status: { lifecycle: implemented }
```

**Asserts.** Submitting the captured proof bytes again, unchanged, to the destination's `submitBundle` on the same channel reverts with `ClprReplayDetected` or `NoProgress`. The channel's delivery state is unchanged on both ledgers, and both stay ACTIVE.

**Rationale.** Every bundle the relay submits is public calldata, so anyone can resubmit it. A destination that accepted it twice would deliver its messages twice.

**Worked example.** Besu → Besu2. The bundle that delivered the baseline message is resubmitted from a fresh account. Besu2's service reverts, for example with `NoProgress`. Besu2's application records no new delivery, Besu's no new reply, and both channels are ACTIVE with their `receivedMessageId` unmoved.

### AD2 — replay from another account

```yaml case
id: AD2
title: "replay rejection is independent of the submitting account"
roles:
  source:      { requires: [role:clpr/endpoint, clpr-service:solidity, interface:evm] }
  destination: { requires: [role:clpr/endpoint, clpr-service:solidity, interface:evm, fee:native] }   # asserts the submitter's native-gas balance delta
routes: [ { name: out, from: source, to: destination } ]
tags: [class:replay]
status: { lifecycle: implemented }
```

**Asserts.** The same replay, from a second fresh account, reverts with `ClprReplayDetected` or `NoProgress` and changes the channel's delivery state on neither ledger. The reverted transaction is mined. The account's balance falls by exactly its gas (gas used × gas price) and nothing more, and its `pendingWithdrawals` credit is unchanged, so the replayer is paid no reward, directly or deferred.

**Rationale.** Replay protection must not depend on who submits. If a new submitter were treated as a new relay, it could replay for a reward. The balance check also shows that a refused bundle costs the submitter its gas and earns nothing.

**Worked example.** A fresh account of the case's own, not the one `AD1` replayed from, submits the captured proof to Besu2's service. The transaction is mined and reverts with `NoProgress`. The account's balance is down by exactly the transaction's gas used × gas price, and its `pendingWithdrawals` is what it was.

### AD3 — tampered proof bytes

```yaml case
id: AD3
title: "rejects proof bytes tampered at three spread offsets"
routes: [ { name: out, from: source, to: destination } ]   # the altered proof is checked by this leg's verifier
tags: [class:reject-sync]
status: { lifecycle: implemented }
priority: P1
```

**Asserts.** Three altered copies of the captured proof each flip the low bit of one byte, at a quarter, half and three quarters of its length. Each revert carries one of the verification errors: a header, seal, storage-proof, RLP or Merkle-Patricia decoding error, or a running-hash, manifest or configuration mismatch. A replay or progress error doesn't count, because the altered bytes must fail verification before any replay check sees them. The channel's delivery state is unchanged on both ledgers after each attempt.

**Rationale.** The verifier is what makes a bundle trustworthy. One flipped bit anywhere in a proof must make it fail, and fail as a verification error. Where the flip lands depends on the layout of the proof captured in that run, so every run probes different bytes. The case is specific to the verifier: bound to another pair of networks, it exercises that pair's verifier instead of the QBFT one.

**Worked example.** Besu → Besu2. The captured QBFT proof is altered at three offsets, and each copy is submitted to Besu2's service from the fresh account. Each reverts with a named verification error, for example `MPTInvalidHashRef`, and Besu2's deliveries, Besu's replies, both statuses and both cursors are what they were before.

### AD4 — truncated and padded proofs

```yaml case
id: AD4
title: "rejects truncated and padded proof encodings cleanly"
routes: [ { name: out, from: source, to: destination } ]
tags: [class:reject-sync]
status: { lifecycle: implemented }
priority: P1
```

**Asserts.** Four malformed proofs are each refused: the first byte only, the first half, all but the last byte, and the whole proof followed by four bytes of `0xdeadbeef`. Each revert carries a named error: a verification error, a replay or progress error, or a size or version error (`BundleTooLarge`, `ClprPayloadTooLarge`, `ClprProtocolVersionMismatch`, `TooManyMessages`). The channel's delivery state is unchanged on both ledgers after each attempt.

**Rationale.** A decoder reading attacker-controlled bytes must check lengths before it indexes. A truncated or padded encoding must be refused with a named error, not with an arithmetic or out-of-bounds panic, and must not be read as a shorter valid proof. Trailing bytes after a valid proof must not be ignored either. Like `AD3`, the case is specific to the verifier.

**Worked example.** Besu → Besu2. The four variants of the captured proof are submitted to Besu2's service in turn. Each reverts with a named error, for example `RLPInvalidEncoding` for a truncation. Besu2's deliveries, Besu's replies, both statuses and both cursors are unchanged after every attempt.

### AD5 — a valid proof under another channel

```yaml case
id: AD5
title: "binds a valid bundle to its connection id"
routes: [ { name: out, from: source, to: destination } ]
tags: [class:reject-sync]
status: { lifecycle: implemented }
```

**Asserts.** The captured proof, unchanged, submitted under `adversarial-2`'s ID reverts with a verification error. Neither channel's delivery state changes: the applications' delivery and reply counts on each channel, and each channel's status (ACTIVE) and `receivedMessageId` on both ledgers.

**Rationale.** A proof must be bound to the channel it was produced for. Otherwise a valid bundle for one channel could deliver its messages on another between the same two ledgers, under that channel's connector.

**Worked example.** The proof captured on Besu → Besu2's `adversarial` channel is submitted to Besu2's service with `adversarial-2`'s ID. It reverts, for example with `SlotNotProven`, and both channels' state on both ledgers is unchanged.

### AD6 — a fresh round trip afterwards

```yaml case
id: AD6
title: "delivers a fresh round trip after adversarial submissions"
tags: [class:happy]
status: { lifecycle: implemented }
```

**Asserts.** After every hostile submission, a new message on the captured channel is delivered and answered. The destination's delivery count, the source's reply count and the destination's `receivedMessageId` each rise by exactly one. Both channels are ACTIVE. The reply carries the new message's ID, status SUCCESS and the expected reply data.

**Rationale.** Refusing a hostile bundle must not wedge the channel: no cursor moved, no state was poisoned, and the relay can still deliver the next real bundle. Without this case, a destination that refused everything after the first attack would pass the others.

**Worked example.** Besu → Besu2. Besu2's application is set to answer `PONG:adversarial:recovery:<run>`, and Besu sends `PING:adversarial:recovery:<run>`. Besu2 records the ping, Besu records a SUCCESS reply with the pong for that message ID, and each count and Besu2's `receivedMessageId` are up by one.
