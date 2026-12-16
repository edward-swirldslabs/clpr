---
area: clpr/signer-rotation
owner: unassigned
defaults:
  roles:
    source:      { requires: [role:clpr/endpoint, signers:rotatable, interface:evm] }            # its signing set is rotated
    destination: { requires: [role:clpr/endpoint, interface:evm] }        # its trust anchor for the channel, and the bundles that moved it
  routes:
    - { name: out, from: source, to: destination, requires: [rotation:followed] }   # the bundles that prove the source's new set
  distinct: [[source, destination]]
  requires: [env:local]   # env:local: the cases change the source's validator set
---
# QBFT signer rotation — test specification

## Description

The `VR` cases change the set that signs a source's proofs (today: the validators of a Besu QBFT source, listed in its headers or held by a validator contract) and follow the destination's trust anchor for the channel. A destination that verifies the source in header mode holds one anchor per channel: the commitment to the set it trusts, the source service's code hash, and the block it last proved. A bundle whose current header lists a different set must prove the change, one member per header, sealed by enough of the trusted set. The destination then stores a new anchor at the bundle's current block, and keeps taking the source's bundles.

What only a contract-mode source does (one write replacing most of the set, storage moving beside the set, bundles that prove only the validator contract's account) is the `QC` cases' (`clpr/verifier/qbft-contract-mode.md`).

Out of scope: the seal, quorum and one-change rules themselves, which `ledgers/evm/`' verifier tests cover with crafted headers; the relay's choice of hop headers, which `core/endpoint/`'s tests cover; and a destination that verifies the source any other way.

## Design

- **Roles.** The source is any network whose signing set a test can change (`signers:rotatable`). The destination is a ClprService on another network that verifies the source in a mode whose anchor follows that set (`rotation:followed` on the `out` leg): a Solidity one, or Hiero's native service.
- **The rotation handle.** The cases see the source only through its handle (`clpr/test/helpers/signer-rotation.ts`): `rotate(n)` changes the set `n` times, one member each, and returns the first block under the last set; `diverge(n)` makes `n` changes that each change a different member, so none undoes another; `anchor(prior, block)` is the anchor a destination holding `prior` stores once it proves the source at `block`, or nothing when the source's rotations do not move `prior` (the case then fails); `timeoutMs` bounds one change; `rotationsPerBundle` is the most changes one bundle proves (on QBFT, the relay's hop cap plus one: a bundle cut at the cap is proven at the next change block); `rotationsIn(proof)` counts the changes in a bundle's proof; `leaveAndReturn()`, where the mechanism can make one, changes a member and then undoes the change exactly; `restore()` returns the set to where it started. Each `signers:rotatable/<how>` value supplies one.
- **Rotation on QBFT (`rotatable/qbft-vote`).** A Besu QBFT network with several validators, each its own node, that lists its set in every header. One rotation is one vote, `qbft_proposeValidatorVote`, from every current validator, which takes effect at the first block that lists the new set. The votes are then discarded (`qbft_discardValidatorVote`), so no later block changes the set again. The set moves through a fixed cycle that changes one member at a time and keeps a quorum live: all four, then without the fourth, without the third and fourth, without the third, then all four again. The cases run in order, each from where the last one left the set. VR3 and VR7 use `diverge` instead: missing validators join first, then members leave from the end of pod order, and the first never leaves. A header-mode bundle skips a change the head undoes, so cycle steps that end one member from where they started catch up in one bundle. From a set off the cycle, a rotation adds a validator back, and `restore` adds back every missing one. The relay's hop cap in header mode is the source network's `relayHopCap` (`catalog/networks.ts`), which the harness passes to its relay as `qbft.maxHopsPerBundle`; absent, the relay's default, 25. The four-validator networks set it to 1.
- **Rotation on QBFT contract mode (`rotatable/qbft-contract`).** A Besu QBFT network whose set is a validator contract's `address[]` (`besu4`), which Besu reads every block. One rotation is one `setValidators` from the contract's admin, stepping the set through the same cycle (and `diverge` the same changes) as `rotatable/qbft-vote`; `restore` writes the full set back in one call. Besu seals block N with the set in block N−1's state, so a change lands at the block holding the `setValidators`, which the old set still seals: that block is the position the handle reports and the hop a bundle carries. The relay's hop cap in contract mode is `qbftContractMode.maxHopsPerBundle` (default 5), set from the network's `relayHopCap`.
- **Isolation.** A rotation changes the set every channel from the source sees, so the area runs alone on its networks.
- **The anchor.** `getChannel` returns the channel's `trustAnchor` and `trustAnchorId`, the anchor block as 8 big-endian bytes. On QBFT, a header-mode anchor is `abi.encode(uint8 0, bytes32 setCommitment, bytes32 codeHash, uint64 block)`, the commitment being `keccak256(abi.encode(address[]))` over the set sorted by address, so the anchor the destination must hold is implied by the source's own header at the anchor block. A contract-mode anchor is `abi.encode(uint8 1, setCommitment, codeHash, validatorContract, arraySlot, uint64 block, validatorCodeHash, validatorStorageRoot)` (256 bytes): the set and the validator contract's storage root are those of the source's state at the anchor block, and the rest carries over. Hiero has no channel query: its channel's `trust_anchor` and `trust_anchor_id` show in each write of the channel to its state, in its block stream. Its contract-mode anchor is `RLP([0x01, set, service, codeHash, id, validatorContract, arraySlot, validatorCodeHash, validatorStorageRoot])`, the set an RLP list of its addresses sorted, held as one byte string, with the same rules for what changes.
- **Bundles.** Each bundle the destination processes emits `BundleProcessed(channelId, receivedUpTo, ackedUpTo, messageCount)`. The `submitBundle` call that emitted it carries the proof, which the source's handle counts rotations in. On QBFT header mode, its validator source lists the hop headers, and a bundle proves one rotation per hop, plus one when its current header lists a set other than the last hop's (or, without hops, the set it was trusted with). In contract mode it is `[trustedSet, hops, currentContractProof]`, each hop a change block with the contract's array proven under its state; a bundle proves one rotation per hop, plus one when the current block's state holds another set (an account-only current proof proves none). Hiero shows no bundle's proof: a write of the channel that moves its anchor stands for the bundle, and the rotations it proves are the changes the source made between the two anchors.
- **What a pass proves.** After the source's set changes, the destination's anchor moves to a block at or after the change, commits to exactly the set the source lists there, keeps its code hash, and the channel keeps working.
- **Verification.** The source's own view of its set through its handle (on QBFT, `extraData`'s validator list); `getChannel` on a Solidity destination, `BundleProcessed` and its transaction's `submitBundle` calldata; on Hiero, the channel's writes in its block stream. A refused submission is named from the verifier's and the service's errors (`expectClprRevert`, as in the `AD` cases).

## Cases

### VR1 — one rotation moves the anchor to the new set

```yaml case
id: VR1
title: "one rotation on {source}: {destination}'s anchor commits to the new set, and a round trip still completes"
tags: [class:happy]
status:
  lifecycle: implemented
  gaps:
    - { summary: "on a Hiero destination the bundle's proof is not visible: the rotations a bundle proves are the source's changes between the anchors it moved the channel between, as the source's handle made them, not counted from the proof" }
```

**Asserts.** The source's handle can follow the channel's anchor before the rotation (on QBFT: a header-mode anchor). One member changes, and the source is first signed by the new set at block `r`. A message from the source's application is delivered and answered. The destination's anchor block (its id) is then at least `r`, and its anchor equals the one the handle implies at that block from the anchor held before: on QBFT `abi.encode(0, commit(set at that block), codeHash, block)` with the code hash unchanged. The bundles since the vote prove exactly one rotation between them, in a single bundle. The wrong outcomes: an anchor left on the old set, an anchor on the new set with a stale block, a bundle rejected after the change.

**Rationale.** A destination that fails to follow a rotation either stops accepting the source, once the old set no longer seals, or keeps trusting validators the source has removed. The change must be proven once, and the anchor must name exactly the set the source lists.

**Worked example.** Besu (four validators) → Besu B. All four vote the fourth out, and block 120 is the first to list three. Besu's application sends a ping, Besu B's answers. A bundle proving one rotation is processed, and Besu B's anchor for the channel commits to the three, at block 131 ≥ 120, with id `0x0000000000000083`.

### VR2 — two rotations between bundles are proven as hops

```yaml case
id: VR2
title: "two rotations on {source} before the next bundle: {destination} proves both as hops and anchors on the second set"
roles:
  source:      { requires: [role:clpr/endpoint, signers:rotatable, interface:evm] }
  destination: { requires: [role:clpr/endpoint, clpr-service:solidity, interface:evm] }   # see the gap: Solidity only
tags: [class:happy]
requires: [harness:relay-outage, env:local]
status:
  lifecycle: implemented
  gaps:
    - { summary: "Solidity destinations only: on Hiero one relay carries both directions of the channel, so stopping the relay into Hiero stops the source's too" }
```

**Asserts.** Every relay that submits into the destination is stopped, not only the channel's: any of them delivers any channel's bundles. The set then changes two different members (`diverge`), which one bundle proves at any hop cap of at least 1 (two changes: a hop, then the current header or the next change block). When the relays return, the destination's anchor block reaches the second change and its anchor equals the one the handle implies there. The bundles since the stop that prove rotations are exactly one, proving both changes, each counted from its proof. A round trip then completes. The wrong outcomes: a bundle that skips the first change (two members changed at once, which the verifier refuses), the two proven in separate bundles when one could carry them, an anchor left on the first set.

**Rationale.** A relay that falls behind meets several changes at once. Each must be proven against the set before it, never skipped.

**Worked example.** besu3 (four validators) → besu1, hop cap 1. The relays into besu1 stop; the fourth leaves at block 200, then the third at block 210. The relays return, and the next bundle carries the block-200 header as a hop and is proven at block 210; besu1 anchors on the two that remain, and a ping and its pong complete.

### VR3 — a catch-up beyond the hop cap is chunked

```yaml case
id: VR3
title: "more rotations on {source} than one bundle carries: {destination} catches up over several bundles, each within the hop cap"
roles:
  source:      { requires: [role:clpr/endpoint, signers:rotatable, interface:evm] }
  destination: { requires: [role:clpr/endpoint, clpr-service:solidity, interface:evm] }   # see the gap: Solidity only
tags: [class:fault, slow]
requires: [harness:relay-outage, env:local]
status:
  lifecycle: implemented
  gaps:
    - { summary: "needs a relay that honours qbft.maxHopsPerBundle or qbftContractMode.maxHopsPerBundle and a source whose relayHopCap is at most 1; with the defaults (25, or 5 in contract mode) the case fails its precondition" }
    - { summary: "the anchor falls behind on an open channel while its relay is down; a channel opened from a config proof already behind is VR7" }
    - { summary: "Solidity destinations only: on Hiero one relay carries both directions of the channel, so stopping the relay into Hiero stops the source's too" }
```

**Asserts.** Every relay that submits into the destination is stopped, as in VR2, and the set changes three different members (`diverge`), more than one bundle proves at the source's hop cap. When the relays return, the destination's anchor block reaches the last change and its anchor equals the one the handle implies there. The bundles since the stop that prove rotations come in full chunks of the cap plus one (a bundle cut at the cap is proven at the next change block), then the rest: in header mode ⌈k / (cap + 1)⌉ bundles, at cap 1 two, proving 2 then 1. Each bundle but the last leaves the anchor at its chunk's last change block (`getChannel` at the bundle's block). A round trip then completes. The wrong outcomes: a bundle past the cap, a change proven twice or skipped, a channel left wedged on an old set.

**Rationale.** A relay that starts, restarts or first serves a channel finds the destination's anchor wherever it was left, possibly many changes behind. A long outage must not wedge the channel, nor tempt the relay into a bundle too large to verify.

**Worked example.** Besu (four validators) → Besu B, hop cap 1. The relays into Besu B stop; the fourth leaves at block 500, the third at 510, the third returns at 520. The relays return: a bundle with one hop (block 500) proven at block 510, then one proven at the head after 520. Besu B anchors on the last set, and a ping and its pong complete.

### VR4 — a rotation with no messages is still proven

```yaml case
id: VR4
title: "one rotation on {source} with no messages sent: {destination}'s anchor still follows, through a bundle that carries none"
tags: [class:happy]
status:
  lifecycle: implemented
  gaps:
    - { summary: "runs on a channel that has carried traffic: a channel that never received a message may not get a rotation-only bundle until traffic arrives, which is not asserted" }
    - { summary: "on a Hiero destination the bundle's proof is not visible: the rotations a bundle proves are the source's changes between the anchors it moved the channel between, as the source's handle made them, not counted from the proof" }
```

**Asserts.** The channel has carried a message. One member's vote changes the set at block `r`, and no message is sent. The destination's anchor block reaches at least `r`, its anchor equals the anchor implied by the source's set at that block, and its count of received messages is unchanged. A bundle with `messageCount` 0 proved exactly one rotation. The wrong outcomes: an anchor that waits for traffic, a content-less bundle refused as making no progress.

**Rationale.** A source that rotates while idle must not leave its peer anchored on a set that may later stop sealing. A bundle that moves only the anchor is progress, and must be accepted as such.

**Worked example.** Besu → Besu B after a round trip. The third validator is voted out at block 300, and nobody sends. Within a few relay cycles Besu B processes a bundle carrying no message, and its anchor commits to the remaining two at a block ≥ 300.

### VR5 — a replayed bundle below the anchor is refused

```yaml case
id: VR5
title: "after a rotation, {destination} refuses a bundle from before its anchor"
roles:
  source:      { requires: [role:clpr/endpoint, signers:rotatable, interface:evm] }
  destination: { requires: [role:clpr/endpoint, clpr-service:solidity, interface:evm] }   # see the gap: Solidity only
tags: [class:replay]
status:
  lifecycle: implemented
  gaps:
    - { summary: "Solidity destinations only: the case resubmits the bundle's submitBundle calldata, which a native destination doesn't show" }
```

**Asserts.** One member changes, a round trip completes, and the bundle that proved the change is read back with its proof (the relay's `submitBundle` calldata). A second member changes, and the destination's anchor follows it. That proof, resubmitted unchanged from an account of the case's own, reverts with `WrongSetCommitment` (its trusted set isn't the one the anchor now commits to) or `CurrentHeaderBehindWalk` (its current header is no later than the anchor block): the verifier refuses it before any replay check. The anchor and the channel's received message id at the reverted transaction's block are those held before it, and a round trip then completes. The wrong outcomes: the stale bundle accepted, rolling the anchor back to the set between the two changes; a refusal only by the replay check (`ClprReplayDetected`, `NoProgress`), which a bundle with new messages would pass; a channel wedged afterwards.

**Rationale.** A bundle proven against an older set must not roll the anchor back to validators the source has since removed. The verifier must refuse it on its own, since a bundle carrying messages the destination hasn't received would pass the replay check.

**Worked example.** besu3 → besu1. The fourth validator leaves at block 110, and the bundle that proves it, at besu1 block 131, is read back. The third leaves at block 140, and besu1 anchors at 145. The block-131 bundle, resubmitted, reverts with `WrongSetCommitment`; the anchor stays at 145, and a ping and its pong complete.

### VR6 — a set that leaves and returns between bundles

```yaml case
id: VR6
title: "a member of {source} leaves and returns before the next bundle: {destination} keeps the set, and the channel keeps working"
roles:
  source:      { requires: [role:clpr/endpoint, signers:rotatable/qbft-contract, interface:evm] }   # see the gap: contract mode only
  destination: { requires: [role:clpr/endpoint, clpr-service:solidity, interface:evm] }
tags: [class:happy]
requires: [harness:relay-outage, env:local]
status:
  lifecycle: implemented
  gaps:
    - { summary: "binds contract mode only (rotatable/qbft-contract): rotatable/qbft-vote's handle has no undone change yet" }
    - { summary: "Solidity destinations only: on Hiero one relay carries both directions of the channel, so stopping the relay into Hiero stops the source's too" }
```

**Asserts.** With every relay into the destination stopped, as in VR2, one member leaves and returns (or joins and leaves), the second change restoring exactly what the first changed. When the relays return, a message is delivered and answered. The destination's anchor then commits to the set it started from: either it stayed where it was, the bundles having skipped both changes, or it moved to a block at or after the second change, the bundles having proven both. Between them the bundles since the stop prove both changes or neither, never one. The wrong outcomes: an anchor on the set in between; a bundle that proves one change without the other; a channel stalled once the relay returns.

**Rationale.** A relay that falls behind can find changes that cancel out. Skipping both is sound, since the head is sealed by the set the destination already trusts; proving both, one hop each, is too. Proving one without the other misstates the source's history: a hop that changes nothing is refused, and a lone first change anchors the destination on a set the source has left.

**Worked example.** besu4 (three validators) → besu1. The relays into besu1 stop; the fourth validator joins at block 400 and leaves at block 405, leaving the validator contract's storage as it was. The relays return, and the next bundle carries no hop: besu1's anchor stays on the three, and a ping and its pong complete.

### VR7 — a channel opened from a config proof already behind the hop cap

```yaml case
id: VR7
title: "a channel to {source} opened from a config proof more changes back than one bundle proves: {destination} catches up over several bundles"
roles:
  source:      { requires: [role:clpr/endpoint, signers:rotatable, interface:evm] }
  destination: { requires: [role:clpr/endpoint, clpr-service:solidity, interface:evm] }   # see the gap: Solidity only
tags: [class:happy, slow]
status:
  lifecycle: implemented
  gaps:
    - { summary: "needs a relay that honours qbft.maxHopsPerBundle or qbftContractMode.maxHopsPerBundle and a source whose relayHopCap is at most 1; with the defaults (25, or 5 in contract mode) the case fails its precondition" }
    - { summary: "the manifest proof is built at the same past block, so the source must still serve eth_getProof there (Besu keeps 512 blocks of state by default; three rotations take a few hundred one-second blocks at most)" }
    - { summary: "Solidity destinations only: the channel it opens at test time is wired between two EVM ClprServices" }
```

**Asserts.** The source's block `b` is pinned, and the set then changes three different members (`diverge`), more than one bundle proves at the source's hop cap. A new channel is opened between the two at test time (`clpr/test/helpers/wire-connection.ts`), the destination's side completed with a config and manifest proof of the source built at `b`, so its first anchor is the set at `b`. With no relay re-rolled (each serves every channel of its ClprService, `discoverChannels: true`), a message on the new channel is delivered and answered. The destination's anchor for it then reaches the last change and equals the one the handle implies there. Its bundles that prove rotations come in the same chunks as VR3's (at cap 1: 2, then 1), and each but the last leaves the anchor at its chunk's last change block. The wrong outcomes: a new channel the relay never serves, a first bundle past the cap or refused, a change proven twice or skipped.

**Rationale.** The header-mode verifier takes a channel's first anchor from any sealed header (`QbftHeaderModeVerifier.verifyConfig`, which is `pure` and checks no age), so a channel can open already far behind its source. VR3 is the other order: a channel that falls behind after it opened. The relay must catch up either.

**Worked example.** Besu (four validators) → Besu B, hop cap 1. Block 600 is pinned while all four sign. The fourth leaves at 610, the third at 620, the third returns at 630. A channel opened at 700 on Besu B with the block-600 proof anchors there; a ping and its pong complete, and two bundles bring the anchor to the set after 630.
