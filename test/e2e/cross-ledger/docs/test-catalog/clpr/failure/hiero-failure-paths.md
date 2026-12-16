---
area: clpr/hiero-failure-paths
owner: unassigned
defaults:
  roles:
    hiero: { requires: [role:clpr/endpoint, clpr-service:native/hcn, interface:hapi, interface:evm] }   # the ledger every transaction is submitted to (hapi); its EVM hosts the connector contract the cases name (evm)
  routes: []                                   # every rejection is synchronous, on Hiero
---
# CLPR failure paths on Hiero — test specification

## Description

The `HP` cases check that Hiero's native CLPR service rejects each malformed or unauthorized CLPR transaction with the response code that names the problem, and that it answers a Besu sender with a failure reply when it can't deliver. They cover the channel transactions (`HP2`, `HP4`–`HP6`), the connector transactions (`HP8`, `HP10`–`HP14`, `HP17`), and the CONNECTOR_NOT_FOUND and CONNECTOR_UNDERFUNDED replies Hiero sends back to Besu (`HP15`, `HP16`).

The same failures on the Solidity service are in [`failure-cases.md`](failure-cases.md): `FC1` is a connector the source doesn't have, refused before anything is queued, where `HP15` is a connector the source has and Hiero doesn't. Closing a real channel, and a second close of a closed one, are in [`../transport/channel-close.md`](../transport/channel-close.md).

Out of scope: response codes no handler returns (CLPR_CHAIN_ID_IMMUTABLE, CLPR_INVALID_CONNECTOR_ADDRESS, CLPR_INVALID_ENDPOINT_SIGNATURE), and the handlers' validation order and state transitions, which `hiero-consensus-node`'s own tests cover in process. The cases here assert the code a user's transaction actually ends with.

## Design

- **Roles.** The transactions are submitted to Hiero from a user account above 0.0.1000, never a system account, except `ClprDeleteChannel`, which only the treasury or a system admin may submit. `ClprCreateConnector` is also signed by the connector's own key, which its ID is derived from. They name the shared channel, which setup created between Hiero and another endpoint, and its connector. `HP15` and `HP16` send from Besu to Hiero on the Besu↔Hiero channel, which other cases share.
- **Isolation.** The cases that name the shared channel or connector replay setup's own channel ID or connector key and salt, so they are rejected before any state changes. Every other case uses fresh identities: a random channel ID, or connectors of its own on the shared channel. `ClprDeleteChannel` from an ordinary account names a random channel ID, so a regression that let it through could not close the shared one. A connector contract that can't pay is an application deployed for the cases on Hiero's EVM, holding no hbar.
- **Order.** The Hiero-only cases build on each other: `HP11` creates a connector whose Hiero contract holds no hbar, `HP13` tries to delete it from another account, and `HP17` deletes it. Where `HP11` hasn't created it, `HP13` and `HP17` first create it the same way, so neither depends on `HP11` running first. `HP15` and `HP16` run after them, each through a connector of its own.
- **What a pass proves.** Each transaction ends with exactly the named response code. A different code, a precheck failure where a handler code is expected (or the other way round), or a timeout fails the case.
- **Verification.** The transaction's final response code on Hiero, and for `HP15` and `HP16` the `status` argument of the Besu application's `onClprResponse` (CONNECTOR_NOT_FOUND 2, CONNECTOR_UNDERFUNDED 3), matched to the `MessageQueued` the send emitted.

## Cases

### HP2 — creating an existing channel again

```yaml case
id: HP2
title: "create-channel: the shared channel again -> CLPR_CHANNEL_ALREADY_EXISTS"
tags: [class:reject-sync]
status: { lifecycle: implemented }
```

**Asserts.** `ClprCreateChannel` for the ID of a channel that already exists ends with CLPR_CHANNEL_ALREADY_EXISTS, and the channel is unchanged.

**Rationale.** A second creation must not overwrite a live channel's verifier or configuration.

**Worked example.** The deployer submits `ClprCreateChannel` for the shared channel's ID, with Besu's QBFT verifier, a random salt and peer verifier, and a one-byte configuration proof. It ends with CLPR_CHANNEL_ALREADY_EXISTS.

### HP4 — creating a channel with a verifier that isn't a contract

```yaml case
id: HP4
title: "create-channel: a verifier that is not a contract -> CLPR_INVALID_VERIFIER_CONTRACT"
tags: [class:reject-sync]
status: { lifecycle: implemented }
```

**Asserts.** `ClprCreateChannel` that names an ordinary account as the verifier ends with CLPR_INVALID_VERIFIER_CONTRACT.

**Rationale.** The verifier is what every later bundle on the channel is checked against. A channel must not be created with one that can't verify.

**Worked example.** The deployer submits `ClprCreateChannel` for a random channel ID with the deployer account as the verifier. It ends with CLPR_INVALID_VERIFIER_CONTRACT.

### HP5 — closing a channel from an ordinary account

```yaml case
id: HP5
title: "delete-channel: an ordinary account -> AUTHORIZATION_FAILED at precheck"
tags: [class:reject-sync]
status: { lifecycle: implemented }
```

**Asserts.** `ClprDeleteChannel` paid by an ordinary user account fails with AUTHORIZATION_FAILED.

**Rationale.** Closing a channel is privileged. An ordinary account must not be able to close a channel other applications depend on.

**Worked example.** The deployer account submits `ClprDeleteChannel` for a random channel ID. It fails with AUTHORIZATION_FAILED.

### HP6 — closing a channel that doesn't exist

```yaml case
id: HP6
title: "delete-channel: a channel that does not exist -> CLPR_CHANNEL_NOT_FOUND"
tags: [class:reject-sync]
status: { lifecycle: implemented }
```

**Asserts.** `ClprDeleteChannel` from the treasury for a channel ID Hiero doesn't have ends with CLPR_CHANNEL_NOT_FOUND.

**Rationale.** With authorization out of the way, the handler must still refuse an unknown channel rather than create or close something.

**Worked example.** The treasury (0.0.2) submits `ClprDeleteChannel` for a random channel ID. It ends with CLPR_CHANNEL_NOT_FOUND.

### HP8 — creating an existing connector again

```yaml case
id: HP8
title: "create-connector: the shared connector again -> CLPR_CONNECTOR_ALREADY_EXISTS"
tags: [class:reject-sync]
status: { lifecycle: implemented }
```

**Asserts.** `ClprCreateConnector` for the shared connector, from setup's key and salt, ends with CLPR_CONNECTOR_ALREADY_EXISTS.

**Rationale.** A second creation must not replace a live connector's contract, stake or admin.

**Worked example.** The connector ID derived from setup's operator key and salt equals the shared connector's ID. Creating it again on the shared channel, with a new contract, ends with CLPR_CONNECTOR_ALREADY_EXISTS.

### HP10 — creating a connector on a channel that doesn't exist

```yaml case
id: HP10
title: "create-connector: a channel that does not exist -> CLPR_CHANNEL_NOT_FOUND"
tags: [class:reject-sync]
status: { lifecycle: implemented }
```

**Asserts.** `ClprCreateConnector` on a channel ID Hiero doesn't have ends with CLPR_CHANNEL_NOT_FOUND.

**Rationale.** A connector authorizes and pays for messages on one channel. It can't exist without that channel.

**Worked example.** A new key creates a connector on a random channel ID. The transaction ends with CLPR_CHANNEL_NOT_FOUND.

### HP11 — creating a connector on a non-contract and with too little stake, then a valid creation

```yaml case
id: HP11
title: "create-connector: a non-contract, too little stake, then accepted"
tags: [class:reject-sync]
status: { lifecycle: implemented }
```

**Asserts.** On the shared channel, `ClprCreateConnector` for a new connector ends with CLPR_INVALID_CONNECTOR_CONTRACT when the connector contract is an ordinary account, and with CLPR_INSUFFICIENT_STAKE with a locked stake of one tinybar. Neither rejection claims the connector ID, so the same connector with a contract and the minimum stake then ends with SUCCESS.

**Rationale.** Each check guards something a delivery relies on: code to call back into, and stake to slash. A channel accepts each connector ID once, so a rejection must leave the ID unclaimed. Otherwise one bad transaction would cost its owner the connector.

**Worked example.** A new key creates a connector on the shared channel whose contract is a freshly deployed application holding no hbar. Its creations end with CLPR_INVALID_CONNECTOR_CONTRACT (the deployer account as the contract), CLPR_INSUFFICIENT_STAKE (stake 1), then SUCCESS (stake 1 hbar, admin key the deployer's).

### HP12 — deleting a connector that doesn't exist

```yaml case
id: HP12
title: "delete-connector: a connector that does not exist -> CLPR_CONNECTOR_NOT_FOUND"
tags: [class:reject-sync]
status: { lifecycle: implemented }
```

**Asserts.** `ClprDeleteConnector` for a connector ID Hiero doesn't have on the shared channel ends with CLPR_CONNECTOR_NOT_FOUND.

**Rationale.** Deleting a connector pays a stake out. It must refuse a connector with no stake behind it.

**Worked example.** The deployer deletes a random connector ID on the shared channel, with itself as the stake recipient. It ends with CLPR_CONNECTOR_NOT_FOUND.

### HP13 — deleting another account's connector

```yaml case
id: HP13
title: "delete-connector: another account's connector -> INVALID_SIGNATURE (admin key unsigned)"
tags: [class:reject-sync]
status: { lifecycle: implemented }
```

**Asserts.** `ClprDeleteConnector` for `HP11`'s connector, paid and signed only by a different user account that names itself as the stake recipient, fails with INVALID_SIGNATURE, because the connector's admin key hasn't signed it.

**Rationale.** A connector's stake belongs to its admin. Anyone else who could delete it could take the stake.

**Worked example.** A new user account with its own key, funded with 10 hbar, submits `ClprDeleteConnector` for `HP11`'s connector with itself as the recipient. It fails with INVALID_SIGNATURE.

### HP14 — deleting a connector whose admin key is empty

```yaml case
id: HP14
title: "delete-connector: a connector whose admin key is empty -> CLPR_CONNECTOR_UNAUTHORIZED"
tags: [class:reject-sync]
status: { lifecycle: implemented }
```

**Asserts.** A connector created with an empty key list as its admin key (SUCCESS) can't be deleted: `ClprDeleteConnector` for it ends with CLPR_CONNECTOR_UNAUTHORIZED.

**Rationale.** An empty key list is a valid key that no signature satisfies. A connector without a usable admin must stay rather than let any payer delete it.

**Worked example.** A new key creates a connector on the shared channel with the admin key `Key{key_list: {}}`. The deployer then deletes it, and the transaction ends with CLPR_CONNECTOR_UNAUTHORIZED. The connector and its 1 hbar stake stay.

### HP15 — a connector Hiero doesn't have

```yaml case
id: HP15
title: "a connector Hiero does not have -> CONNECTOR_NOT_FOUND"
roles:
  source:      { requires: [role:clpr/endpoint, clpr-service:solidity, interface:evm] }   # creates the connector and sends from an application on its EVM
  destination: { requires: [role:clpr/endpoint, clpr-service:native/hcn] }                # nothing is submitted to it: it only answers
routes:
  - { name: out,  from: source,      to: destination }   # the message
  - { name: back, from: destination, to: source }        # the reply
distinct: [[source, destination]]
tags: [class:failure-ack]
status: { lifecycle: implemented }
```

**Asserts.** A message sent from Besu through a connector created on Besu but not on Hiero is queued (`MessageQueued`), and the sending application's `onClprResponse` for that message ID receives CONNECTOR_NOT_FOUND.

**Rationale.** Each ledger keeps its own connectors. When the destination has no matching connector, nobody pays for the delivery, so the destination must answer rather than drop the message.

**Worked example.** A new key creates a connector with `createConnector` on Besu's `ClprService`, on the Besu↔Hiero channel, with the minimum locked stake. A freshly deployed application on Besu sends `hiero-failure-paths` through it to an address on Hiero. Besu's application receives CONNECTOR_NOT_FOUND for that message.

### HP16 — a connector whose Hiero contract can't pay

```yaml case
id: HP16
title: "a connector whose Hiero contract cannot pay -> CONNECTOR_UNDERFUNDED"
roles:
  source:      { requires: [role:clpr/endpoint, clpr-service:solidity, interface:evm] }                   # creates the connector and sends from an application on its EVM
  destination: { requires: [role:clpr/endpoint, clpr-service:native/hcn, interface:hapi, interface:evm] }   # the connector is created through its native API (hapi), backed by a contract on its EVM (evm)
routes:
  - { name: out,  from: source,      to: destination }
  - { name: back, from: destination, to: source }
distinct: [[source, destination]]
tags: [class:failure-ack]
status: { lifecycle: implemented }
```

**Asserts.** A message sent from Besu through a connector that both ledgers have, but whose contract on Hiero holds no hbar, is queued, and the sending application's `onClprResponse` for that message ID receives CONNECTOR_UNDERFUNDED.

**Rationale.** Hiero charges the destination connector's contract for each delivery. When it can't pay, Hiero must answer CONNECTOR_UNDERFUNDED rather than run the application on credit.

**Worked example.** A new key creates a connector with `ClprCreateConnector` on Hiero, on the Besu↔Hiero channel, whose contract is a freshly deployed application holding 0 hbar. It creates the connector with the same salt on Besu, so the ID is the same on both. Besu's application sends through it to an address on Hiero and receives CONNECTOR_UNDERFUNDED.

### HP17 — its admin deletes the connector

```yaml case
id: HP17
title: "delete-connector: its admin deletes the connector"
tags: [class:happy]
status: { lifecycle: implemented }
```

**Asserts.** `ClprDeleteConnector` for `HP11`'s connector, signed by its admin key, ends with SUCCESS.

**Rationale.** The control for `HP13` and `HP14`: the same transaction from the right signer succeeds, so those rejections are about authorization, not a connector that can't be deleted at all.

**Worked example.** The deployer account, whose key is the connector's admin key, deletes `HP11`'s connector with itself as the stake recipient. It ends with SUCCESS.
