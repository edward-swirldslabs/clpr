---
area: clpr/qbft-contract-mode
owner: unassigned
defaults:
  roles:
    source:      { requires: [role:clpr/endpoint, signers:rotatable/qbft-contract, interface:evm] }   # its validator contract is written
    destination: { requires: [role:clpr/endpoint, interface:evm] }                                 # its trust anchor for the channel; on a Solidity one, the submitBundle proofs too
  routes:
    - { name: out, from: source, to: destination }   # the bundles that prove the source's validator contract
  distinct: [[source, destination]]
  requires: [env:local]   # env:local: the cases write the source's validator contract
---
# QBFT contract mode — test specification

## Description

The `QC` cases cover what a QBFT source in contract mode does that header mode can't, and what its relay and a contract-mode verifier must agree on for it. In contract mode the set comes from a validator contract's `address[]`, which Besu reads every block; the verifier proves the array from the contract's storage, and pins the contract's storage root in the trust anchor. Three behaviours follow that a header-mode source never shows: one write can replace most of the set at once, so a change can't be proven from a block after it; the contract's storage can move without the set moving; and a bundle can skip re-proving the array while the storage is unchanged.

The rotations themselves (one member at a time, catch-ups past the hop cap, a channel opened behind, an undone change) are the `VR` cases, which bind contract mode too (`clpr/verifier/signer-rotation.md`).

Out of scope: the verifier's rules with crafted proofs (a proof of another contract or slot, a changed validator code hash, a duplicate or zero member, an oversized set), which `smart-contracts/`' verifier tests cover; a config proof built at a change block, which the harness never builds and no relay sends; a chain that moves between header and contract mode, which no channel supports.

## Design

- **Roles.** The source is a contract-mode Besu network whose validator contract the test can write (`signers:rotatable/qbft-contract`); the destination verifies it in contract mode: a Solidity ClprService, or Hiero's native service.
- **The source's handle.** Beside the rotation handle every `signers:rotatable/*` source gives (`clpr/verifier/signer-rotation.md`, Design), a contract-mode source reads the set and the validator contract's storage root at any block, writes a set that keeps fewer than a quorum of the current one, and writes storage beside the set (the fixture contract's `bumpRevision`, as a governance contract keeps proposals or votes). Each write resolves once the chain seals past its block.
- **The anchor.** On a Solidity destination `abi.encode(uint8 1, setCommitment, codeHash, validatorContract, arraySlot, uint64 block, validatorCodeHash, validatorStorageRoot)`; on Hiero the RLP list `[0x01, RLP(set), service, codeHash, id, validatorContract, arraySlot, validatorCodeHash, validatorStorageRoot]`, which holds the sorted set itself rather than its commitment. Either way its id is the block, as 8 big-endian bytes, and the cases compare the set's commitment, the block and the storage root. A destination stores a new anchor at the bundle's current block when the bundle proves another set, crosses a hop, or proves the contract's storage under another root than the anchor's; otherwise the anchor stays.
- **The bundle's validator source.** `[trustedSet, hops, currentContractProof]`. Each hop is a change block (sealed by the set before it) with the contract's array proven under its state. The current proof is the contract's account and, when its storage root differs from the last one proven (the anchor's, or the last hop's), the whole array; with the root unchanged, the account alone. On a Solidity destination a case decodes it from the `submitBundle` calldata behind each `BundleProcessed`, and reads the changes a bundle proves as each hop's block and set, then the current block when its set differs from the last. Hiero doesn't show the proof: there a bundle shows only as a channel write that moves the anchor, and the changes it proved are counted as those the source made between the two anchors.
- **Settling.** Each case starts from an anchor that holds the contract's current storage root: if a change from before the case is still unproven, it first sends a round trip and waits for the anchor to take it, so the bundles the case reads carry only what the case did.
- **Isolation.** A write changes what every channel from the source is verified against, so the area runs alone on its networks, and returns the set to where it started afterwards.
- **Verification.** The source's state at a block, read over JSON-RPC (`getValidators`, `eth_getProof`). On a Solidity destination, `getChannel`, `BundleProcessed` and its transaction's `submitBundle` proof; on Hiero, the channel's writes in its block stream.

## Cases

### QC1 — one write replaces more of the set than a quorum

```yaml case
id: QC1
title: "one write on {source}'s validator contract keeps fewer than a quorum of its set: {destination} proves the change at its change block and anchors on the new set"
tags: [class:happy]
status:
  lifecycle: implemented
  gaps:
    - { summary: "on Hiero the bundles' proofs aren't shown: the case checks the anchor's set, block and storage root and the round trip, and counts the changes the source made between anchors; the proofs' hops, the block each change is carried at and whether the array is re-proven are checked on Solidity destinations only" }
```

**Asserts.** The write replaces the set with one that keeps fewer than ⌈2N/3⌉ of the N members before it, so no block after the change is sealed by a quorum of the old set. A message is then delivered and answered. The bundles since the write prove exactly one change, at the write's block (as a hop, or as the current block when the bundle is proven there), and the set proven there is the new one. The destination's anchor is then at or after the write's block, commits to the new set, holds the validator contract's storage root at its block, and carries over the rest. The wrong outcomes: a change carried at a later block, which the old set's quorum didn't seal (the bundle is refused and the channel stalls); the change proven twice or not at all; an anchor left on the old set.

**Rationale.** A header-mode source changes one member per block, so every block near a change is still sealed by a quorum of the set before it, and a relay that picks the wrong block can get away with it. A validator contract can replace most of the set in one write, and then only the change block itself proves the change. This case is the one where a relay that doesn't pick the change block exactly fails.

**Worked example.** besu4 (four validators, all in the set) → besu1. The admin writes the first two validators as the set at block 300; the two kept are fewer than the three a quorum of four needs. A ping and its pong follow. One bundle carries a hop at block 300 proving the two, and besu1's anchor commits to them at block 312, with the storage root of block 312.

### QC2 — a write beside the set moves the storage root, not the set

```yaml case
id: QC2
title: "a write to {source}'s validator contract that leaves the set unchanged: {destination} takes no hop, re-proves the array, and anchors on the new storage root"
tags: [class:happy]
status:
  lifecycle: implemented
  gaps:
    - { summary: "on Hiero the bundles' proofs aren't shown: the case checks the anchor's set, block and storage root and the round trip, and counts the changes the source made between anchors; the proofs' hops, the block each change is carried at and whether the array is re-proven are checked on Solidity destinations only" }
```

**Asserts.** The write moves the validator contract's storage root and leaves the set unchanged. A message is then delivered and answered. No bundle since the write carries a hop or proves a change. The first bundle proven at or after the write proves the whole array under the moved root, and the set it proves is the unchanged one. The destination's anchor is then at or after the write's block, commits to the same set as before, and holds the validator contract's storage root at its block, which is not the one it held before. The wrong outcomes: the write carried as a hop (refused: a hop must change the set); a current proof of the account alone under the moved root (refused: the array is no longer proven); an anchor left on the old storage root.

**Rationale.** A relay can't tell a rotation from the storage root alone: other storage in the validator contract moves it too. It must compare the array to find change blocks, yet prove the array in full whenever the root has moved. A relay that takes a moved root for a change sends a hop the verifier refuses, and one that takes an unchanged array for an unchanged root sends a proof the verifier can't use; either stalls the channel.

**Worked example.** besu4 → besu1, both anchored at block 400 with root R. The admin bumps the contract's revision at block 410: the root becomes R′, the set is the same. A ping and its pong follow. The first bundle after block 410 has no hops and proves the array under R′; besu1's anchor moves to block 418 with the same commitment and root R′.

### QC3 — with the contract unchanged, bundles prove only its account

```yaml case
id: QC3
title: "with {source}'s validator contract unchanged, {destination}'s bundles prove only the contract's account, and its anchor stays where it was"
tags: [class:happy]
status:
  lifecycle: implemented
  gaps:
    - { summary: "on Hiero the bundles' proofs aren't shown: the case checks the anchor's set, block and storage root and the round trip, and counts the changes the source made between anchors; the proofs' hops, the block each change is carried at and whether the array is re-proven are checked on Solidity destinations only" }
```

**Asserts.** The destination's anchor holds the validator contract's storage root at the source's head. A message is delivered and answered. Every bundle since carries no hop, and its current proof is the validator contract's account alone, with no storage entries. The destination's anchor, its bytes and its id, is the same afterwards. The wrong outcomes: the whole array re-proven on every bundle; an anchor moved by a bundle that proved nothing new.

**Rationale.** Proving the array costs more as the set grows (a hop, or a moved root, proves every member), so contract mode lets a bundle skip it while the storage is unchanged, which is every bundle between rotations. A relay that always proves the array still works, at many times the gas, until the set is large enough that its bundles no longer fit a block. A verifier that stored a new anchor on every bundle would also spend a storage write on each.

**Worked example.** besu4 → besu1, anchored at block 500 with root R, which besu4's head still holds. A ping and its pong are carried by bundles whose current proofs are besu4's validator contract account at the head, with no storage entries; besu1's anchor stays at block 500 with root R.
