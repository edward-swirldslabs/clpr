---
area: clpr/cross-chain-governance
owner: unassigned
defaults:
  roles:
    source:      { requires: [role:clpr/endpoint, interface:evm] }   # where proposals are voted on: the proposer is a contract the case deploys and drives
    destination: { requires: [role:clpr/endpoint, interface:evm] }   # where they execute: so are the executor and the counter
  routes:
    - { name: out,  from: source,      to: destination }   # the dispatched proposal
    - { name: back, from: destination, to: source }        # its reply
  distinct: [[source, destination]]
---
# CLPR cross-chain governance — test specification

## Description

Cross-chain governance is the documented CLPR use case of deciding on one ledger and acting on another.

- `GovernanceProposer` on the source holds proposals: a target, call data and a description. It counts one vote per account (`vote`), and reverts `AlreadyVoted(voter, proposalId)` on a second vote.
- `dispatch(proposalId)` sends `abi.encode(target, callData, proposalId)` through `ClprService.sendMessage` and emits `ProposalDispatched`. It does this only when the proposal has at least `QUORUM` (2) for-votes and more for-votes than against-votes, and otherwise reverts `QuorumNotMet(proposalId)`. A proposal dispatches only once: a second dispatch reverts `AlreadyDispatched(proposalId)`.
- `GovernanceExecutor` on the destination runs `target.call(callData)` and emits `ProposalExecuted`, or reverts `ProposalExecutionFailed(proposalId, reason)` if the call fails.

This area covers a proposal that passes and executes exactly once, the proposer's vote and quorum guards, and a proposal whose call fails on the peer.

Out of scope: the transport itself. Delivery, replies, bundles and proofs belong to the transport areas, such as [`../transport/pingpong.md`](../transport/pingpong.md) and [`../failure/failure-cases.md`](../failure/failure-cases.md), and to the own tests of `ledgers/evm/`, `core/endpoint/` and the hiero-consensus-node repository. The demo applications' own logic is the demos', including who may propose and how votes are weighed beyond one per account.

## Design

- **Roles.** The source holds the proposals and the destination executes them, each with its contracts on its EVM. The cases run from either endpoint to the other, on the pair's main channel, and the target is a `GovernanceCounter` on the destination, whose `increment()` raises `count` by one. `GV2` never sends a message: it runs on a source with an EVM `ClprService` alone, with a proposer of its own that names no live channel, connector or executor.
- **Voters.** Votes count per `msg.sender`. The two for-votes come from the deployer and from a contract that casts its own vote, so the case needs no second funded key.
- **Replies.** `GovernanceProposer` implements `onClprResponse` and emits `ResponseObserved(messageId, status)` for every reply. This is an addition to the demo, so a case can read the reply's status at the source.
- **Isolation.** Each direction deploys its own proposer, executor and counter, and each case creates its own proposal. The counter is read at the start of a case and asserted as a delta.
- **What a pass proves.** A proposal acts on the peer only after quorum, and only once: the counter moves by exactly one, and the proposal can't be dispatched again. A call that fails on the peer changes nothing there, and is reported back as an application error.
- **Verification.** `ProposalCreated` and `ProposalDispatched` in the source receipts, and `proposals(id)` on the proposer: target, call data, `forVotes` and `dispatched`. `ProposalExecuted` on the destination, matched by proposal ID. `count()` on the counter. `ResponseObserved` at the source. The custom errors and their arguments, from static calls.

## Cases

### GV1 — a passed proposal executes on the peer, once

```yaml case
id: GV1
title: "cross-chain governance ({source} -> {destination}): a proposal that reaches quorum executes Counter.increment on the peer, once"
roles:
  source:      { requires: [role:clpr/endpoint, clpr-service:solidity, interface:evm] }   # reads a revert by static call: decoded only on a network with an EVM ClprService, as a Hiero eth_call doesn't reliably return revert data
  destination: { requires: [role:clpr/endpoint, interface:evm], schedule: [clpr-service:native/hcn] }   # Hiero on PR-type plans; any pair of endpoints could run it
tags: [class:happy, usecase:clpr/cross-chain-governance]
status: { lifecycle: implemented }
```

**Asserts.** The created proposal stores the counter as its target and `increment()` as its call data, and isn't dispatched. Two for-votes bring `forVotes` to 2. `dispatch` emits `ProposalDispatched`, and the proposal reads as dispatched. The destination emits `ProposalExecuted` naming the proposal, the counter and `success` true. The counter's `count` is exactly one higher, and the source's reply is SUCCESS. A second `dispatch` of the same proposal reverts `AlreadyDispatched(proposalId)`.

**Rationale.** Governance is only safe if a passed proposal runs exactly the call voted on, on the ledger it names, and can't be replayed by dispatching it again.

**Worked example.** Besu → Hiero. The deployer creates a proposal to call `increment()` on the counter on Hiero, and votes for it, as does the second voter. `forVotes` is 2. `dispatch` emits `ProposalDispatched`. Hiero emits `ProposalExecuted(id, counter, true)`, and `count` goes from c to c+1. `ResponseObserved` on Besu reports status 0, and a second `dispatch` reverts `AlreadyDispatched(id)`.

### GV2 — the vote and quorum guards

```yaml case
id: GV2
title: "cross-chain governance (on {source}): a second vote from the same account and a dispatch below quorum revert"
roles:
  source: { requires: [role:clpr/endpoint, clpr-service:solidity, interface:evm] }   # reads its reverts by static call: decoded only on a network with an EVM ClprService, as a Hiero eth_call doesn't reliably return revert data
routes: []                                   # nothing is dispatched
distinct: []
varies: [source.vm]
varyReason: "vote and dispatch revert inside GovernanceProposer on the source; no CLPR message is sent"
tags: [class:reject-sync, usecase:clpr/cross-chain-governance]
status: { lifecycle: implemented }
```

**Asserts.** After one for-vote, a second vote from the same account reverts `AlreadyVoted(voter, proposalId)`. A `dispatch` with one for-vote reverts `QuorumNotMet(proposalId)`. The proposal still reads as not dispatched.

**Rationale.** One account must not reach quorum alone by voting twice, and a proposal short of quorum must never reach the peer.

**Worked example.** On Besu, the sender deploys a proposer, creates a proposal and votes for it once. A static call of a second vote from the sender reverts `AlreadyVoted(sender, id)`. A static call of `dispatch(id)` reverts `QuorumNotMet(id)`, and `proposals(id).dispatched` is false.

### GV3 — a call that fails on the peer

```yaml case
id: GV3
title: "cross-chain governance ({source} -> {destination}): a proposal whose call fails on the peer is answered with an application error and changes nothing"
roles:
  source:      { requires: [role:clpr/endpoint, interface:evm] }
  destination: { requires: [role:clpr/endpoint, interface:evm], schedule: [clpr-service:native/hcn] }   # Hiero on PR-type plans; any pair of endpoints could run it
tags: [class:failure-ack, usecase:clpr/cross-chain-governance]
status: { lifecycle: implemented }
```

**Asserts.** A proposal whose call data matches no function on the counter reaches quorum and is dispatched. The source's reply is APPLICATION_ERROR, and the counter's `count` is unchanged. The proposal stays dispatched, so a failed execution isn't retried by dispatching it again. The wrong outcome is a SUCCESS reply for a call that did nothing.

**Rationale.** An executor that swallowed a failed call would report success for an action that never happened. The failure must surface at the source as an application error, and the peer must be left as it was.

**Worked example.** Besu → Hiero. The proposal's call data is `0xdeadbeef`, which the counter has no function or fallback for. After two votes and `dispatch`, the executor on Hiero reverts `ProposalExecutionFailed`, and `ResponseObserved` on Besu reports status 1. `count` is unchanged, and `proposals(id).dispatched` is true.
