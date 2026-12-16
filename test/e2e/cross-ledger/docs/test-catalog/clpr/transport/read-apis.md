---
area: clpr/read-apis
owner: unassigned
defaults:
  roles:
    ledger: { requires: [role:clpr/endpoint, clpr-service:solidity, interface:evm] }   # read through its ClprService views
  routes: []                                   # reads only; a case that sends sets its legs
---
# CLPR read APIs — test specification

## Description

A CLPR service exposes what setup configured through its read APIs: its own ledger configuration and its hash, each channel and the peer configuration it holds, its endpoint manifest and the cached copy of each peer's, its endpoints, connectors and counts, its economic configuration, and the messages it has queued. The `RA` cases read each value setup wrote back through every API that exposes it, and check that the two ledgers of a channel agree where both expose the same thing.

Hiero exposes CLPR state only through its `getLedgerConfiguration` and `getEndpointManifest` queries. Hiero's channels, its connectors and its copy of the EVM ledger's configuration have no query, so the cases that read them read the EVM side only.

Out of scope: how each value is computed and stored inside `ClprService`, which `smart-contracts/`' Foundry tests cover in process, and inside Hiero's native service, which `hiero-consensus-node`'s tests cover. A manifest change reaching a peer is in [`endpoint-manifest.md`](endpoint-manifest.md).

## Design

- **Roles.** The ledger whose APIs are read, and, for the cases that compare two ledgers or send a message, the peer at the other end of its channel. `RA1` reads each ledger, Hiero through its query and Besu through its view; the other cases read a ledger with the Solidity `ClprService`, Besu. `RA3` and `RA4` read a Hiero peer through its queries. `RA8` sends to a peer's application on the ledger's channel to it, and any peer can answer. The cases that read one ledger read the values setup registered on a pair the run wired it into, its pair with Hiero when it has one: that channel's connector, and the endpoint its relay registered. Besu and Besu2 are equivalent ledgers, so those cases run once, on Besu.
- **Expected values.** Each expected value is what setup configured or registered: the ledger configurations that init pushed to each ledger, the economic configuration it set on Besu, the connector it registered, and the endpoint Besu's relay registered.
- **Isolation.** Every case but `RA8` only reads. Other areas register connectors on the same service concurrently, so `RA7` reads the counts and the logs it compares them with at one block. `RA8` sends one message of its own, from an application it deploys for itself to the peer's, and reads it by its message ID.
- **What a pass proves.** Each value reads back unchanged through every API that exposes it, each hash a service publishes covers every field it summarizes, and Besu's copy of Hiero's configuration and manifest names the same service as Hiero itself.
- **Verification.** `ClprService` views on Besu, read with calls; Hiero's `getLedgerConfiguration` and `getEndpointManifest` queries; and, for `RA7`, the service's `ChannelCompleted`, `ConnectorRegistered` and `ConnectorDeregistered` logs.

## Cases

### RA1 — a ledger's configuration reads back

```yaml case
id: RA1
title: "{ledger} getLedgerConfiguration returns what init pushed"   # a test per ledger
requires: [env:local]                        # env:local: it expects the configuration this run's init gave the ledger; another deployment initializes its own
roles:
  # Hiero through its query over HAPI, Besu through its view. It needs interface:hapi only where the ledger is
  # native/hcn; a role's requirements can't be conditional, and declaring it would drop the Besu binding.
  # interface:evm leaves out a ledger without an EVM, which has no ledger-level configuration.
  ledger: { requires: [role:clpr/endpoint, interface:evm] }
tags: [class:conformance, probe]   # probe: one read per ledger shows its CLPR service holds the configuration init gave it
status: { lifecycle: implemented }
```

**Asserts.** The ledger's `getLedgerConfiguration` returns protocol version 1, the ledger's CAIP-2 chain ID, its own service address, and the throttles init configured. On Besu it also returns a non-zero configuration timestamp and an empty trust anchor and trust anchor ID.

**Rationale.** A peer verifies every bundle against the configuration a ledger publishes, so the configuration must be exactly what was configured. Hiero's native service and the EVM service publish it through different APIs, and this case reads both.

**Worked example.** Hiero's `getLedgerConfiguration` returns protocol version 1, the chain ID Hiero derives at genesis (`eip155:<contracts.chainId>`), the service address init pushed, and its throttles. Besu's returns protocol version 1, Besu's CAIP-2 chain ID, the `ClprService` address, 100 messages per bundle, 16,384 payload bytes per message, 1,000,000 gas per message and a queue depth of 1,024, among the other throttles.

### RA2 — the configuration hash covers every field

```yaml case
id: RA2
title: "{ledger} getLedgerConfigurationHash covers every field of getLedgerConfiguration"
tags: [class:conformance]
status: { lifecycle: implemented }
```

**Asserts.** `getLedgerConfigurationHash` equals the keccak-256 of the ABI encoding of all seven fields `getLedgerConfiguration` returns: protocol version, chain ID, service address, configuration timestamp, throttles, trust anchor and trust anchor ID.

**Rationale.** Peers compare configurations by hash. A hash that leaves out a field lets that field change without any peer noticing.

**Worked example.** On Besu, the seven fields `getLedgerConfiguration` returns, ABI-encoded in order and hashed with keccak-256, give exactly the value `getLedgerConfigurationHash` returns.

### RA3 — the channel holds the peer's configuration

```yaml case
id: RA3
title: "{ledger}'s channel to {peer} holds {peer}'s own configuration, and its hash covers it"
roles:
  ledger: { requires: [role:clpr/endpoint, clpr-service:solidity, interface:evm] }
  peer:   { requires: [role:clpr/endpoint, clpr-service:native/hcn, interface:hapi] }   # its configuration, from Hiero's getLedgerConfiguration query
distinct: [[ledger, peer]]
tags: [class:conformance]
status: { lifecycle: implemented }
```

**Asserts.** `getChannel` returns the channel's ID, status ACTIVE, and the peer's chain ID, service address and throttles exactly as the peer's own `getLedgerConfiguration` reports them. `getChannelPeerConfigHash` equals the keccak-256 of the ABI encoding of the channel's chain ID, peer service address, peer configuration timestamp, peer throttles, trust anchor and trust anchor ID.

**Rationale.** A ledger verifies its peer's bundles against the configuration its channel holds, so that copy must match what the peer publishes.

**Worked example.** On Besu, `getChannel` for the channel to Hiero returns ACTIVE, Hiero's chain ID and service address, and Hiero's throttles. The hash of those fields equals `getChannelPeerConfigHash`.

### RA4 — both ledgers name the same service in the peer's manifest

```yaml case
id: RA4
title: "{peer} getEndpointManifest and {ledger}'s cached copy name the same service"
roles:
  ledger: { requires: [role:clpr/endpoint, clpr-service:solidity, interface:evm] }    # holds the cached copy
  peer:   { requires: [role:clpr/endpoint, clpr-service:native/hcn, interface:hapi] } # publishes its own manifest, read with Hiero's queries
distinct: [[ledger, peer]]
tags: [class:conformance]
status: { lifecycle: implemented }
```

**Asserts.** The peer's `getEndpointManifest` is finalized and names the peer's own service address. The ledger's `getPeerEndpointManifest` for the channel names the same service address, at a version of 1 or more.

**Rationale.** The ledger's relay finds the peer through the cached copy, so the copy must name the peer's service. The copy's version and endpoints follow the peer's manifest as bundles carry it, which [`endpoint-manifest.md`](endpoint-manifest.md) checks.

**Worked example.** Hiero's `getEndpointManifest` is finalized and names Hiero's service address. Besu's `getPeerEndpointManifest` for the channel names the same address, at version 1 or later.

### RA5 — the ledger's own manifest and endpoint registry agree

```yaml case
id: RA5
title: "{ledger} getEndpointManifest, endpointCount and getEndpointEntry agree with the relay's registration"
requires: [env:local]                        # env:local: the owner admitted the relay with no bond
tags: [class:conformance]
status: { lifecycle: implemented }
```

**Asserts.** `getEndpointManifest` names the ledger's own service address, and `endpointCount` equals the number of endpoints it lists. `getEndpointEntry` for the relay's signing address has status LIVE, a bond of 0, and the endpoint the relay registered, and the manifest lists that endpoint. An unknown address has status NONE.

**Rationale.** A relay registers itself with `registerEndpoint` and stays PENDING until the owner admits it, and peers dial only what the manifest lists. The registry and the manifest are two views of the same endpoints, and they must agree.

**Worked example.** On Besu, `getEndpointManifest` names the `ClprService` address, and `endpointCount` matches its endpoint list. The relay's entry is LIVE, with a bond of 0 and the address and port 9545 of the relay's gRPC Service, and the manifest lists that endpoint. A random address reads as NONE.

### RA10 — the manifest lists every relay that serves the ledger

```yaml case
id: RA10
title: "{ledger} getEndpointManifest lists every relay that serves it, and each serves every channel"
requires: [env:local]                        # env:local: the relays that serve the ledger are the ones setup installed for it
tags: [class:conformance]
status: { lifecycle: implemented }
```

**Asserts.** For each relay that serves the ledger, `getEndpointEntry` for the relay's signing address has status LIVE, and `getEndpointManifest` lists the endpoint the relay registered. Each of those relays' resolved configuration serves every channel the ledger has: it discovers channels, or it lists each one.

**Rationale.** A manifest is service-wide: every endpoint it lists is offered to every peer for every channel. A relay that is missing from it is never dialed, and a listed relay that serves only some channels answers a sync for any other with an empty reply, which the dialer counts as a success, so that channel slows down at random and nothing fails.

**Worked example.** On Besu, the relay that serves it has a LIVE entry, and `getEndpointManifest` lists the address and port 9545 of that relay's gRPC Service. The relay's configuration discovers channels, so it serves the channel to Hiero and every other channel the ledger has.

### RA6 — a registered connector reads back

```yaml case
id: RA6
title: "getConnector and hasConnector return what setup registered"
requires: [env:local]                        # env:local: the connector has never been slashed
tags: [class:conformance]
status: { lifecycle: implemented }
```

**Asserts.** `getConnector` for the channel's connector returns its ID, the connector contract setup registered, the account that registered it as admin, the stake setup locked, and a slash count of 0. `hasConnector` is true for it and false for an unknown ID, and `getConnector` for the unknown ID reverts with `ClprConnectorNotFound`.

**Rationale.** A connector authorizes and pays for a channel's messages. The service must report exactly the connector that was registered, and refuse to report one that wasn't.

**Worked example.** On Besu, `getConnector` returns the registered connector contract, the registering account as admin, a locked stake of 0.01 ETH and a slash count of 0. A random 32-byte ID gives `hasConnector` false, and `getConnector` reverts with `ClprConnectorNotFound`.

### RA7 — counts match the service's logs

```yaml case
id: RA7
title: "channelCount and connectorCount match the channels and connectors the service has logged"
tags: [class:conformance]
status: { lifecycle: implemented }
```

**Asserts.** At one block, `channelCount` equals the number of `ChannelCompleted` logs the service has emitted, which is more than zero, and `connectorCount` equals the number of `ConnectorRegistered` logs minus the number of `ConnectorDeregistered` logs.

**Rationale.** The counts are what an indexer or an operator reads to size the service, and they must track the events that change them, through registrations and deregistrations alike.

**Worked example.** At the current Besu block, the service's logs hold several `ChannelCompleted` events, and `channelCount` at that block equals their number. `connectorCount` at that block equals the `ConnectorRegistered` events less the `ConnectorDeregistered` events.

### RA8 — a queued message reads back until its reply prunes it

```yaml case
id: RA8
title: "getMessage holds an outbound DATA message until its reply prunes it"
roles:
  ledger: { requires: [role:clpr/endpoint, clpr-service:solidity, interface:evm] }   # sends, and reads getMessage
  peer:   { requires: [role:clpr/endpoint, interface:evm], schedule: [clpr-service:native/hcn] }   # hosts the application that answers; Hiero on PR-type plans, any peer could run it
routes:
  - { name: out,  from: ledger, to: peer }     # the message
  - { name: back, from: peer,   to: ledger }   # its reply
distinct: [[ledger, peer]]
tags: [class:conformance]
status: { lifecycle: implemented }
```

**Asserts.** The send's receipt holds a `MessageQueued` of type DATA on the channel. At the send's block, `getMessage` for that message ID returns a payload that contains the sent data, the sender's connector as `connectorIdForReply`, and a non-zero running hash, while `getMessage` for the channel's next message ID returns an empty payload. Once the reply has arrived, `getMessage` for the message returns an empty payload and a zero `connectorIdForReply`.

**Rationale.** A service keeps an outbound message until its reply arrives, because it needs the message to route the reply to the right connector. After that it must prune the message, or every message ever sent stays in state.

**Worked example.** An echo application deployed on Besu for the case sends `read-apis <binding> <time>` to Hiero's application on the channel. At the send's block, `getMessage` returns that payload with the channel's connector for the reply, and the next message ID reads empty. After Besu's application emits `ResponseReceived`, `getMessage` for the message returns an empty payload and a zero connector.

### RA9 — the economic configuration reads back

```yaml case
id: RA9
title: "getEconomicConfig and getFeeToken return what init configured"
requires: [env:local]                        # env:local: it expects the economic configuration this run's init set; another deployment sets its own
roles:
  ledger: { requires: [role:clpr/endpoint, clpr-service:solidity, interface:evm, fee:native] }   # getFeeToken is the zero address: fees in the native coin
tags: [class:conformance]
status: { lifecycle: implemented }
```

**Asserts.** `getEconomicConfig` returns exactly the economic configuration init set, field for field, and `getFeeToken` returns the zero address, meaning fees are paid in the native coin.

**Rationale.** The economic configuration sets what a connector pays for each message and what endpoints and connectors must stake. A value that reads back differently from what was set changes every charge the service makes.

**Worked example.** On Besu, `getEconomicConfig` returns a message execution cost of 0.001 ETH, an endpoint margin of 10%, a minimum locked stake and endpoint bond of 0, a base penalty of 0.01 ETH, and the other fields as init set them. `getFeeToken` returns the zero address.
