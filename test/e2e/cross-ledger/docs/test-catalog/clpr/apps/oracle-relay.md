---
area: clpr/oracle-relay
owner: unassigned
defaults:
  roles:
    source:      { requires: [role:clpr/endpoint, interface:evm] }   # the relay is a contract the case deploys and drives
    destination: { requires: [role:clpr/endpoint, interface:evm] }   # so is the receiver
  routes:
    - { name: out,  from: source,      to: destination }   # the price
    - { name: back, from: destination, to: source }        # its reply
  distinct: [[source, destination]]
---
# CLPR oracle relay — test specification

## Description

The oracle relay is the documented CLPR use case of publishing a price from one ledger to another. `OracleRelay.publishPrice(price)` on the source sends `abi.encode(price, block.timestamp)` through `ClprService.sendMessage` and emits `PricePublished` with the price, that timestamp and the message ID. `OracleReceiver` on the destination stores the price with its source timestamp and the time it arrived, and emits `PriceUpdated`. It refuses a price whose source timestamp isn't strictly newer than the stored one by reverting with `StalePrice(incoming, existing)`. The destination's service reports that revert to the source as an `APPLICATION_ERROR` reply.

This area covers the first price and the source's SUCCESS reply in both directions between two endpoints, on the pair's main channel, a later price replacing it, a stale price refused with the stored price kept, and the receiver's `StalePrice` guard itself.

Out of scope: the transport itself. Delivery, replies, bundles and proofs belong to the transport areas, such as [`../transport/pingpong.md`](../transport/pingpong.md) and [`../failure/failure-cases.md`](../failure/failure-cases.md), and to the own tests of `ledgers/evm/`, `core/endpoint/` and the hiero-consensus-node repository. The demo applications' own logic is the demos'.

## Design

- **Roles.** A source that publishes and a destination that stores, each with its application on its EVM. `OR1`, `OR2` and `OR3` run in either direction between any two endpoints. `OR4` runs after `OR1`: its guard check is an eth_call to the receiver made as the `ClprService`, so it needs a destination with an EVM `ClprService`.
- **Replies.** `OracleRelay` implements `onClprResponse` and emits `ResponseObserved(messageId, status)` for every reply. This is an addition to the demo, so a case can read the reply's status at the source.
- **Isolation.** Each direction deploys its own relay and receiver, so the stored price belongs to that direction alone. A direction's cases run in order on one receiver. Each one starts from the price the previous case stored and publishes a price of its own, newer than it.
- **A stale price.** Two publishes made in one source transaction share one `block.timestamp`. Once the first is stored, the second can't be strictly newer, so the refusal doesn't depend on timing. The source transaction is a contract that calls `publishPrice` twice.
- **What a pass proves.** A price arrives with the timestamp the source stamped on it, not one the destination makes up. The receiver keeps only strictly newer prices. A refused price is answered at the source with an application error and leaves the stored price untouched.
- **Verification.** `PricePublished` in the source receipt. `PriceUpdated` on the destination, matched by price. `getPrice()` on the receiver: price, timestamp and `receivedAt`. `ResponseObserved` at the source, matched by message ID. The custom error `StalePrice` and its arguments, from the eth_calls.

## Cases

### OR1 — a published price arrives, and the reply is SUCCESS

```yaml case
id: OR1
title: "oracle relay ({source} -> {destination}): publishPrice delivers (price, source timestamp) and the reply is SUCCESS"
schedule: [clpr-service:native/hcn]   # one endpoint is Hiero on PR-type plans; any pair of endpoints could run it
tags: [class:happy, usecase:clpr/oracle-relay]
status: { lifecycle: implemented }
```

**Asserts.** `publishPrice` emits `PricePublished`. The destination emits `PriceUpdated` with the same price and the timestamp from `PricePublished`. `getPrice()` returns that price, that timestamp and a non-zero `receivedAt`. The source's `ResponseObserved` for the message ID reports SUCCESS. The wrong outcome is a stored timestamp that differs from the source's, for example the destination's own block time.

**Rationale.** An oracle price is worth only as much as its timestamp. The receiver decides freshness from the source's timestamp, so that timestamp must arrive unchanged, and the publisher must learn that the price landed.

**Worked example.** Besu → Hiero. `publishPrice(4200000000)` on Besu emits `PricePublished` with Besu's block timestamp T. The receiver on Hiero emits `PriceUpdated(4200000000, T)`, and `getPrice()` returns 4200000000, T and a non-zero `receivedAt`. `ResponseObserved` on Besu reports status 0. The reverse binding publishes the same price from Hiero to a receiver on Besu, with the same checks.

### OR2 — a later price replaces the stored one

```yaml case
id: OR2
title: "oracle relay ({source} -> {destination}): a later publish replaces the stored price with a newer timestamp"
roles:
  source:      { requires: [role:clpr/endpoint, interface:evm] }
  destination: { requires: [role:clpr/endpoint, interface:evm], schedule: [clpr-service:native/hcn] }   # Hiero on PR-type plans; any pair of endpoints could run it
tags: [class:happy, usecase:clpr/oracle-relay]
status: { lifecycle: implemented }
```

**Asserts.** A second publish, after the stored one, carries a strictly newer source timestamp. The destination emits `PriceUpdated` with the new price, and `getPrice()` returns the new price with the new timestamp. The wrong outcome is the old price kept after a newer one has arrived.

**Rationale.** A feed is a sequence of updates. The receiver must accept each strictly newer price in turn, not only the first one.

**Worked example.** Besu → Hiero, after `OR1` stored 4200000000 at T. `publishPrice(4300000000)` carries T' > T. The receiver emits `PriceUpdated(4300000000, T')`, and `getPrice()` returns 4300000000 and T'.

### OR3 — a stale price is refused, and the stored price is kept

```yaml case
id: OR3
title: "oracle relay ({source} -> {destination}): a price with a non-newer timestamp is rejected with StalePrice and the stored price is kept"
roles:
  source:      { requires: [role:clpr/endpoint, interface:evm] }
  destination: { requires: [role:clpr/endpoint, interface:evm], schedule: [clpr-service:native/hcn] }   # Hiero on PR-type plans; any pair of endpoints could run it
tags: [class:failure-ack, usecase:clpr/oracle-relay]
status:
  lifecycle: implemented
  gaps:
    - { summary: "StalePrice itself isn't observed: the case asserts the APPLICATION_ERROR reply and the kept price. OR4 checks the error by name, on an EVM receiver" }
```

**Asserts.** One source transaction publishes two prices, and both `PricePublished` events carry the same timestamp, which is newer than the stored one. The first price's reply is SUCCESS, and the second's is APPLICATION_ERROR. Afterwards `getPrice()` returns the first price and its timestamp, not the second price. The wrong outcomes are the second price overwriting the first, and a SUCCESS reply for a price the receiver refused.

**Rationale.** A receiver that accepted equal timestamps could be made to flip between two prices published at the same instant. The refusal must reach the publisher as an application error, and it must not disturb the price already stored.

**Worked example.** Besu → Hiero. One transaction calls `publishPrice(4400000000)` and then `publishPrice(4500000000)`, both at timestamp T''. The first is stored, with reply status 0. The second reverts `StalePrice` on Hiero and is answered with status 1. `getPrice()` returns 4400000000 at T''.

### OR4 — the receiver's StalePrice guard

```yaml case
id: OR4
title: "oracle relay ({source} -> {destination}): a price is accepted and the receiver then reverts StalePrice for a timestamp that is not newer"
roles:
  source:      { requires: [role:clpr/endpoint, interface:evm] }
  destination: { requires: [role:clpr/endpoint, clpr-service:solidity, interface:evm] }   # eth_call to onClprMessage made as the ClprService
routes:                                      # set explicitly: a price is delivered over these legs before the guard is checked
  - { name: out,  from: source,      to: destination }
  - { name: back, from: destination, to: source }
schedule: [clpr-service:native/hcn]   # one endpoint is Hiero on PR-type plans; any source could run it
varies: [destination.vm]
varyReason: "The guard runs inside OracleReceiver on the destination; the delivery before it only sets the stored timestamp, and OR1 covers that delivery"
tags: [class:reject-sync, usecase:clpr/oracle-relay]
status: { lifecycle: implemented }
```

**Asserts.** A published price arrives: `PriceUpdated` on the destination, and `getPrice()` returns it with its source timestamp T. Then an eth_call to the receiver's `onClprMessage`, made as the `ClprService` with a payload stamped T, reverts `StalePrice(T, T)`. One stamped T−1 reverts `StalePrice(T−1, T)`. One stamped T+1 returns empty bytes.

**Rationale.** `OR3` shows a stale price refused end to end, but it sees only the reply's status. This case names the error and its arguments at the receiver, and shows where the line between stale and fresh falls: equal is stale, one second newer is fresh.

**Worked example.** Hiero → Besu. `publishPrice(7700000000)` on Hiero is stored on Besu at T. On Besu, an eth_call from the `ClprService`'s address to `onClprMessage`, with payload `abi.encode(1, T)`, reverts `StalePrice(T, T)`. With `abi.encode(1, T−1)` it reverts `StalePrice(T−1, T)`, and with `abi.encode(1, T+1)` it returns `0x`.
