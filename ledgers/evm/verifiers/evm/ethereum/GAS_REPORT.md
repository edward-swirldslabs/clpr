# Ethereum Mainnet Verifier — Gas Report

Reproduce:

```shell
FOUNDRY_PROFILE=test forge test --match-path test/verifiers/evm/ethereum/EthGasReport.t.sol -vv
```

## Assumptions
To be conservative, the report assumes:
- 512/512 sync-committee participation (full)
- Account proof depth of 8 nodes (7 branches + leaf) :  Mainnet holds ~2.7 × 10⁸ accounts (levels = log₁₆(2.7e8) ≈ 7.05) - so we need ~7 branch nodes to get to the account + 1 leaf node holding account's RLP
- Storage proof depth of 4 nodes (3 branches + leaf) : Low estimation of 1000 slots (i.e. distinct channels) for a deployed CLPR service (log₁₆ ≈ 3)
- Branch node width of 16 children (~529 B) : Mainnet's upper trie levels are dense
- No rotation or manifest, except where a row says otherwise

Every bundle is a finalized Gloas delivery: the attested header is signed by the sync committee, its state names
the finalized header through the finality branch (gindex 735), the RLP execution header's `keccak256` is proven
against the finalized header's `body_root` as the bid's `parent_block_hash` (gindex 2856), and the execution state
root is read from that header.

## 1. Full on-chain transaction cost

EIP-2028 charges intrinsic calldata gas (4/zero byte, 16/non-zero) **before** execution begins.
For a full on-chain transaction cost, add 21,000 (tx base) + the calldata gas. **Execution** below is the
full `submitBundle(N)` call (service dispatch + verification) — its own breakdown follows immediately after.

| Scenario | Execution | Calldata | Tx base | **Total** |
|---|---|---|---|---|
| N=1, 512/512 | 772,848 | 272,260 | 21,000 | **1,066,108** |
| N=10, 512/512 | 1,498,545 | 282,764 | 21,000 | **1,802,309** |
| N=1, 507/512 (~99%, typical mainnet ‡) † | ~885,954 | 303,880 | 21,000 | **~1,210,834** |
| N=1, 502/512 (~98%, typical mainnet ‡) † | ~966,988 | 335,432 | 21,000 | **~1,323,420** |
| N=1, 497/512 (~97%, typical mainnet ‡) † | ~1,045,301 | 366,996 | 21,000 | **~1,433,297** |
| N=1, 492/512 (~96%, typical mainnet ‡) † | ~1,123,197 | 398,464 | 21,000 | **~1,542,661** |
| N=1, 342/512 (2/3 floor) † | ~3,302,813 | 1,343,944 | 21,000 | **~4,667,757** |
| N=1, **1 rotation** (window advances one period) | 1,054,515 | 293,072 | 21,000 | **1,368,587** |
| N=1, **2 rotations** (window advances two periods) | 1,373,699 | 313,852 | 21,000 | **1,708,551** |

† : approximate : The N=1 `submitBundle` execution total (772,848) is re-added to the
measured **execution** delta for that variant — the BLS step's own delta at that participation
versus full participation (§3, BLS total at 512/512 = 175,290):
- **+113,106** — 507/512 (§3: 288,396 − 175,290).
- **+194,140** — 502/512 (§3: 369,430 − 175,290).
- **+272,453** — 497/512 (§3: 447,743 − 175,290).
- **+350,349** — 492/512 (§3: 525,639 − 175,290).
- **+2,529,965** — the BLS step's own delta at the floor (§3: 2,705,255 at 342/512 − 175,290 at 512/512).

‡ : mainnet sync-committee participation has stayed above ~96% consistently.

Every † row assumes the ~289,380 gas of service overhead barely moves as participation or the payload
changes — reasonable, but unverified, hence the `~`.

The **calldata** column is a separate axis (raw bytes, priced by EIP-2028 before execution starts — no
relation to the execution deltas above): at the participation floor the 170 non-signer entries alone
are 170 × 419 bytes (pubkey + Merkle-authentication path each) ≈ 71,230 B on top of the 17,347 B
baseline proof, which is why calldata reaches 1.34M gas — about half the BLS computation it
authenticates. A rotation adds only ~1.4 KB of calldata: the next committee travels as its 32-byte SSZ
`pubkeys` root and 128-byte aggregate, proven against the attested state (gindex 2946), plus a second signed
attested header, its signature slot, its finalized header and two branches.

The worst realistic case without rotation (~4.7M) is about a sixth of a 30M block.

### Execution breakdown (N=1, 512/512)

`submitBundle`'s execution splits into service overhead and `verifyBundle`:

| Component | Gas | Share of execution |
|---|---|---|
| `verifyBundle` | 483,468 | 62.6% |
| Service overhead (`submitBundle` − verify) | 289,380 | 37.4% |
| **`submitBundle` execution total** | **772,848** | |

### Breakdown of a `verifyBundle` (N=1, 512/512)

| Step                                  | Gas | Share |
|---------------------------------------|---|---|
| 1 — trust-anchor decode               | 3,469 | 0.7% |
| 2 — top-level RLP decode              | 27,767 | 6.0% |
| — rotation decode (absent)            | 0 | 0.0% |
| — headers + branches decode (attested, finalized, finality and execution branches, execution header) | 86,730 | 18.6% |
| — sync-aggregate decode               | 8,399 | 1.8% |
| — delivery tail decode                | 4,636 | 1.0% |
| 3 — rotation verify (absent)          | 0 | 0.0% |
| 4 — window member + slot order (incl. signature slot) | 776 | 0.2% |
| — finality branch (depth 9, gindex 735) | 11,387 | 2.4% |
| — attested header SSZ root            | 4,701 | 1.0% |
| — **BLS verify**                      | **175,290** | **37.6%** |
| — execution header hash + branch (depth 11, gindex 2856) + `stateRoot` read | 10,857 | 2.3% |
| 5 — channel context decode            | 1,176 | 0.3% |
| — **MPT account proof**               | **27,798** | **6.0%** |
| — bundle content protobuf             | 3,331 | 0.7% |
| 6 — **MPT storage proof**             | **98,704** | **21.2%** |
| — endpoint manifest (absent)          | 526 | 0.1% |
| 7 — successor anchor (absent)         | 179 | 0.0% |
| **Sum of steps**                      | **465,726** | |
| Real `verifyBundle` call              | 478,925 | |

The 13,199 gas gap is instrumentation plus external-call dispatch (~2.8%).

Decoding is the third-largest item: the whole payload is copied to memory and decoded before any check
runs, so every header, branch and struct is allocated after that copy, where memory expansion is most
expensive.

See §3 below for how the **BLS verify** line moves with non-signer count.

## 2. Total cost: `submitBundle(N)`
What does it cost to submit a bundle carrying N messages in one transaction

| N messages | `submitBundle` TOTAL | `verifyBundle` | Service overhead (TOTAL − verify) | Proof calldata | Calldata gas |
|---|---|---|---|---|---|
| 0 (ACK-only) | 591,253 | 462,107 | 129,146 | 15,618 B | 244,644 |
| 1 | 772,848 | 483,468 | 289,380 | 17,347 B | 272,260 |
| 2 | 854,811 | 488,949 | 365,862 | 17,421 B | 273,324 |
| 5 | 1,094,290 | 498,961 | 595,329 | 17,644 B | 276,928 |
| 10 | 1,498,545 | 517,865 | 980,680 | 18,014 B | 282,764 |

### The service overhead is verifier-independent
```
overhead(N) ≈ 212,600 + 76,811 · N        (gas)
```

> _How to obtain those values_ :
>
> N=1:  overhead = 289,380
>
> N=10: overhead = 980,680
>
> Taking the linear model overhead(N) = a + b·N, we have the following system of equations:
>
> a + b·1  = 289,380
>
> a + b·10 = 980,680
>
> Subtract the first from the second to eliminate a:
>
> 9b = 980,680 − 289,380 = 691,300
>
> b  = 691,300 / 9 ≈ **76,811**
>
> Plug back in to get a:
>
> a = 289,380 − 76,811 = 212,569  ≈ 212,600

### Correction to the underlying premise

| N | `verifyBundle` | Δ per message |
|---|---|---|
| 1 → 10 | 483,468 → 517,865 | ~3,820 |

The only N-dependence is the protobuf decode (~4k/message).
The N=0 → N=1 step is larger (462,107 → 483,468, +21,361) because a message-bearing bundle carries a **6-entry**
storage proof instead of 5 — one extra MPT walk plus the `sentRunningHash` slot.

- `verifyBundle` varies with **participation** and **trie depth** — not with N.
- The **service overhead** is what varies with N.


Scenario #1:
```
TOTAL_execution(N) ≈ 692,200 + (76,811 + ~3,820 decode/msg) · N        (gas, N >= 1, 512/512, mainnet-shaped tries)
```

## 3. Inside the BLS step, by participation

| Signers | Non-signers | BLS total | `aggregateVerifyComplement` | Non-signer Merkle auth | Domain + signing root | Residual |
|---|---|---|---|---|---|---|
| 512/512 | 0 | **175,290** | 170,967 | 0 | 1,279 | 3,044 |
| 507/512 | 5 | **288,396** | 227,997 | 24,679 | 1,279 | 34,441 |
| 502/512 | 10 | **369,430** | 269,030 | 49,273 | 1,279 | 49,848 |
| 497/512 | 15 | **447,743** | 307,935 | 73,850 | 1,279 | 64,679 |
| 492/512 (~96%, typical mainnet ‡) | 20 | **525,639** | 345,757 | 98,469 | 1,279 | 80,134 |
| 342/512 (2/3 floor) | 170 | **2,705,255** | 1,308,476 | 847,292 | 1,279 | 548,208 |

‡ : mainnet sync-committee participation has stayed above ~96% consistently since the Altair fork;
342/512 (2/3) is the protocol's minimum-participation floor for a valid update, not a scenario seen in
practice — it exists to bound the worst case, not to describe typical operation.

Each non-signer costs one G1MSM term plus an SSZ Merkle fold authenticating the key against the selected
window member's `pubkeys` root: the key is compressed on-chain, hashed into its leaf, then folded through 9
SHA-256 levels.
The two scale differently:

- **Merkle authentication is linear**: 4,936 gas/entry at 5 non-signers, 4,984 at 170.
- **G1MSM is sublinear**, because EIP-2537 prices multi-scalar multiplication with a per-term discount
  that grows with the term count: 11,406 gas/term over the first 5, 8,207 over the next 5, 6,497
  averaged over the remaining 160.

Averaged to the 2/3 floor the BLS step costs ~14,880 gas per non-signer, but that average hides the
curve — the first few non-signers are roughly twice as expensive as the last hundred. At the floor the
BLS step alone is 2.71M gas: a ~2.53M swing versus full participation, and the single largest source
of variance in the whole path.

## 4. Sensitivity

### MPT trie depth (N=1, 512/512, both tries at the stated depth)

| Proof nodes per trie | MPT account | MPT storage | `verifyBundle` total |
|---|---|---|---|
| 2 | 8,767 | 84,133 | 441,869 |
| 4 | 16,810 | 98,688 | 462,627 |
| 6 | 23,020 | 140,195 | 513,910 |
| 8 | 27,798 | 178,263 | 560,613 |

~3.2k gas per account-proof node and ~15.7k per storage-proof depth level (six walks share each
level). Depth is a property of how populated the peer's tries are, so it drifts upward over the
peer chain's lifetime — this is the term to watch.

### Branch node width (N=1, 512/512, headline depths)

| Branch width | MPT account | MPT storage | `verifyBundle` | Proof calldata |
|---|---|---|---|---|
| 2 children (~81 B) | 25,876 | 93,126 | 466,675 | 6,059 B |
| 16 children (~529 B) | 27,798 | 98,704 | 474,553 | 17,347 B |

Dense branches cost ~2% more execution but **2.9× the calldata**. We choose dense trie levels to reflect mainnet.

### Optional payload items (N=1, 512/512)

| Bundle | `verifyBundle` | Delta vs baseline | Item's steps | Proof calldata | Calldata gas |
|---|---|---|---|---|---|
| Baseline | 483,468 | — | — | 17,347 B | 272,260 |
| + 1 rotation | 803,039 | **+319,571** | 314,671 | 18,725 B | 293,072 |
| + 2 rotations | 1,121,523 | **+638,055** | 629,606 | 20,101 B | 313,852 |
| + endpoint manifest | 521,280 | +37,812 | 33,907 | 19,109 B | 299,624 |

A rotation is a finality update attested in the period after the window's start and signed by the window's
`next` committee (README §"Rotations"). Its work is a second signed-finality check — signature slot, finality
branch, attested header root, BLS over the full committee — plus the curve check on the new aggregate, its SSZ
committee leaf and the next-sync-committee branch (gindex 2946). The item's steps are rotation decode, rotation
verify and the successor anchor: 109,200 + 204,300 + 1,171 for one rotation, 218,913 + 409,484 + 1,209 for two.
Each rotation costs about the same, ~319k, so catching up K periods costs ~319k · K on top of the delivery.

### Rotation through the service (N=1, 512/512)

`submitBundle` with the rotation bundles above. Each needs the channel anchored behind the delivery:
`EthGasReportRotationTest` opens it one period behind, `EthGasReportTwoRotationsTest` two.

| `submitBundle` | Execution | Delta vs N=1 | Stored anchor afterwards |
|---|---|---|---|
| N=1 baseline | 772,848 | — | unchanged |
| N=1 + 1 rotation | 1,054,515 | +281,667 | **replaced** (428 B + 8-byte id) |
| N=1 + 2 rotations | 1,373,699 | +600,851 | **replaced** (428 B + 8-byte id) |

Through the service a rotation adds less than the isolated `verifyBundle` delta above (+281,667 against
+319,571 for one rotation), although the service also overwrites the 428-byte `Channel.trustAnchor` and its
`trustAnchorId`. The isolated readings are taken in the test's own frame, after it has built the bundle, so
they likely include memory expansion for the call's arguments and return data that the service-side call
does not pay; this has not been isolated further. Use the `submitBundle` rows for end-to-end cost.

## Test infrastructure

| File | Role |
|---|---|
| `../../../../test/verifiers/evm/ethereum/EthGasReport.t.sol` | The measurement suite (20 tests) — real service, real verifier, real bundles. `EthGasReportTest` measures against a channel anchored at the delivery's period; `EthGasReportRotationTest` and `EthGasReportTwoRotationsTest` anchor the channel one and two periods behind for the `submitBundle` rotations. `InstrumentedEthMainnetVerifier` re-runs `verifyBundle` step by step for the breakdowns; `test_report_verifyBundleBreakdown` asserts its steps sum to the real call. |
| `../../../../test/verifiers/evm/ethereum/EthBundleProofFactory.sol` | Builds complete, self-consistent bundle proofs at a chosen depth/density/participation, with zero or more rotations. |
| `../../../../test/helpers/EvmMptBuilder.sol` | Real hexary Merkle-Patricia trie builder: inclusion and exclusion proofs, with depth and branch-density padding. |
| `../../../../test/libraries/EvmMptBuilder.t.sol` | Validates the builder against the **production** walker (`MerklePatriciaProof`, through the `../../../../test/helpers/MptWalk.sol` copy-out wrapper), not a test-side mirror. |
