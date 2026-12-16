---
area: clpr/connector-economics
owner: unassigned
defaults:
  roles:
    source:      { requires: [role:clpr/endpoint, clpr-service:solidity, interface:evm, fee:native] }
    destination: { requires: [role:clpr/endpoint, clpr-service:solidity, interface:evm, fee:native] }
  routes:
    - { name: out,  from: source,      to: destination }   # the message
    - { name: back, from: destination, to: source }        # the reply
  distinct: [[source, destination]]
---
# CLPR connector economics — test specification

## Description

The `CE` cases check what the Solidity `ClprService` does with the money behind a message: the connector that pays for a delivery, the penalties for a connector that can't or won't pay, the connector's control over what it sends, its stake, the pending withdrawals the service owes, and the economic configuration that sets the prices. A delivery is charged to the destination's connector and paid to whoever submitted the bundle (`CE1`). A connector that can't pay gets a CONNECTOR_UNDERFUNDED reply and is slashed on both ends (`CE2`), and one whose payment reverts or falls short is slashed while the message is still delivered (`CE3`). A connector whose inbound callback reverts is reported and still charged (`CE4`). A send the connector refuses, or whose authorization reverts or re-enters the service, is rejected at the source (`CE5`, `CE6`, `CE10`). A stake top-up adds exactly what is sent (`CE7`), a pending withdrawal is paid once (`CE8`), and only the owner can change the economic configuration (`CE9`).

The other failure replies, for an unknown connector and an application that reverts, are in [`failure-cases.md`](failure-cases.md).

Out of scope: the arithmetic of charging, slashing and banning in every configuration, which `smart-contracts/`' Foundry tests cover in process. The cases here check the same rules on deployed services, with the charge, the slash and the reply carried between two ledgers by real relays.

## Design

- **Roles.** A source and a destination, each a Solidity `ClprService` on an EVM ledger, joined by one channel with a relay on each side. The cases run Besu → Besu2. The source sends; the destination dispatches the message, charging or slashing its connector, and its reply comes back to the source.
- **Connectors.** Every case uses connectors created for it on the channel, on both ends, through `createConnector` with a fixed stake, each signed by a fresh operator key. Each is backed by a mock connector contract whose switches make its payment revert or fall short, its inbound callback revert, its authorization refuse, revert or re-enter the service. The destination's connector is funded with native value, or not, to set what it can pay.
- **Sending.** Messages go from an externally owned account on the source to an application deployed on the destination that accepts anything. A case finds its message by the `messageId` of the `MessageQueued` event in its send, then the destination's `MessageDispatched` and the source's `ReplyDelivered` for that message, and reads the events of the bundles that carried them.
- **Isolation.** No case slashes, switches or tops up a connector another suite sends through. A switch a case turns on is turned off in a `finally`, and the economic configuration a case changes is restored in a `finally`. The suite runs alone, from the service's owner, because the configuration it changes is the one every suite on the source reads.
- **What a pass proves.** The connector named in a delivery pays for it, or is penalised for not paying, by exactly the configured amounts, and the sender learns the outcome from the reply's status; the guards on sending, staking, withdrawing and configuring reject what they must, with the named error.
- **Verification.** The status in `MessageDispatched` and `ReplyDelivered`; `ConnectorCharged`, `ConnectorSlashed`, `ConnectorInboundCallbackFailed`, `ConnectorStakeToppedUp` and `EconomicConfigurationUpdated` filtered by connector key or channel; `getConnector`, `hasConnector`, `pendingWithdrawals` and `getEconomicConfig`; native balances; and revert names decoded from the service's errors.

## Cases

### CE1 — a funded connector pays for its delivery

```yaml case
id: CE1
title: "charges a funded connector for a delivery and pays the bundle submitter"
tags: [class:happy]
status: { lifecycle: implemented }
```

**Asserts.** The message is dispatched with SUCCESS. The bundle that dispatched it holds one `ConnectorCharged` for the destination's connector, with a positive amount paid to the account that submitted the bundle, and the connector's native balance falls by exactly that amount. The connector is not slashed.

**Rationale.** Charging the connector and paying the submitter is what makes relaying worth doing. A delivery that charges nobody, charges the wrong connector or pays the wrong account breaks the economics of every channel.

**Worked example.** Besu → Besu2, through a connector funded with 1 ETH on Besu2. Besu2's `MessageDispatched` reports SUCCESS, its bundle emits `ConnectorCharged(amount, recipient = the bundle's sender)`, and the connector's balance drops by `amount`.

### CE2 — an underfunded connector

```yaml case
id: CE2
title: "replies CONNECTOR_UNDERFUNDED and slashes both ends when the destination connector cannot pay"
tags: [class:failure-ack]
status: { lifecycle: implemented }
```

**Asserts.** A message through a connector whose destination side holds its stake and no funds is answered with CONNECTOR_UNDERFUNDED, in both the destination's `MessageDispatched` and the source's `ReplyDelivered`. The destination slashes its connector in the dispatching bundle, and the source slashes its own when the reply arrives: one `ConnectorSlashed` each, with the configured base penalty (capped at the stake), slash count 1 and the ban the configuration implies. A connector that isn't banned keeps its stake less the penalty.

**Rationale.** A destination must not run an application on credit, and a connector that sends messages it can't pay for must cost its operator something on both ledgers. The sender learns why the message wasn't run.

**Worked example.** Besu → Besu2, through a connector created with a 0.5 ETH stake on both ends and unfunded on Besu2. Besu2 dispatches with CONNECTOR_UNDERFUNDED and emits `ConnectorSlashed(penalty = min(basePenalty, stake), newSlashCount = 1)`. Besu's `ReplyDelivered` carries CONNECTOR_UNDERFUNDED, and Besu emits the same slash for its connector.

### CE3 — a payment that reverts or falls short

```yaml case
id: CE3
title: "delivers but slashes a connector whose payment reverts or falls short"   # both faults, each through a connector of its own
tags: [class:fault]
status: { lifecycle: implemented }
```

**Asserts.** For each fault, through a connector of its own: the message is dispatched with SUCCESS, there is no `ConnectorCharged` for the connector, and the destination slashes it for a first offence, as in `CE2`.

**Rationale.** A funded connector that refuses to pay, or pays less than the charge, must not get a free delivery, and must not block the application it was carrying a message for.

**Worked example.** Besu → Besu2, through a funded connector whose payment is switched to revert, then through a second one whose payment is switched to pay one wei short. Each time Besu2 dispatches with SUCCESS, emits no `ConnectorCharged`, and emits `ConnectorSlashed` with slash count 1.

### CE4 — an inbound callback that reverts

```yaml case
id: CE4
title: "emits ConnectorInboundCallbackFailed when the connector's inbound callback reverts, and still charges it"
tags: [class:fault]
status: { lifecycle: implemented }
```

**Asserts.** The message is dispatched with SUCCESS, the connector is charged once, and the dispatching bundle emits one `ConnectorInboundCallbackFailed` for the channel and this message's received ID.

**Rationale.** The service notifies the destination's connector of each inbound message within a gas stipend. A connector whose callback fails must neither stop the delivery nor escape the charge, and the failure must be visible.

**Worked example.** Besu → Besu2, with the connector's inbound callback switched to revert. Besu2's bundle emits `MessageDispatched` (SUCCESS), `ConnectorCharged` and `ConnectorInboundCallbackFailed` for the message.

### CE5 — a send the connector refuses

```yaml case
id: CE5
title: "rejects a send the connector refuses to authorize"
routes: []                                   # refused at the source; nothing is queued
varies: [source.vm]
varyReason: "Decided by the source's ClprService before anything crosses the channel; the destination only holds the channel's other end"
tags: [class:reject-sync]
status: { lifecycle: implemented }
```

**Asserts.** `sendMessage` through a connector whose authorization returns false reverts with `ClprConnectorUnauthorized`.

**Rationale.** A connector pays for what it sends, so it decides what it sends. The service must ask it, and honour a refusal.

**Worked example.** On Besu, with the connector's authorization switched off, a static call of `sendMessage` on the channel reverts with `ClprConnectorUnauthorized`.

### CE6 — an authorization that reverts

```yaml case
id: CE6
title: "rejects a send whose authorization reverts"
routes: []                                   # refused at the source; nothing is queued
varies: [source.vm]
varyReason: "Decided by the source's ClprService before anything crosses the channel; the destination only holds the channel's other end"
tags: [class:reject-sync]
status: { lifecycle: implemented }
```

**Asserts.** `sendMessage` through a connector whose authorization reverts reverts with the connector's own reason, `Error("authorize revert")`.

**Rationale.** A failing authorization must reject the send, not be read as consent, and the connector's reason must reach the sender.

**Worked example.** On Besu, with the connector's authorization switched to revert, a static call of `sendMessage` reverts with `Error("authorize revert")`.

### CE7 — a stake top-up

```yaml case
id: CE7
title: "tops up a connector's stake by exactly the amount sent"
routes: []                                   # nothing is sent over the channel
varies: [source.vm]
varyReason: "Decided by the source's ClprService before anything crosses the channel; the destination only holds the channel's other end"
tags: [class:happy]
status: { lifecycle: implemented }
```

**Asserts.** `topUpConnectorStake` with a value equal to its amount emits `ConnectorStakeToppedUp` with that amount and the new stake, and `getConnector` reports the stake raised by exactly the amount. A top-up of zero reverts with `ClprInsufficientStake`, and one whose value differs from its amount with `ClprNativeValueMismatch`.

**Rationale.** A slashed connector restores its stake by topping up. The stake must rise by what was paid, no more and no less, and the amount must be backed by the value sent.

**Worked example.** On Besu, topping up a connector's 0.5 ETH stake by 0.05 ETH emits `ConnectorStakeToppedUp(0.05 ETH, 0.55 ETH)`. A top-up of 0, or of 0.05 ETH with 1 wei less attached, reverts.

### CE8 — a pending withdrawal

```yaml case
id: CE8
title: "pays a pending withdrawal out once, to the caller or to a recipient"
routes: []                                   # nothing is sent over the channel
varies: [source.vm]
varyReason: "Decided by the source's ClprService before anything crosses the channel; the destination only holds the channel's other end"
tags: [class:happy]
status: { lifecycle: implemented }
```

**Asserts.** An endpoint registration's bond, once the endpoint is removed, is owed to the registrant in `pendingWithdrawals`. `collectPendingTo` pays it to a fresh recipient, whose balance becomes exactly the bond, and zeroes the debt; `collectPending` pays the next one to the caller, whose balance rises by the bond less the transaction fee. With nothing owed, `collectPending` reverts with `ClprNothingToCollect`, and `collectPendingTo` the zero address with `ClprZeroRecipient`.

**Rationale.** Value the service can't push to its owner is held for collection. It must be collectable exactly once, and only to a real address.

**Worked example.** On Besu, a fresh account registers an endpoint with a bond of `minEndpointBond + 0.01 ETH` and removes it, so it is owed the bond. It collects to a random address, which then holds the bond; a second collect reverts. It does the same again, collecting to itself.

### CE9 — the economic configuration

```yaml case
id: CE9
title: "lets only the owner update the economic configuration, and applies the update"
routes: []                                   # nothing is sent over the channel
requires: [env:local]                        # it raises and restores the source's configuration, and asserts it whole
varies: [source.vm]
varyReason: "Decided by the source's ClprService before anything crosses the channel; the destination only holds the channel's other end"
tags: [class:reject-sync]
status: { lifecycle: implemented }
```

**Asserts.** `updateEconomicConfiguration` from an account that isn't the owner reverts with `OwnableUnauthorizedAccount(account)`, and an invalid configuration (a queue quota of 100%) with `ClprInvalidConfiguration`. From the owner, a raised `minEndpointBond` emits `EconomicConfigurationUpdated`, `getEconomicConfig` returns the new configuration, and an endpoint registration with the old minimum bond reverts with `ClprInsufficientBond`. The original configuration is then restored and read back.

**Rationale.** The economic configuration sets every price and penalty on the ledger. Only the owner may change it, a change must take effect at once, and an invalid one must be refused.

**Worked example.** On Besu, a random account's update reverts. The owner raises `minEndpointBond` by 1 ETH; registering with the old bond now reverts with `ClprInsufficientBond`. The owner restores the configuration.

### CE10 — a reentrant authorization

```yaml case
id: CE10
title: "rejects a send whose connector re-enters ClprService during authorization"
routes: []                                   # refused at the source; nothing is queued
varies: [source.vm]
varyReason: "Decided by the source's ClprService before anything crosses the channel; the destination only holds the channel's other end"
tags: [class:reject-sync]
status: { lifecycle: implemented }
```

**Asserts.** `sendMessage` through a connector whose authorization calls `sendMessage` on the service again reverts with the connector's reason, `Error("reentrant call failed")`: the service refused the inner call.

**Rationale.** The service calls out to an untrusted connector in the middle of a send. A connector must not be able to re-enter and queue messages from inside another's authorization.

**Worked example.** On Besu, the connector is armed to call `sendMessage` on the same channel while authorizing. A static call of `sendMessage` reverts with `Error("reentrant call failed")`.
