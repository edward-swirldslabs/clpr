---
area: clpr/hiero-compact-proof
owner: unassigned
defaults:
  roles:
    # The cases never reach the source's HAPI. HC2 captures its sync stream by splicing an observer into the
    # Solo HAPI Service of the native/hcn node this run brought up (env:local); no capability names Solo itself.
    source: { requires: [role:clpr/endpoint, clpr-service:native/hcn] }
    destination: { requires: [role:clpr/endpoint, clpr-service:solidity, interface:evm] }
  requires: [env:local]
  routes:
    - { name: out, from: source, to: destination }
    - { name: back, from: destination, to: source }
  distinct: [[source, destination]]
---
# Compact Hiero proofs — test specification

## Description

A Hiero channel using the compact EVM verifier advertises its bundle profile in its opaque trust anchor ID. This area checks bootstrap and live bidirectional message delivery on a stable single-node Hiero ledger. The relay submits the complete envelope that Hiero produced, including its compact signature.

## Design

The source runs the native Hiero CLPR service and the destination the Solidity CLPR service. The initial trust anchor is the hash of the hinTS verification key in the exact signed config proof used to complete the destination's channel. The sync stream is observed in both directions and successful destination transactions are decoded independently. Both round trips must succeed before their proof payloads can be counted. Key rotation and authority-only catch-up are separate scenarios.

## Cases

### HC1 — compact bootstrap anchors

```yaml case
id: HC1
title: "{destination} stores the raw key hash and tagged Hiero trust anchor ID"
tags: [class:conformance]
status: { lifecycle: implemented }
```

**Asserts.** The destination's channel stores the 32-byte bootstrap key hash as `trustAnchor` and exactly `0x01 || hash` as its 33-byte `trustAnchorId`.

**Rationale.** An untagged ID asks Hiero for a native proof that the compact verifier cannot accept. Hashing a later block's key would fail to check the channel's actual bootstrap choice.

**Worked example.** The config proof is signed by key K. The completed channel stores `keccak256(K)` and `0x01 || keccak256(K)`.

### HC2 — verbatim compact proofs in both round trips

```yaml case
id: HC2
title: "{source} and {destination} complete both round trips with unchanged Hiero envelopes"
tags: [class:happy, slow, usecase:clpr/bidirectional-messaging]
status: { lifecycle: implemented }
priority: P1
```

**Asserts.** A ping-pong initiated from each endpoint completes with the expected message and successful reply. Relay requests echo the full stored tagged ID. Every successful Hiero-origin `submitBundle` payload during the round trips exactly equals bytes observed leaving Hiero. The envelopes carry compact 2,344-byte signatures under the bootstrap key, require no provenance chain, and leave both anchor values unchanged. At least two successful submissions and a nonempty request capture are required.

**Rationale.** A relay that strips signatures, wraps native proofs, re-encodes an envelope, truncates the anchor ID or forwards the wrong payload must fail even if delivery otherwise succeeds.

**Worked example.** Hiero sends envelope A while delivering its own ping and envelope B while returning the reply to the destination's ping. The mined calls contain exactly A and B, and the requests carry the same 33 bytes stored at bootstrap.
