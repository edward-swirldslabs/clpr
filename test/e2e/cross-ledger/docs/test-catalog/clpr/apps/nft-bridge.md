---
area: clpr/nft-bridge
owner: unassigned
defaults:
  roles:
    source:      { requires: [role:clpr/endpoint, interface:evm] }   # the lock bridge and the collection are contracts the case deploys and drives
    destination: { requires: [role:clpr/endpoint, interface:evm] }   # so are the mint bridge, the wrapped collection and NB3's sender
  routes:
    - { name: out,  from: source,      to: destination }   # the lock message
    - { name: back, from: destination, to: source }        # its reply, and NB3's unlock message
  distinct: [[source, destination]]
---
# CLPR NFT bridge — test specification

## Description

The NFT bridge is the documented CLPR use case of moving an ERC-721 token between ledgers.
- `LockNFTBridge.bridge(nftContract, tokenId, recipient)` on the source escrows the NFT, records its owner in `lockedBy(nftContract, tokenId)`, sends `abi.encode(nftContract, tokenId, recipient)` through `ClprService.sendMessage`, and emits `NFTBridged`.
- `MintNFTBridge` on the destination mints the wrapped NFT registered for that collection, with the same token ID, to the recipient, and emits `NFTMinted`. It reverts `NoWrappedNFT(sourceNFT)` for a collection with no wrapped NFT registered.
- The way back: `LockNFTBridge` releases an escrowed NFT when it is delivered a message naming it, clears `lockedBy` and emits `NFTUnlocked`.

This area covers the lock and mint, the refusal of an unregistered collection, and the release of an escrowed NFT by a message from the peer.

Out of scope: the transport itself. Delivery, replies, bundles and proofs belong to the transport areas, such as [`../transport/pingpong.md`](../transport/pingpong.md) and [`../failure/failure-cases.md`](../failure/failure-cases.md), and to the own tests of `ledgers/evm/`, `core/endpoint/` and the hiero-consensus-node repository. The demo applications' own logic is the demos'. That includes the wrapped side of the way back: the demo has no destination contract that burns a wrapped NFT and sends the unlock message.

## Design

- **Roles.** The source escrows and the destination mints, each with its contracts on its EVM. The cases run from either endpoint to the other, on the pair's main channel. `NB2` checks the destination's revert by name with an eth_call to `MintNFTBridge.onClprMessage` made as the `ClprService`, which needs a destination with an EVM `ClprService`.
- **The way back.** The demo has no destination contract that burns the wrapped NFT and sends the unlock message. So `NB3` deploys a `PingPong` application of its own on the destination and sends the unlock message from it, using `PingPong.serve` with `LockNFTBridge` as the target. Nothing else sends from that application, so the reply it receives is the unlock message's. `LockNFTBridge` checks only that the `ClprService` delivered the message, not which application on the peer sent it. The wrapped NFT stays with its holder.
- **Replies.** `LockNFTBridge` implements `onClprResponse` and emits `ResponseObserved(messageId, status)` for every reply. This is an addition to the demo, so a case can read the reply's status at the source.
- **Isolation.** The cases deploy their own bridges and collections. Every case mints a fresh token ID and pays a fresh random recipient, so no wrapped NFT or lock record is shared.
- **What a pass proves.** An NFT is on exactly one side at a time. Escrowed on the source, it exists on the destination only as the wrapped NFT with the same ID, owned by the recipient. Released on the source, its owner is whoever the release names, and the lock record is gone. An unregistered collection mints nothing.
- **Verification.** `NFTBridged` in the source receipt. `NFTMinted` on the destination and `NFTUnlocked` on the source, matched by token ID. `ownerOf(tokenId)` on both collections, and `lockedBy` on the source bridge. `ResponseObserved` at the source, and `PingPong`'s `ResponseReceived` on the destination for `NB3`'s message.

## Cases

### NB1 — lock and mint with the same token ID

```yaml case
id: NB1
title: "NFT bridge ({source} -> {destination}): the NFT is locked on the source and a wrapped NFT with the same id is owned by the recipient"
roles:
  source:      { requires: [role:clpr/endpoint, interface:evm], schedule: [clpr-service:native/hcn] }   # Hiero on PR-type plans; any pair of endpoints could run it
  destination: { requires: [role:clpr/endpoint, interface:evm] }
tags: [class:happy, usecase:clpr/nft-bridge]
status: { lifecycle: implemented }
```

**Asserts.** `bridge` emits `NFTBridged` with the token ID. On the destination, `NFTMinted` for that token ID names the recipient, the registered wrapped NFT and the source collection, and the wrapped NFT's `ownerOf(tokenId)` is the recipient. On the source, `ownerOf(tokenId)` is the lock bridge, and `lockedBy(collection, tokenId)` is the account that bridged it. The source's reply is SUCCESS.

**Rationale.** An NFT's identity is its collection and its token ID. The wrapped copy must carry the same ID, and the original must be held by the bridge while the copy exists.

**Worked example.** Hiero → Besu. The deployer mints a fresh token ID of TNFT on Hiero, approves the lock bridge and bridges it to a fresh recipient. On Besu, `NFTMinted` names the recipient, wNFT and TNFT, and wNFT's `ownerOf` is the recipient. On Hiero, TNFT's `ownerOf` is the lock bridge, and `lockedBy` is the deployer. `ResponseObserved` reports status 0.

### NB2 — no wrapped NFT registered

```yaml case
id: NB2
title: "NFT bridge ({source} -> {destination}): an NFT collection with no registered wrapped NFT is answered with an application error and mints nothing"
roles:
  source:      { requires: [role:clpr/endpoint, interface:evm], schedule: [clpr-service:native/hcn] }   # Hiero on PR-type plans; any source could run it
  destination: { requires: [role:clpr/endpoint, clpr-service:solidity, interface:evm] }   # the reply is the main check; the revert's name comes from an eth_call made as the ClprService
tags: [class:failure-ack, usecase:clpr/nft-bridge]
status: { lifecycle: implemented }
```

**Asserts.** Bridging an NFT from a collection with no wrapped NFT registered on the destination is answered at the source with APPLICATION_ERROR. The wrapped collection has no token with that ID: its `ownerOf` reverts with `nonexistent token`. An eth_call to `MintNFTBridge.onClprMessage`, made as the `ClprService` with the same payload, reverts `NoWrappedNFT(collection)`.

**Rationale.** A mint bridge must mint only for collections it has been told about. Minting another collection's wrapped NFT for an unknown one would create a token that nothing backs.

**Worked example.** Hiero → Besu. The deployer bridges a fresh token ID of a new collection, UNFT. `ResponseObserved` on Hiero reports status 1, wNFT's `ownerOf` for that ID reverts `nonexistent token`, and the eth_call on Besu reverts `NoWrappedNFT(UNFT)`.

### NB3 — a message from the peer releases the escrowed NFT

```yaml case
id: NB3
title: "NFT bridge ({source} -> {destination}): a message from the peer unlocks the escrowed NFT to the recipient"
roles:
  source:      { requires: [role:clpr/endpoint, interface:evm], schedule: [clpr-service:native/hcn] }   # Hiero on PR-type plans; any pair of endpoints could run it
  destination: { requires: [role:clpr/endpoint, interface:evm] }
tags: [class:happy, usecase:clpr/nft-bridge]
status: { lifecycle: implemented }
```

**Asserts.** An NFT is bridged and escrowed first: the reply is SUCCESS, and the source's `ownerOf` is the lock bridge. Then a message from the destination to `LockNFTBridge`, carrying the collection, the token ID and a release address, makes the source emit `NFTUnlocked` naming that address. The sending application's reply on the destination is SUCCESS. On the source, `ownerOf(tokenId)` becomes the release address, and `lockedBy` is cleared to the zero address.

**Rationale.** The way back is what makes the bridge a bridge rather than a one-way export. An escrowed NFT must be released by a message from the peer, to the account that message names, and its lock record must go with it.

**Worked example.** Hiero → Besu, then back. The deployer bridges a fresh token ID of TNFT to a fresh holder on Besu, and Hiero's lock bridge holds it. A newly deployed `PingPong` on Besu sends `abi.encode(TNFT, tokenId, releaseTo)` to the lock bridge on Hiero through `serve`. Hiero emits `NFTUnlocked` with `releaseTo`, and that `PingPong` emits `ResponseReceived` with status 0. TNFT's `ownerOf` on Hiero is `releaseTo`, and `lockedBy` is the zero address.
