# Peer Sync Protocol

How endpoint-to-endpoint synchronization is implemented over gRPC. Spec §1.5 defines `ClprSyncPayload` (a single `{channel_id, bundle_payload}` message) and leaves the two-phase form unspecified at the wire level; `BundleRequest` / `BundleResponse` are **this implementation's** two-phase extension, pending the spec work. This doc describes the relay's runtime behavior around them.

Prerequisite: `docs/README.md`, `docs/architecture.md`.

## RPCs hosted

`ClprGrpcServer` serves both RPCs on one port (`grpc.port`, default 9545; plaintext unless `grpc.tlsEnabled` — see "Transport security" below), the port peers advertise in the endpoint manifest:

- **`sync`** (`ClprSyncService`) — a **two-phase bidirectional-streaming** RPC (`stream ClprSyncPayload → stream ClprSyncPayload`). Inbound bundles are accepted on the strength of proof verification.
- **`getLedgerConfiguration`** (`ClprInfoService`) — returns chain-verifiable public data.

`getLedgerConfiguration(...)` returns this ledger's current `ClprLedgerConfiguration` (protocol version, chain id, service address, throttles, endpoints) read from the on-chain ClprService at `CommitmentLevel.FINALIZED`, together with a proof-type-specific payload wrapper (`qbft_payload`, `sei_payload`, or `ethereum_pos`). Used for manual channel setup and by end-to-end tests to obtain the data needed to call `completeChannel` on a peer ledger. The request's optional `service_address` selects which local deployment to serve (empty → the single/primary one; a non-empty unknown address → `NOT_FOUND`; an empty selector with nothing registered yet → `UNIMPLEMENTED`). The `qbft_payload` carries the genesis + current block headers and the EIP-1186 account/storage proofs the peer's QBFT verifier needs to authenticate the configuration against the source ledger's state. Wiring: each channel's `ClprChannelHandler` constructs a `QbftLedgerConfigurationProvider`; `RelayInstance` builds a `GetLedgerConfigurationHandler.Resolver` that maps the request's `service_address` to the matching handler's provider, wrapped in a `GetLedgerConfigurationHandler` that pins `FINALIZED`. The QBFT providers (header and contract mode) read the head at `latest` for every commitment level: a QBFT block is final once committed, and Besu answers `-39001 Unknown block` for the `finalized` and `safe` tags; the configuration and proofs are still pinned to that head's block number. A provider that fails to read the local ledger is logged and answered with `UNAVAILABLE`.

For Ethereum post-Merge (proof-of-stake) sources, `EthereumPosLedgerConfigurationProvider` returns an `ethereum_pos` (`EthereumPosLedgerConfigurationPayload`) wrapper carrying a light-client **bootstrap + signed update** — the material a peer re-encodes into the on-chain `EthMainnetCodec.ConfigPayload` (see `EthereumPosConfigProofCodec`) to seed the channel's initial trust anchor. It is the sync-committee analog of `qbft_payload`/`sei_payload`: the provider is the only party with beacon access, so it ships everything needed and the peer's verifier checks the derivation rather than trusting it. The payload carries the **current** sync committee (period `P`, full pubkey set so the verifier can reconstruct the sync-aggregate non-signers) with the `anchor_header` and `current_sync_committee_branch` that open it under `anchor_header.state_root`; the `update_header` the current committee signed with its `sync_aggregate`, and the **next** committee (period `P+1`) with the `next_sync_committee_branch` that opens it under `update_header.state_root`; the chain-pinning `genesis_validators_root` and `fork_version`; the platform-neutral `ledger_configuration`; and the `code_hash` (`keccak256(eth_getCode)`) of the source ClprService the verifier pins so later bundles' account proofs must match. The peer's verifier opens both committees, BLS-checks that `current` signed `update_header`, and seeds the anchor as `{period(anchor_header.slot), current, next}` — the same `{P, P+1}` window the relay's committee-rotation path advances. The committee, header, branch, sync-aggregate, and non-signer-proof encodings are byte-for-byte those of a bundle rotation/delivery, so a config-seed committee and a later rotation committee are indistinguishable on the wire.

## The two-phase exchange

A bundle is no longer produced on a state-change trigger and cached; it is built **ad hoc** from the peer's request. One `sync` stream carries exactly three messages:

1. **Phase 1 (initiator → responder)** — `ClprSyncPayload{channel_id, bundle_request}`. The `BundleRequest` states what the initiator wants next and what it currently holds:
   - `current_received_message_id` — the initiator's current `receivedMessageId`; the responder serves messages from this value + 1.
   - `current_status` — the initiator's channel status.
   - `current_trust_anchor_id` — the initiator verifier's current trust anchor, so the responder can decide which validator-set hops to include.
   - `current_endpoint_manifest_version` (`uint64`) — the version of the **responder's** endpoint manifest that the initiator currently holds (from the initiator's on-chain `Channel.endpoint_manifest_version`), so the responder re-proves its manifest only when it has advanced.
2. **Phase 1 reply (responder → initiator)** — `ClprSyncPayload{channel_id, bundle_response, bundle_request}`. The responder builds a `bundle_response` answering the initiator's request (via `createBundle`) **and** attaches its own `bundle_request` (from its local chain state) so the initiator can serve it.
3. **Phase 2 (initiator → responder)** — `ClprSyncPayload{channel_id, bundle_response}`. The initiator answers the responder's request with a bundle built by its own `createBundle`. The responder submits it and completes the stream; there is no further reply.

`BundleResponse` carries a single opaque `bundle_payload` (the proof blob, interpreted only by the Channel's verifier contract). An empty payload is a responsive no-op (nothing to convey / nothing to submit).

## `createBundle` — building a bundle for a request

`BundleConstructor.createBundle(channelId, request)` (implemented by `StubBundleConstructor`, `QbftBundleConstructor`, `QbftContractModeBundleConstructor`, `EthereumPosBundleConstructor`) returns a `BundleWithConstructionMetadata` (the opaque `bundlePayload` plus the local `constructedAtHeight` it was proven against); the sync layer strips the metadata and assembles the wire `BundleResponse` from the payload. It is deterministic for a fixed `(request, local chain height)`, so repeated identical requests can be served from a small `BundleCache` without re-reading the chain. Caching is **not** done by each constructor: production wraps the chain-specific constructor in a `CachedBundleConstructor` decorator (wired in `ClprChannelHandler`) that probes a cheap head read **once** and uses that single probed height to key both the cache lookup and the store — deliberately **not** the delegate's `constructedAtHeight` (an independent chain read that can differ if the head advances mid-build, which would file the entry under a height no later probe reads back — a guaranteed miss). Each `createBundle` call:

1. Reads the local head at the configured `CommitmentLevel` (QBFT proves against the head).
2. Reads `ContractStateReader.readChannelState(channelId, blockTag)`. No record (PENDING / unregistered) → empty payload.
3. **Sender-side trim**: serves messages from `max(1, request.currentReceivedMessageId()+1)` up to `channel.nextMessageId()`.
4. Drives validator-set catch-up (hops) from `request.currentTrustAnchorId()`.
5. Attaches a local **endpoint-manifest proof** when the local manifest is newer than `request.currentEndpointManifestVersion()` — the shared `ManifestProofPolicy.manifestToAttach(stateReader, peerKnownVersion, blockTag)` decision (spec §4.2 Step 1b), so no codec can forget it. The peer-held version comes straight from the request; there is no local per-channel manifest-version cache.

### Progress criteria — when the payload is non-empty

`createBundle` returns an **empty** payload (the "no progress" signal) unless the request surfaces something the peer must act on. On the QBFT paths (`QbftBundleConstructor`, `QbftContractModeBundleConstructor`) a bundle is built when **any** of these holds; otherwise it is suppressed:

- **Pending messages** — one or more messages in the requested range (`request.currentReceivedMessageId()+1 … channel.nextMessageId()`).
- **Ack progress** — `channel.receivedMessageId() > 0`, i.e. there is a received-frontier advance to convey.
- **Trust-anchor catch-up** — the request's `currentTrustAnchorId` is behind the validator set that seals our current block, so hop headers must ride along (step 4). A pure trust-anchor rotation *does* trigger a bundle here, because the peer states its anchor in the request; there is no local push that could miss it.
- **Lifecycle status** — the channel is `CLOSING`/`DRAINED`, a transition the peer must receive even with no messages, acks, or hops.

None of these holding on an `ACTIVE` channel yields an empty payload. Crucially, a **manifest-only** advance is *not* on this list: the endpoint-manifest proof (step 5) is only *attached to* a bundle that is already being built for one of the reasons above — it is never the sole reason to construct one. `SeiBundleConstructor` applies the same "only send what the peer must act on" principle with its own per-format triggers (see the constructor for exact conditions).

> This supersedes the pre-pull "Bundle Progress Criteria" walkthrough that described a push-based `onStateChanged()` trigger; that path no longer exists.

## Inbound sync flow (responder side)

Path: `ClprSyncService.openSync → ClprSyncHandler.newSession → ClprSyncSession` (one stateful session per stream). `ClprSyncHandler` holds only a `ChannelLookup` and the shared metrics counters. Each inbound message resolves its channel by id — `channelLookup.findById(channelId)` returns the per-channel `ClprChannelOps` (that channel's bundle constructor, request constructor, inbound queue, and state reader); an unknown channel replies with an empty payload. PBJ's bidi pipeline drives delivery (it requests unbounded and does not subscribe the session — which nonetheless requests unbounded defensively in `onSubscribe`), so the session reacts in `onNext`:

- **Phase 1** (`handleRequest`): build `bundle_response = ops.bundleConstructor().createBundle(channelId, request.bundleRequest)` (build failures are logged and metered `grpc.sync.errors{reason=build_error}`, not fatal) and attach `bundle_request = ops.bundleRequestConstructor().createBundleRequest()`. Emit one reply.
- **Phase 2** (`handleFollowUp`): hand the peer's `bundle_response` payload to `ops.inboundBundleQueue().offer(payload, peer)` where `peer` is the `InboundSyncPeer` built from the stream's remote address (the transport does not authenticate the dialer), then complete the stream. That `InboundBundleQueue` implementation (wired in `ClprChannelHandler`) parses the payload with the per-channel `BundlePayloadCodec` (replay-trimmed against the local `receivedMessageId`), gates it on the per-channel `ThrottleEnforcer`, and calls `AccountTransactionSubmitter.submit(...)` — which **enqueues** on the signing account's serial worker and returns; the worker runs a read-only `eth_call` preview at send time and skips (no gas) anything the contract would revert.

A CLOSED (or absent) local channel drops the peer's response. The session is best-effort: a failed submission does not poison the exchange.

## Outbound sync flow (initiator side)

One `ChannelSyncTask` per configured channel, on its own virtual thread, driving that channel's `ClprChannelOps`. Each `executeSyncCycle()`:

1. **Read on-chain state** — `ops.contractStateReader().readChannelState(channelId, commitmentLevel)`. `CLOSED` → self-stop; `PENDING` (or no record) → idle. Any other live status (ACTIVE / PAUSED / CLOSING / DRAINED) keeps syncing.
2. **Pick peer** — `PeerSelector.selectPeer()`; if none (or the selected peer has no service endpoint), skip this cycle.
3. **Phase 1** — send `ClprSyncPayload{channelId, bundleRequest = ops.bundleRequestConstructor().createBundleRequest()}` via `ClprEndpointClient.sync(host, port, phase1, followUpFactory)`.
4. **Phase 2 (followUpFactory)** — from the peer's reply, if it carried a `bundle_request`, answer it with `ops.bundleConstructor().createBundle(channelId, peerReply.bundleRequest)`; send that as the phase-2 `bundle_response`, then half-close.
5. **Submit the peer's answer** — the peer's phase-1 reply `bundle_response` answers *our* request; a non-empty payload is handed to `ops.inboundBundleQueue().offer(payload, peer)` (the same parse / replay-trim / throttle / enqueue path as the responder's phase 2). An empty payload is a no-op.
6. **Record peer outcome** (`PeerSelector.recordSuccess` / `recordFailure`) and sleep `syncIntervalMs` (`ChannelSyncTask.DEFAULT_INTERVAL_MS` = 1000ms, uniform per channel).

The relay initiates every cycle (a cheap phase-1 request); whether a *bundle* is delivered is decided by `createBundle`'s suppress logic (an empty payload = no progress).

## Endpoint manifest

Each endpoint has its own `ClprEndpointManifest` (its admitted peer endpoints + service address) recorded on-chain. Two flows keep manifests current:

- **Sending our manifest**: when a peer's request reports (`current_endpoint_manifest_version`) an older version of our manifest than we hold locally, `createBundle` attaches a fresh manifest proof (`ManifestProofPolicy`), in each proof format's own wire shape (QBFT: an EIP-1186 storage proof of the manifest-commitment slot). Skipped when the peer is already current or our manifest has no service address yet.
- **Receiving a peer's manifest**: the peer's manifest is verified and stored on our chain. `EndpointManifestRefreshTask` polls the on-ledger peer endpoint manifest and, when its `version` advances (or on first observation), replaces the channel's `PeerEndpointCache` wholesale (spec §2.4.2). It reads only the manifest — no channel/queue state.

There is **no** `PeerManifestVersionCache`: the version each peer holds of our manifest arrives in its `BundleRequest`, and the version we hold of a peer's manifest is our own `Channel.endpoint_manifest_version` (sent in the request we build via `BundleRequestConstructor.createBundleRequest()`).

## Peer selection

`PeerSelector` tracks `PeerStats` per peer (keyed by `OutboundSyncPeer.peerKey()` — currently the advertised `(host, port)`, not `account_id`): `successCount`, consecutive `failureCount`, and an exponential-backoff deadline. Selection each cycle excludes peers currently inside their backoff window, then picks one by **weighted random** among the rest, weight = `successCount + 1.0` (a never-succeeded peer still has weight 1.0, so it is always eligible; peers with more past successes are favoured). If *every* peer is backed off it falls back to uniform-random over the full list rather than skipping the cycle. `recordFailure` applies exponential backoff (1s, 2s, 4s, … capped at 60s); `recordSuccess` increments `successCount`, resets `failureCount`, and clears the backoff. Source: `clpr-relay-sync/.../PeerSelector.java`, `PeerStats.java`. The candidate set comes from `PeerEndpointCache`, seeded at startup from the on-chain per-Channel peer endpoint manifest and replaced wholesale by `EndpointManifestRefreshTask` on a manifest-version advance (above). `PeerSelector` reads the cache live; `PeerStats` for a departed peer is left in place (never selected again).

## Proof handling — current state

- `StubBundleConstructor` builds a placeholder payload (`"CLPRSTUB"`-prefixed `ClprBundleContent`) from local channel state — no real crypto — so the two-phase flow can be exercised end-to-end against the test `StubClprVerifier`; the inbound side parses it with `StubProofCodec`.
- `QbftBundleConstructor` / `QbftContractModeBundleConstructor` / `SeiBundleConstructor` build real EIP-1186 / ICS-23 proofs against the local `ClprService` storage roots, authenticated on-chain by the Channel's `verifier` contract; the inbound side parses them with `QbftProofCodec` / `SeiProofCodec` (a peer Hiero ledger's proofs parse with `HieroProofCodec`). Hiero builds its own bundle and the relay submits it verbatim. The relay always forwards the channel's committed `trustAnchorId` unchanged in `BundleRequest.current_trust_anchor_id` (read fresh per request, so an accepted rotation is echoed next time). A 33-byte `0x01 || keccak256(hintsVk)` ID makes Hiero reply with a `HieroProof` v1 envelope (leading `0x08 0x01`): either field 2 (compact-signature `StateProof`, optionally with field 3, a provenance chain), or fields 3 + 4 (chain + block witness) — an *authority-only* bundle that only advances the trust anchor. `HieroProofCodec` reads messages/metadata from the inner `StateProof`; an authority-only bundle parses to zero messages and default (PENDING) metadata, so the submitter's empty-initial-state skip (ACTIVE only) does not drop it and the message cursor is unchanged. Malformed envelopes (wrong version, field 4 without field 3, out-of-order/duplicate/unknown fields, trailing bytes) are rejected before submission. An empty or untagged ID yields Hiero's native WRAPS-bearing `StateProof`, still handled. Dedup identity for envelopes covers the chain (and witness), so a repeated anchor advance is suppressed while a copy is still queued or in flight; a repeat arriving after the first has landed is not remembered, and is rejected by the gas-free preview (`InvalidAuthorityOnlyResult`) without being sent.
- `EthereumPosBundleConstructor` builds an Ethereum post-Merge (proof-of-stake) bundle: a sync-committee light-client attested header + BLS finality (`SyncAggregate` + non-signer proofs) sourced from a beacon (consensus-layer) node via `BeaconApiClient`, plus the EIP-1186 account/storage proofs at the attested execution block — verified by the Hiero-native `EthereumSyncCommitteeProofVerifier`. It is **stateless**: the remote verifier's sync-committee period comes from `request.currentTrustAnchorId()`, and a bundle advances the anchor by up to `beacon.maxRotationsPerBundle` periods per exchange (see the rotation-only catch-up note below). The inbound side parses it with `EthereumPosProofCodec` (verbatim — the light-client proof is not trimmable).

  The relay targets the **Gloas** ("Glamsterdam", EIP‑7732 ePBS) fork only; pre-Gloas (Capella…Fulu) light-client headers are not supported. Gloas removes the execution payload from the beacon block body, so the light-client header commits only to the execution **block hash**: the finalized-execution anchor (see `LightClientHeader` and `FinalizedExecution`) ships `[beacon, branch(11), evmHeaderRlp]` — the depth-11 branch (gindex 2856) under the finalized beacon `bodyRoot`, plus the canonical EVM block header. The execution block hash is **not** sent: the verifier re-derives it as `keccak256(evmHeaderRlp)`, uses that as the branch leaf, and then reads `state_root` from the (now-bound) header. The committee size is taken from each committee the beacon API returns (validated to be a power of two) and the period divisor is read from the chain's config spec, so a minimal-preset devnet works unchanged.

  The delivery also carries the `signatureSlot` (the slot the sync aggregate was produced in), so the verifier selects the signing committee and the BLS domain's fork version by `period(signatureSlot)` rather than the attested header's period — the two differ right at a sync-committee period boundary (attested header in the last slot of a period, signature in the next). A committee **rotation** never needs it (a committee update is valid only when the two periods already match); only the delivery can diverge, because it may be sourced from the bare finality update.

  **Rotation-only catch-up.** The wire payload is a top-level RLP list `[ rotations, delivery ]`. A peer no more than `beacon.maxRotationsPerBundle` periods behind is caught up and its message delivered in one bundle whose delivery anchors at the **current** finalized block. When a peer is further behind, the cap binds and a delivery would have to anchor at a *historical* finalized block — needing archive execution state and deadlocking a non-archive node. Instead the relay emits a **rotation-only** bundle: the single-element list `[ rotations ]` (the delivery item is omitted, not an empty placeholder), built from beacon light-client updates alone with no execution-state reads. It advances the peer's committee window by `maxRotationsPerBundle` periods; successive cycles repeat until the peer is within range, then a normal delivery lands against the current block. The on-chain verifier accepts `[ rotations ]` as an *authority-only* result (anchor advance, zero queue metadata, no messages/ack/manifest); `EthMainnetVerifier`/`BundleLib` recognise it by the zero `nextMessageId` (message ids start at 1). `EthereumPosProofCodec` decodes `[ rotations ]` as an empty bundle (no messages), submitted verbatim.

The construct side is chosen from the local network's `ProofType` and the parse side from the channel's `peerProofType`; both are exposed per channel through `ClprChannelOps` (`bundleConstructor()` outbound, `inboundBundleQueue()` inbound, the codec resolved in `ClprChannelHandler.codecFor`). `ProofType.Stub` is valid on both sides and used only for integration tests.

The wire format of `bundle_payload` is opaque to `clpr-relay-sync` and `clpr-relay-grpc-server`; the contract layer (`AccountTransactionSubmitter`, `submitBundle(bytes32,bytes)`) treats it as opaque bytes dispatched to the configured verifier.

## Transport security

**Inbound (server).** The gRPC port is plaintext by default. With `grpc.tlsEnabled=true` the same port is served over TLS (`ServerTls` → Helidon `Tls`), using the PEM certificate chain (`grpc.tlsCertificateChainFile`, leaf first) and unencrypted PEM private key (`grpc.tlsPrivateKeyFile`; RSA as PKCS#8 or PKCS#1, ECDSA as PKCS#8 only — SEC1 `BEGIN EC PRIVATE KEY` is rejected, see `configuration.md`). The key material is loaded when `ClprGrpcServer` is constructed, so a missing or malformed file fails startup before any traffic is accepted. TLS is server-authenticated only — no client certificate is requested, because bundle integrity and authenticity come from the verified state proofs, not the transport; TLS provides confidentiality. The files are read once; a rotated certificate needs a restart.

**A port speaks one transport.** A gRPC channel is either plaintext or TLS, and a peer cannot tell which a port serves from the manifest: `ClprEndpoint.tls_certificate` is being removed, and `ClprServiceEndpoint` carries only a numeric IP and a port. Clients therefore find out by trying. A plaintext-only client cannot reach a TLS-enabled port (this relay's, with `grpc.tlsEnabled=true`, included), so enable server TLS only once the peers that dial this relay can speak TLS.

**Outbound (client).** `ClprEndpointClient` follows `grpc.clientTlsMode`:

|         Mode          |                                                  Behaviour                                                   |
|-----------------------|--------------------------------------------------------------------------------------------------------------|
| `plaintext` (default) | Always plaintext. Cannot reach a TLS-only peer, e.g. a Hiero node serving its HAPI TLS port.                 |
| `auto`                | TLS first. If the peer turns out not to speak TLS, retry in plaintext. The answer is cached per `host:port`. |
| `tls`                 | TLS only. A plaintext peer is unreachable.                                                                   |

*Certificate acceptance (`PeerCertificateTrustManager`).* Over TLS a peer's certificate is accepted if either (1) the SHA-384 of its PEM text is in `grpc.clientTlsPinnedCertificateHashes` — the form Hedera publishes as `node_cert_hash` on the mirror node (`/api/v1/network/nodes`); `CertificateHashes` documents the exact encoding, and the hash of the **PEM text**, not of the DER, is what matches — or (2) its chain validates against the JDK default trust store (`cacerts`, or `-Djavax.net.ssl.trustStore`). Self-signed peers such as Hiero consensus nodes need a pin; peers with a publicly issued certificate need nothing. **No hostname check applies on either path**: peers are dialed by numeric IP (`ClprServiceEndpoint.ip_address`), which a certificate issued for a DNS name can never match, and Hiero certificates name only `127.0.0.1`. The CA path therefore shows that the peer holds *a* certificate from a trusted CA, not that it is the host dialed; bundle integrity does not rest on the transport, which provides confidentiality.

*What counts as "the peer does not speak TLS" (`auto`).* Only a failed TLS handshake that shows a non-TLS peer: the server answered with non-TLS bytes (`NotSslRecordException`, what a plaintext gRPC/Netty server does) or closed the connection during the handshake. These never fall back to plaintext: a rejected certificate (the peer *is* speaking TLS and we refused it), a refused connection, and a timeout. The failure log names the peer and, for a rejected certificate, the SHA-384 to pin if the peer is trusted.

*A peer that has answered over TLS is never downgraded.* Once a sync has completed over TLS, `auto` keeps that peer on TLS for the life of the process, so someone able to break the handshake cannot push the relay onto plaintext; if the peer later genuinely drops TLS it stays unreachable until the relay restarts. A peer learned to be plaintext is re-probed for TLS every 10 minutes, so a peer that enables TLS is picked up without a restart.

## Endpoint signing

The relay does **not** sign or verify a per-payload endpoint signature; inbound bundles are accepted on the strength of proof verification, not caller authentication. `ClprSyncPayload` carries only `channel_id`, `bundle_request`, and `bundle_response`. (A signing key is still used — the per-service `clprServices[].defaultSigningPrivateKeyHex` or a per-channel override — but only to sign the EVM `submitBundle` transaction via `EthSigner`; see `evm-integration.md`.)

## Concurrency notes

- `PeerEndpointCache` is thread-safe (concurrent map); `BundleCache` (owned by the `CachedBundleConstructor` decorator) is a synchronized, bounded LRU that evicts the least-recently-used entry on overflow.
- `PeerStats` mutations through `PeerSelector` are synchronized.
- `ChannelSyncTask.running` is volatile; `stop()` flips it and the loop exits at the next iteration boundary.
- Each `ClprSyncSession` is single-use per stream; its phase transitions are `synchronized`.
- Each channel's `EndpointManifestRefreshTask` shares its `PeerEndpointCache` with that channel's `PeerSelector` for endpoint refresh.
