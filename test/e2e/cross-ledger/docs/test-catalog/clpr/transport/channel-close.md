---
area: clpr/channel-close
owner: unassigned
defaults:
  roles:
    closer: { requires: [role:clpr/endpoint] }   # the ledger the close is submitted on
    peer:   { requires: [role:clpr/endpoint] }
  routes:
    - { name: out,  from: closer, to: peer }     # the closer's status, and its queued messages
    - { name: back, from: peer,   to: closer }   # the peer's status, replies and acknowledgements
  distinct: [[closer, peer]]
  requires: [env:local]   # env:local: the cases close channels nothing has closed before
---
# CLPR channel close between an EVM ledger and Hiero — test specification

## Description

The `CC` cases close a channel between an EVM ledger and Hiero and follow its status on both ledgers, through ACTIVE, CLOSING, DRAINED and CLOSED. A close is submitted on one ledger. That ledger stops taking new messages, the peer learns of the close through the relay, every message already queued on either side is still delivered and answered, and the peer follows the closer to CLOSED. A closed channel then refuses sends, and a second close, on both ledgers.

The cases close from each side: from Hiero with the channel idle (`CC1`), and from the EVM ledger with a message in flight each way (`CC2`). `CC3` checks each closed channel. Closing a connection between two EVM ledgers is in [`lifecycle.md`](lifecycle.md). Those cases close from one side with one message queued one way. The two areas stay separate cases: they run on different pairs, with different stimuli and assertions.

Out of scope: the status state machine inside each implementation, which `ledgers/evm/`' Foundry tests and `hiero-consensus-node`'s tests cover; the relay's handling of a closing channel, which `core/endpoint/`'s tests cover; and PAUSED, which both ledgers enter only when a proven bundle breaks response ordering, something no public call can cause.

## Design

- **Roles.** The closer is the ledger the close is submitted on, and the peer is the other one: Besu and Hiero, served by one relay. On Besu a close is `ClprService.deleteChannel`, called by the service's owner. On Hiero it is the privileged `ClprDeleteChannel` transaction, which only the treasury or a system admin may submit.
- **Isolation.** A closed channel can't be reopened, so each close uses a channel of its own, which no other area uses: `close-from-hiero` is closed from Hiero, `close-from-besu` from Besu, and the cases run only where the pair wires them. The cases run in order and build on each other: `CC3` runs for each closer, on the channel that closer closed in `CC1` or `CC2`. A second run needs fresh channels.
- **Applications.** The cases deploy an application of their own on each side of each channel. Hiero's echoes the payload it receives as its reply. Besu's is armed with a reply payload (`setResponse`) before a message arrives, and records every `onClprMessage` and `onClprResponse` call.
- **Statuses.** Besu emits `ChannelStatusChanged` for every hop, and `getChannel` reads its current state. Hiero has no channel query, so its statuses and message cursors are read from the channel's state changes in its block stream. One Hiero transaction can move a channel more than one hop, so a Hiero status sequence may skip one (CLOSING → DRAINED is a single write when nothing is unacknowledged), but it may never move backwards.
- **What a pass proves.** A close from either side reaches the peer, which follows it to CLOSED, without losing a message queued before it, and a closed channel takes no new traffic and no second close.
- **Verification.** `ChannelStatusChanged` and `getChannel` on Besu; the channel's state changes in Hiero's block stream; what the applications on each side record (Hiero's `MessageReceived` and `ResponseReceived`, Besu's `onClprMessage` and `onClprResponse` calls); the close transaction's response code on Hiero; revert names on Besu; and the status of a failed Hiero send.

## Cases

### CC1 — close from Hiero

```yaml case
id: CC1
title: "close from Hiero: Hiero leaves ACTIVE and Besu follows to CLOSED"
roles:
  closer: { requires: [role:clpr/endpoint, clpr-service:native/hcn, interface:hapi] }   # ClprDeleteChannel; statuses from its block stream
  peer:   { requires: [role:clpr/endpoint, clpr-service:solidity, interface:evm] }             # ChannelStatusChanged, getChannel
requires: [env:local, channel:close-from-hiero]
tags: [class:happy]
status: { lifecycle: implemented }
```

**Asserts.** `ClprDeleteChannel` for the channel returns SUCCESS. Hiero's first status after ACTIVE is CLOSING, or DRAINED when nothing was unacknowledged. Besu reaches CLOSED, and its `ChannelStatusChanged` events for the channel are exactly CLOSING, DRAINED, CLOSED. Hiero's statuses only move forward.

**Rationale.** Hiero's native service and the EVM service implement the close independently, and a close from Hiero reaches Besu only as Hiero's status in a proven bundle. Besu must take every hop in order, not jump to CLOSED or stop short of it.

**Worked example.** The treasury submits `ClprDeleteChannel` for the idle channel, and it returns SUCCESS. Hiero's block stream shows the channel move from ACTIVE to DRAINED. Besu emits `ChannelStatusChanged` with CLOSING, then DRAINED, then CLOSED.

### CC2 — close from Besu with a message in flight each way

```yaml case
id: CC2
title: "close from Besu with a message in flight each way: both are answered, Hiero closes, Besu drains"
roles:
  closer: { requires: [role:clpr/endpoint, clpr-service:solidity, interface:evm] }                    # deleteChannel, ChannelStatusChanged
  peer:   { requires: [role:clpr/endpoint, clpr-service:native/hcn, interface:hapi, interface:evm] }   # statuses from its block stream; its application sends
requires: [env:local, channel:close-from-besu]
tags: [class:happy]
status:
  lifecycle: implemented
  gaps:
    - { summary: "nothing checks that the two messages were still undelivered when the close landed: a relay that delivers them first turns the case into two round trips followed by a close" }
```

**Asserts.** One message is sent each way on the channel, and then Besu's owner calls `deleteChannel`. The first `ChannelStatusChanged` in the close's receipt is CLOSING. Each message is delivered on the channel with its own payload, and each sender gets a reply on the channel with status SUCCESS and the payload its peer's application replies with. Hiero reaches CLOSED, and its statuses only move forward. Besu reaches DRAINED or CLOSED, and its first two `ChannelStatusChanged` events are CLOSING and DRAINED.

**Rationale.** A close must drain what is already queued, in both directions: the closer's own outbound message, and the peer's message to the closer, which arrives after the closer has stopped taking new sends. Both replies must still come back.

**Worked example.** Besu's application is armed to reply `PONG:<back>`. Besu's application sends `close-in-flight out:<binding>:<time>` to Hiero's, Hiero's sends `close-in-flight back:<binding>:<time>` to Besu's, and Besu's owner then calls `deleteChannel`, whose receipt starts with CLOSING. Hiero's application emits `MessageReceived` with the out payload, and Besu's records an `onClprMessage` call with the back payload. Besu's records an `onClprResponse` call with status SUCCESS and the out payload, which Hiero's application echoed, and Hiero's emits `ResponseReceived` with status SUCCESS and `PONG:<back>`. Hiero's block stream shows the channel reach CLOSED, and Besu emits CLOSING, then DRAINED.

### CC3 — a closed channel refuses sends and a second close

```yaml case
id: CC3
title: "the channel {closer} closed rejects sends on both ledgers and a second close on {peer}"   # a test per closer
routes: []                                   # every rejection is synchronous, on the ledger it is submitted to
# Each binding checks the channel its closer closed, close-from-hiero or close-from-besu: the pair wires both.
# interface:hapi: a Hiero peer's second close is a ClprDeleteChannel over HAPI. A role's requirements can't be
# conditional on its service, so it is declared on the binding, which holds it on whichever side is Hiero.
requires: [env:local, channel:close-from-hiero, channel:close-from-besu, interface:hapi]
buildsOn: [CC1, CC2]                         # the close its binding's closer makes: CC1 from Hiero, CC2 from Besu
tags: [class:reject-sync]
status: { lifecycle: implemented }
```

**Asserts.** On the channel the closer closed, both ledgers refuse a send, whichever of them closed it: Besu's `sendMessage` reverts with `ClprInvalidChannelStatus`, and a send from Hiero's application fails. A second close is refused on the peer, which followed the closer to CLOSED: Besu's `deleteChannel` on the channel Hiero closed reverts with `ClprInvalidChannelStatus`, and `ClprDeleteChannel` on the channel Besu closed returns `CLPR_INVALID_CHANNEL_STATUS`.

**Rationale.** After a close, neither ledger may queue anything on the channel, whichever side closed it, and a second close must be refused rather than reopen or reset the channel's state.

**Worked example.** Closer Hiero, after `CC1`: on the channel Hiero closed, Besu's `sendMessage` reverts with `ClprInvalidChannelStatus`, a send from Hiero's application fails, and Besu's `deleteChannel` reverts with `ClprInvalidChannelStatus`. Closer Besu, after `CC2`: on the channel Besu closed, the same two sends are refused, and the treasury's `ClprDeleteChannel` returns `CLPR_INVALID_CHANNEL_STATUS`.
