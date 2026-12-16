---
area: clpr/endpoint-manifest
owner: unassigned
defaults:
  roles:
    source:      { requires: [role:clpr/endpoint, clpr-service:solidity, interface:evm] }   # admits an endpoint with updateEndpointManifest and reads getEndpointManifest
    destination: { requires: [role:clpr/endpoint, interface:evm] }                          # caches the source's manifest, which a ledger without an EVM keeps no readable copy of
  routes:
    - { name: out,  from: source,      to: destination }   # the bundle that carries the manifest proof
    - { name: back, from: destination, to: source }        # the reply
  distinct: [[source, destination]]
---
# CLPR endpoint manifest propagation — test specification

## Description

Each ledger publishes an endpoint manifest: the relay endpoints its peers may dial, with a version that rises on every change. A peer keeps a cached copy of it per channel. When a ledger's manifest is newer than the version its peer has acknowledged, the next bundle it sends that peer carries a proof of the manifest, and the peer verifies the proof and applies the manifest to its cached copy. A ledger whose peer's copy is behind keeps syncing until the peer catches up, so a copy that never catches up keeps the channel syncing for good, and each submission that makes no progress costs the ledger that submits it.

The `EM` cases check that path end to end, in both directions: an owner's on-chain manifest change reaches the peer through an ordinary bundle (`EM1`); an EVM ledger's verifier for Hiero reads Hiero's manifest out of the proof Hiero issues (`EM2`); an EVM ledger's copy of Hiero's manifest reaches the version Hiero publishes (`EM3`); and a channel that has caught up goes quiet, with Hiero's node paying for no failed CLPR transaction (`EM4`).

The manifests and cached copies that setup leaves on Besu ↔ Hiero are read back in [`read-apis.md`](read-apis.md).

Out of scope: the manifest's admission rules, bonds and versioning inside `ClprService` and inside Hiero's native service, which `ledgers/evm/`' Foundry tests and `hiero-consensus-node`'s tests cover in process; and the relay's choice of when to attach a manifest proof, which `core/endpoint/`'s tests cover.

## Design

- **Roles.** The source publishes the manifest, and the destination caches it on its channel to the source.
  - `EM1` changes the source's manifest, so its source has the Solidity `ClprService`, whose owner can admit an endpoint. Its destination is any CLPR endpoint: Besu2, or Hiero. Besu → Besu2 and Besu2 → Besu are equivalent, so it runs once between them.
  - `EM2`, `EM3` and `EM4` have Hiero as the source and Besu as the destination. Nothing an operator sends changes Hiero's manifest, so these cases take the manifest Hiero has, which Hiero builds from its nodes' own endpoints once the network is up.
- **Isolation.** `EM1` admits an endpoint for a fresh random registrant, so each run advances the version again, and compares versions with the values read at the start of the case. Every round trip runs on the pair's `main` channel between applications the case deploys for itself. `EM4` counts what Hiero's node pays for across the whole network, so it holds only on a network this run alone uses, with no other suite sending while it watches.
- **What a pass proves.**
  - `EM1`: the destination's copy reaches exactly the version the source now publishes, which it can only learn from a proof in a bundle the source's side sent.
  - `EM2`: the destination's verifier, given the state proof Hiero's `getEndpointManifest` returns, returns that manifest: its version, its service address and its endpoints.
  - `EM3`: after a round trip, the destination's copy is at the version Hiero publishes, with Hiero's endpoints.
  - `EM4`: a channel whose sides are current costs nothing while it is quiet.
- **Verification.**
  - Besu: `getEndpointManifest()` and `getPeerEndpointManifest(channelId)` views, and the verifier's `verifyConfig`, all read with calls.
  - Hiero: its `getEndpointManifest` query (the manifest, whether it is finalized, and its state proof); its channel's `endpoint_manifest_version` and `endpoint_manifest`, read from the `CLPR_CHANNELS` state changes in its block stream, since Hiero has no channel query; and the transactions its node account paid for, with their response codes and fees, from Mirror Node's REST API.

## Cases

### EM1 — a manifest change reaches the peer

```yaml case
id: EM1
title: "an on-chain manifest advance on A propagates to B's cached peer manifest via a real bundle proof"
requires: [env:local]                        # env:local: each run admits an endpoint and advances the source's manifest, for every peer
tags: [class:happy]
status:
  lifecycle: implemented
```

**Asserts.** After the source's owner admits an endpoint with `updateEndpointManifest`, the source's `getEndpointManifest().version` is higher than before. A round trip from the source to the destination completes, with the message delivered and a reply with status SUCCESS. The destination's cached copy of the source's manifest on their channel then has exactly the source's new version, and lists endpoints.

**Rationale.** Peers find a ledger's relays through its manifest, so a manifest change that never reaches them strands the new endpoints. Propagation rides on ordinary traffic, with no separate seeding step, so it can only be shown by changing a manifest on one live ledger and watching the other. Hiero verifies an EVM ledger's manifest proof with its own verifier, so a destination of each kind checks a different verifier.

**Worked example.** Besu → Hiero. Besu's owner calls `updateEndpointManifest` to admit `10.0.0.99:9999` for a random registrant, and Besu's manifest version rises. Besu's application sends `PING:<binding>:EM1:<time>` to Hiero's, which replies with the ping as its payload, status SUCCESS. Within 90 seconds, a write of the channel to Hiero's `CLPR_CHANNELS` state carries `endpoint_manifest_version` equal to Besu's new version, with a non-empty `endpoint_manifest`. Besu → Besu2 reads Besu2's `getPeerEndpointManifest` instead.

### EM2 — the EVM ledger's verifier reads Hiero's manifest proof

```yaml case
id: EM2
title: "{destination}'s verifier for {source} reads {source}'s manifest out of the proof its getEndpointManifest returns"
roles:
  source:      { requires: [role:clpr/endpoint, clpr-service:native/hcn, interface:hapi] }   # publishes the manifest, read with Hiero's query
  destination: { requires: [role:clpr/endpoint, clpr-service:solidity, interface:evm] }      # its verifier for the source checks the proof
routes:
  - { name: out, from: source, to: destination }   # the proof the destination's verifier checks
tags: [class:conformance]
status: { lifecycle: implemented }
```

**Asserts.** The source's `getEndpointManifest` is finalized. The destination's verifier for the source, called with `verifyConfig(<the source's configuration>, 0x0, <the state proof getEndpointManifest returned>)`, doesn't revert, and the endpoint manifest it returns has the version, service address and endpoints that `getEndpointManifest` returned. The wrong outcome is a revert such as `VerifyFailed("manifest leaf missing")`, or a manifest that differs from Hiero's.

**Rationale.** An EVM ledger learns Hiero's manifest only from a proof of Hiero's state, both when a channel opens and in every bundle that carries a newer one. The verifier finds the manifest in the proof by the identifier Hiero writes it under, so a verifier that looks under another identifier never sees it: channel creation with a real proof reverts, and every manifest a bundle carries is skipped as unknown. Calling the verifier with the proof Hiero issues today checks the two against each other, without opening a channel.

**Worked example.** Hiero's `getEndpointManifest` returns version 2, Hiero's service address, one endpoint (the node's address and port, its TLS certificate and its account), finalized, with its state proof. Besu's Hiero verifier's `verifyConfig`, given Hiero's configuration, a zero channel ID and that proof, returns a manifest of version 2 naming the same service and the same endpoint.

### EM3 — the EVM ledger's copy of Hiero's manifest catches up

```yaml case
id: EM3
title: "after a round trip, {destination}'s cached copy of {source}'s manifest is the version {source} publishes"
roles:
  source:      { requires: [role:clpr/endpoint, clpr-service:native/hcn, interface:hapi] }   # publishes the manifest, read with Hiero's query
  destination: { requires: [role:clpr/endpoint, clpr-service:solidity, interface:evm] }      # its cached copy is read with getPeerEndpointManifest
tags: [class:happy]
status: { lifecycle: implemented }
```

**Asserts.** A round trip from the source's application to the destination's completes, with the message delivered and a reply with status SUCCESS. Within 90 seconds, the destination's `getPeerEndpointManifest(channelId)` reaches the version the source's `getEndpointManifest` returns, and lists the same endpoints. The wrong outcome is a copy that stays at an older version, so the source treats its manifest as stale on the destination indefinitely.

**Rationale.** A channel opens before Hiero's manifest is final, so the destination's first copy can be older than what Hiero publishes. Hiero then attaches its manifest to the bundles it sends until the destination reports the current version. A copy that never catches up strands the endpoints Hiero publishes and keeps Hiero syncing the channel for as long as it stays open.

**Worked example.** Hiero's application sends `PING:<binding>:EM3:<time>` to Besu's, which replies with status SUCCESS. Hiero's `getEndpointManifest` returns version 2 with one endpoint. Within 90 seconds, Besu's `getPeerEndpointManifest` for the channel returns version 2 with that endpoint.

### EM4 — a channel that has caught up goes quiet

```yaml case
id: EM4
title: "once {source}'s channel to {destination} is quiet, {source}'s node pays for no failed CLPR transaction"
roles:
  source:      { requires: [role:clpr/endpoint, clpr-service:native/hcn, interface:hapi] }   # its node account submits the bundles it receives, and pays for them
  destination: { requires: [role:clpr/endpoint, clpr-service:solidity, interface:evm] }
requires: [env:local]                        # env:local: the count covers every channel the node serves, so nothing else may be sending
tags: [class:conformance, slow, known-issue]
status: { lifecycle: implemented }
```

**Asserts.** After a round trip from the source to the destination completes and 20 seconds pass, the source's node account pays, over the next 60 seconds, for no CLPR transaction whose response code is a failure. The wrong outcome is a steady stream of `ClprSubmitBundle` transactions failing with `CLPR_NO_PROGRESS`, about one per sync tick, each charged to the node.

**Rationale.** A Hiero node submits the bundles it receives as transactions its own account pays for, and a submission that makes no progress fails with `CLPR_NO_PROGRESS` and is charged anyway. A side that believes its peer holds an out-of-date manifest syncs on every tick until the peer catches up, so a manifest that never applies drains the node account at a constant rate while the channel carries no traffic at all. The drain shows only in what the node pays for, not in whether messages are delivered.

**Worked example.** Hiero's application sends `PING:<binding>:EM4:<time>` to Besu's, which replies with status SUCCESS. Twenty seconds later, a 60-second window opens. Mirror Node lists no failed CLPR transaction paid for by node account 0.0.3 with a consensus time in the window, where a channel whose copy is stale shows about 60 `CLPRSUBMITBUNDLE` transactions failing with `CLPR_NO_PROGRESS`.

### EM5 — a manifest change on Hiero reaches the EVM ledger

```yaml case
id: EM5
title: "a manifest advance on {source} propagates to {destination}'s cached copy via a real bundle proof"
roles:
  source:      { requires: [role:clpr/endpoint, clpr-service:native/hcn, interface:hapi] }   # publishes the manifest, read with Hiero's query
  destination: { requires: [role:clpr/endpoint, clpr-service:solidity, interface:evm] }      # its cached copy is read with getPeerEndpointManifest
tags: [class:happy]
status:
  lifecycle: proposed
  deferred: "nothing an operator sends advances Hiero's manifest: a new version comes only from a node publishing a changed endpoint, which takes a node restart, or from a roster change across an upgrade, and the harness does neither"
```

**Asserts.** After the source's manifest advances to a new version, a round trip from the source to the destination completes, and within 90 seconds the destination's `getPeerEndpointManifest(channelId)` has the new version and lists the endpoint that changed.

**Rationale.** `EM3` shows the destination's copy reaching the version Hiero had when the channel opened. A later change on Hiero, the way a production network changes when a node moves or joins, must reach the destination the same way, through the next bundle.

**Worked example.** Hiero's node restarts with a new CLPR endpoint port and publishes it; Hiero's `getEndpointManifest` moves from version 2 to version 3. Hiero's application sends a ping to Besu's, which replies with status SUCCESS. Within 90 seconds, Besu's `getPeerEndpointManifest` for the channel returns version 3, listing the new port.
