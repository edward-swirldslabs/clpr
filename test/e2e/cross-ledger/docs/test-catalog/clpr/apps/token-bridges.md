---
area: clpr/token-bridges
owner: unassigned
defaults:
  roles:
    source:      { requires: [role:clpr/endpoint, interface:evm] }   # the source bridge and its tokens are contracts the case deploys and drives
    destination: { requires: [role:clpr/endpoint, interface:evm] }   # so are the destination bridge and its tokens
  routes:
    - { name: out,  from: source,      to: destination }   # the bridge message
    - { name: back, from: destination, to: source }        # its reply
  distinct: [[source, destination]]
---
# CLPR token bridges — test specification

## Description

Three documented CLPR use cases move a fungible token between ledgers, each with a source bridge that calls `ClprService.sendMessage` with `abi.encode(token, amount, recipient)` and a destination bridge that acts on it in `onClprMessage`:

- **Lock and wrap** (`TB1`–`TB3`). `WrapLockBridge.bridge(token, amount, recipient)` escrows the token on the source, adds it to `locked(token)` and emits `TokensLocked`. `WrapMintBridge` mints the wrapped token registered for it to the recipient and emits `TokensMinted`, or reverts `NoWrappedToken(sourceToken)` if none is registered. Only the bridge may mint the wrapped token (`NotBridge`), and only the `ClprService` may deliver (`NotClprService`).
- **Lock and unlock** (`TB4`–`TB7`). `PoolLockBridge.bridge` escrows the canonical token on the source. `PoolUnlockBridge` pays the registered destination token out of a pool funded by `depositToPool`, and emits `TokensUnlocked`. It reverts `NoUnlockableToken(sourceToken)` for a token with no registered destination token, and `InsufficientPool(destToken, available, requested)` for more than the pool holds. Only its owner may register tokens (`NotOwner`).
- **Burn and mint** (`TB8`, `TB9`). `BurnBridge.bridge` burns the token on the source and emits `TokensBurned`. `MintTokenBridge` mints the token mapped to it on the destination and emits `TokensMinted`, or reverts `NoMintableToken(sourceToken)`. The two ledgers' combined supply is unchanged.

A destination revert reaches the source as an `APPLICATION_ERROR` reply. The transfers run between two endpoints, on the pair's main channel.

Out of scope: the transport itself. Delivery, replies, bundles and proofs belong to the transport areas, such as [`../transport/pingpong.md`](../transport/pingpong.md) and [`../failure/failure-cases.md`](../failure/failure-cases.md), and to the own tests of `ledgers/evm/`, `core/endpoint/` and the hiero-consensus-node repository. The demo applications' own logic is the demos', including what a source bridge does after an application error: the demos only record the reply, so a refused transfer's tokens stay escrowed or burned on the source.

## Design

- **Roles.** A source bridge and a destination bridge, each a contract on its endpoint's EVM. Lock and wrap and lock and unlock run from either endpoint to the other. Burn and mint runs both ways, with one burnable token, one burn bridge and one mint bridge on each ledger, so both directions share the same two tokens. Each mint bridge maps the peer's token to its own. A case that checks a destination revert by name makes an eth_call to the destination bridge's `onClprMessage` as the `ClprService`, which needs a destination with an EVM `ClprService`. `TB3` and `TB7` send no message: they run on such a destination alone.
- **Replies.** Each source bridge implements `onClprResponse` and emits `ResponseObserved(messageId, status)` for every reply. This is an addition to the demos, so a case can read the reply's status at the source.
- **Isolation.** Each use case deploys its own bridges and tokens, once per direction, and that direction's cases run on them in order; burn and mint deploys once for both directions. `TB3` and `TB7` deploy the destination bridge and tokens they check. A case that needs an unregistered token deploys a new one. Every transfer pays a fresh random recipient, so a recipient's balance starts at zero. Supplies, pool balances and holder balances are asserted as deltas from a read taken at the start of the case.
- **Amounts.** All the tokens have 18 decimals. Lock and wrap moves 250 tokens. Lock and unlock funds the pool with 1,000 and moves 300. Burn and mint moves 125.
- **What a pass proves.** A delivered transfer credits exactly the amount sent to exactly the recipient named, and the source holds or destroys exactly that amount: escrowed and counted in `locked`, or burned. A refused transfer credits nothing and moves no supply or pool on the destination, and the source hears an application error.
- **Verification.** `TokensLocked` or `TokensBurned` in the source receipt. `TokensMinted` or `TokensUnlocked` on the destination, matched by recipient. `balanceOf` and `totalSupply` on both ledgers. `locked(token)` on the source bridge and `poolBalance(token)` on the pool. `ResponseObserved` at the source, matched by message ID. The custom errors and their arguments, from the eth_calls and static calls.

## Cases

### TB1 — lock and wrap

```yaml case
id: TB1
title: "lock and wrap ({source} -> {destination}): the source token is escrowed and the wrapped token is minted to the recipient"
roles:
  source:      { requires: [role:clpr/endpoint, interface:evm], schedule: [clpr-service:native/hcn] }   # Hiero on PR-type plans; any pair of endpoints could run it
  destination: { requires: [role:clpr/endpoint, interface:evm] }
tags: [class:happy, usecase:clpr/token-bridge-lock-and-wrap]
status: { lifecycle: implemented }
```

**Asserts.** `bridge` emits `TokensLocked` with the token, the amount and the recipient. On the source, the bridge holds the amount, the sender's balance falls by it, `locked(token)` is the amount, and the token's supply is unchanged: locked, not burned. On the destination, `TokensMinted` names the recipient, the registered wrapped token, the amount and the source token. The recipient holds the amount of the wrapped token, and the wrapped supply rises by exactly the amount. The source's reply is SUCCESS.

**Rationale.** Lock and wrap is the bridge for a token that exists only on the source. The wrapped supply must match what is escrowed, one for one, or the wrapped token is unbacked.

**Worked example.** Hiero → Besu. The sender holds 1,000 DEMO on Hiero and bridges 250 to a fresh recipient. The lock bridge on Hiero holds 250 DEMO, `locked(DEMO)` is 250, the sender is down 250, and DEMO's supply is unchanged. On Besu, `TokensMinted` names the recipient, wDEMO, 250 and DEMO. The recipient holds 250 wDEMO, and wDEMO's supply is up 250. `ResponseObserved` reports status 0.

### TB2 — no wrapped token registered

```yaml case
id: TB2
title: "lock and wrap ({source} -> {destination}): a token with no registered wrapped token is answered with an application error and mints nothing"
roles:
  source:      { requires: [role:clpr/endpoint, interface:evm], schedule: [clpr-service:native/hcn] }   # Hiero on PR-type plans; any pair of endpoints could run it
  destination: { requires: [role:clpr/endpoint, interface:evm] }
tags: [class:failure-ack, usecase:clpr/token-bridge-lock-and-wrap]
status: { lifecycle: implemented }
```

**Asserts.** Bridging a token that has no wrapped token registered on the destination is answered at the source with APPLICATION_ERROR. The recipient holds no wrapped token, and the wrapped supply is unchanged. The wrong outcomes are a SUCCESS reply, and a mint of the registered wrapped token for an unregistered source token.

**Rationale.** The destination must refuse a token it has no mapping for, rather than mint something else, and the refusal must reach the source.

**Worked example.** Hiero → Besu. The sender bridges 250 of a new token, NOWRAP, that Besu has no mapping for. `WrapMintBridge` reverts `NoWrappedToken`, and `ResponseObserved` on Hiero reports status 1. The recipient holds 0 wDEMO, and wDEMO's supply hasn't moved.

### TB3 — the wrap side's guards

```yaml case
id: TB3
title: "lock and wrap (on {destination}): the destination reverts NoWrappedToken / NotClprService / NotBridge where the demo does"
roles:
  destination: { requires: [role:clpr/endpoint, clpr-service:solidity, interface:evm] }   # eth_call to onClprMessage made as the ClprService
routes: []                                   # nothing is sent: eth_calls and static calls on the destination
distinct: []
varies: [destination.vm]
varyReason: "Checks the destination bridge and the wrapped token by eth_call and static calls; no CLPR message is sent"
tags: [class:reject-sync, usecase:clpr/token-bridge-lock-and-wrap]
status: { lifecycle: implemented }
```

**Asserts.** An eth_call to `WrapMintBridge.onClprMessage`, made as the `ClprService` with a payload for an unknown token, reverts `NoWrappedToken(unknownToken)`. The same call for the registered token returns empty bytes. The same call made from an EOA reverts `NotClprService`. `mint` on the wrapped token, called from an EOA, reverts `NotBridge`.

**Rationale.** The wrapped token is only as sound as the two guards in front of its mint. Only the `ClprService` may deliver to the mint bridge, and only the mint bridge may mint. Either guard missing would let anyone mint unbacked wrapped tokens.

**Worked example.** On Besu, a mint bridge and wDEMO, with a source token address registered for wDEMO. An eth_call from the `ClprService`'s address with `abi.encode(<random address>, 250e18, recipient)` reverts `NoWrappedToken(<random address>)`. With the registered token's address it returns `0x`. A static call of that payload from the sender reverts `NotClprService`, and the sender's static call to `wDEMO.mint(recipient, 1)` reverts `NotBridge`.

### TB4 — lock and unlock

```yaml case
id: TB4
title: "lock and unlock ({source} -> {destination}): the source token is escrowed and the destination pool pays the recipient"
roles:
  source:      { requires: [role:clpr/endpoint, interface:evm], schedule: [clpr-service:native/hcn] }   # Hiero on PR-type plans; any pair of endpoints could run it
  destination: { requires: [role:clpr/endpoint, interface:evm] }
tags: [class:happy, usecase:clpr/token-bridge-lock-and-unlock]
status: { lifecycle: implemented }
```

**Asserts.** The pool starts at its funded balance. `bridge` emits `TokensLocked`, and the destination emits `TokensUnlocked` naming the recipient, the destination token, the amount and the source token. The recipient holds the amount of the destination token. `poolBalance` falls by exactly the amount, and the pool bridge's actual token balance equals its `poolBalance`. The source's reply is SUCCESS. On the source, the lock bridge holds the amount, and `locked(token)` is the amount.

**Rationale.** Lock and unlock bridges between two tokens that both already exist, using liquidity rather than minting. The pool's books must match its holdings after every payout, and every payout must be matched by tokens escrowed on the source.

**Worked example.** Hiero → Besu. The pool holds 1,000 pDEMO. The sender bridges 300 CANON to a fresh recipient. On Besu, `TokensUnlocked` names the recipient, pDEMO, 300 and CANON. The recipient holds 300 pDEMO, and `poolBalance(pDEMO)` and the pool's pDEMO balance are both 700. `ResponseObserved` reports status 0. On Hiero, the lock bridge holds 300 CANON, and `locked(CANON)` is 300.

### TB5 — a request larger than the pool

```yaml case
id: TB5
title: "lock and unlock ({source} -> {destination}): a request larger than the pool is answered with an application error and pays nothing"
roles:
  source:      { requires: [role:clpr/endpoint, interface:evm], schedule: [clpr-service:native/hcn] }   # Hiero on PR-type plans; any source could run it
  destination: { requires: [role:clpr/endpoint, clpr-service:solidity, interface:evm] }   # the reply is the main check; the revert's name and arguments come from an eth_call made as the ClprService
tags: [class:failure-ack, usecase:clpr/token-bridge-lock-and-unlock]
status: { lifecycle: implemented }
```

**Asserts.** Bridging one base unit more than the pool holds is answered at the source with APPLICATION_ERROR. The recipient gets nothing, and `poolBalance` is unchanged. An eth_call to `PoolUnlockBridge.onClprMessage`, made as the `ClprService` with the same payload, reverts `InsufficientPool(destToken, available, requested)` with the pool's balance and the requested amount. The wrong outcomes are a partial payout, and a pool balance that falls below zero or wraps.

**Rationale.** A liquidity bridge can run dry. A request it can't fill must fail cleanly at the destination and be reported back, never paid in part.

**Worked example.** Hiero → Besu, after `TB4` left 700 pDEMO in the pool. The sender bridges 700 CANON plus 1 base unit. `ResponseObserved` reports status 1, the recipient holds 0 pDEMO, and the pool still holds 700. The eth_call reverts `InsufficientPool(pDEMO, 700e18, 700e18 + 1)`.

### TB6 — no destination token registered

```yaml case
id: TB6
title: "lock and unlock ({source} -> {destination}): a source token with no registered destination token is answered with an application error"
roles:
  source:      { requires: [role:clpr/endpoint, interface:evm], schedule: [clpr-service:native/hcn] }   # Hiero on PR-type plans; any source could run it
  destination: { requires: [role:clpr/endpoint, clpr-service:solidity, interface:evm] }   # the reply is the main check; the revert's name comes from an eth_call made as the ClprService
tags: [class:failure-ack, usecase:clpr/token-bridge-lock-and-unlock]
status: { lifecycle: implemented }
```

**Asserts.** Bridging a token that has no registered destination token is answered at the source with APPLICATION_ERROR. The recipient gets nothing, and `poolBalance` is unchanged. An eth_call to `PoolUnlockBridge.onClprMessage`, made as the `ClprService` with the same payload, reverts `NoUnlockableToken(sourceToken)`.

**Rationale.** The pool must pay out only for tokens it has been told are equivalent. An unregistered token must not draw on another token's liquidity.

**Worked example.** Hiero → Besu. The sender bridges 300 of a new token, NOUNLOCK. `ResponseObserved` reports status 1, the recipient holds 0 pDEMO, and the pool is unchanged. The eth_call reverts `NoUnlockableToken(NOUNLOCK)`.

### TB7 — funding the pool, and registration is owner-only

```yaml case
id: TB7
title: "lock and unlock (on {destination}): depositToPool credits the pool and only the owner can register tokens"
roles:
  destination: { requires: [role:clpr/endpoint, clpr-service:solidity, interface:evm] }   # reads a revert by static call: decoded only on a network with an EVM ClprService, as a Hiero eth_call doesn't reliably return revert data
routes: []                                   # nothing is sent: a deposit and a static call on the destination
distinct: []
varies: [destination.vm]
varyReason: "depositToPool and registerToken run inside the pool bridge on the destination; no CLPR message is sent"
tags: [class:reject-sync, usecase:clpr/token-bridge-lock-and-unlock]   # the deposit is the setup; the refused registration is the check that matters
status: { lifecycle: implemented }
```

**Asserts.** `depositToPool(token, amount)` emits `PoolDeposited` with the amount, and `poolBalance(token)` rises by exactly that amount. `registerToken`, called by an account that isn't the owner, reverts `NotOwner(caller)`.

**Rationale.** The pool is the bridge's liquidity, and the token registry decides which tokens may draw on it. Deposits must be counted exactly, and the registry must be the owner's alone, or anyone could map a worthless token to the pool.

**Worked example.** On Besu, a pool bridge and pDEMO, both newly deployed by the sender. The sender mints 50 pDEMO and deposits them. `PoolDeposited` reports 50, and `poolBalance(pDEMO)` is 50 higher. A static call to `registerToken` from a fresh account reverts `NotOwner(<that account>)`.

### TB8 — burn and mint

```yaml case
id: TB8
title: "burn and mint ({source} -> {destination}): supply drops on the source and rises by the same amount on the destination"
schedule: [clpr-service:native/hcn]   # one endpoint is Hiero on PR-type plans; any pair of endpoints could run it
tags: [class:happy, usecase:clpr/token-bridge-burn-and-mint]
status: { lifecycle: implemented }
```

**Asserts.** `bridge` emits `TokensBurned` with the amount and the recipient. The destination emits `TokensMinted` naming the mapped token, the recipient and the amount. The source token's supply falls by exactly the amount, and the destination token's supply rises by exactly the amount. The holder's balance falls by the amount, the burn bridge keeps nothing, and the recipient holds the amount. The two supplies together are unchanged. The source's reply is SUCCESS.

**Rationale.** Burn and mint is the bridge for a token that is native to both ledgers. Its invariant is that the supply across both ledgers is constant, so every burn must be matched by a mint of exactly the same amount, in both directions.

**Worked example.** Besu → Hiero. The holder mints and approves 125 bDEMO on Besu, then bridges 125 to a fresh recipient. `TokensBurned` reports 125. Besu's bDEMO supply is down 125, and Hiero's is up 125. The holder is down 125, the burn bridge holds 0, and the recipient holds 125 bDEMO on Hiero. The two supplies add up to what they did before. `ResponseObserved` reports status 0. The reverse binding bridges 125 bDEMO from Hiero to Besu, with the same checks.

### TB9 — no mintable token mapped

```yaml case
id: TB9
title: "burn and mint ({source} -> {destination}): a token with no mintable mapping is answered with an application error and mints nothing"
# No clpr-service requirement on the destination: the revert-name check by eth_call made as the ClprService runs only where the destination has an EVM ClprService; elsewhere the case asserts the reply and the destination alone.
schedule: [clpr-service:native/hcn]   # one endpoint is Hiero on PR-type plans; any pair of endpoints could run it
tags: [class:failure-ack, usecase:clpr/token-bridge-burn-and-mint]
status: { lifecycle: implemented }
```

**Asserts.** Bridging a token that has no mapping on the destination is answered at the source with APPLICATION_ERROR. The recipient holds none of the destination token, and its supply is unchanged. Where the destination is an EVM `ClprService`, an eth_call to `MintTokenBridge.onClprMessage`, made as the `ClprService` with the same payload, reverts `NoMintableToken(sourceToken)`.

**Rationale.** The mint bridge must mint only the token mapped to the one burned. An unmapped token must be refused, not minted as some other token, and the source must hear about it.

**Worked example.** Hiero → Besu. The holder bridges 125 of a new token, UNMAP, which Besu has no mapping for. `ResponseObserved` on Hiero reports status 1. The recipient holds 0 bDEMO on Besu, and Besu's bDEMO supply hasn't moved. The eth_call reverts `NoMintableToken(UNMAP)`. The Besu → Hiero binding checks the same reply, balance and supply.
