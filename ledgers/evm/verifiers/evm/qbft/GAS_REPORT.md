# QBFT Verifiers — Gas Report

Reproduce:

```shell
FOUNDRY_PROFILE=test forge test --match-path test/verifiers/evm/qbft/QbftGasReport.t.sol -vv
```

## Assumptions

To be conservative where it matters and realistic where it doesn't:

- **Synthetic, shallow tries** (built by `EvmMptBuilder`): the service-account proof is 2–3 nodes and the
  channel storage proofs a few nodes each. A dedicated Besu app chain holds orders of magnitude fewer
  accounts and slots than mainnet, so shallow tries reflect the deployment target; for mainnet-shaped
  depth sensitivity see `../ethereum/GAS_REPORT.md` §4 — depth adds cost per node on every walk.
- **Validator-array trie**: one length slot + one slot per validator; two-level branch structure above
  15 validators (3-node proofs per slot).
- **Seals at exactly the quorum**: ⌈2N/3⌉ committed seals per header (34/35 at N=51/52), matching real
  Besu headers; the 1-validator header-mode row is a single-node chain, so one seal.
- **ACK-only bundles**: empty bundle content, 5-entry channel storage proof, no endpoint manifest.
- **Calldata** is priced per EIP-2028 (4 gas per zero byte, 16 per non-zero) over the three
  `verifyBundle` arguments (proof, trust anchor, channel context).
- **Service overhead** is not re-measured here: it is verifier-independent (see
  `../ethereum/GAS_REPORT.md` §2), `overhead(N) ≈ 208,500 + 76,719·N` gas for N messages,
  measured there as 124,785 for an ACK-only bundle. That figure is `submitBundle − verifyBundle`,
  i.e. service-side dispatch and storage. The totals below use it.

All figures are post the MPT/RLP hot-path rewrite (`RlpCursor` + in-place `MerklePatriciaProof` walk,
in-place validator-set sort, cursor-parsed trusted-set and storage-entry lists); before it, the
51→52 rotation alone executed at ~29.9M gas.

## 1. Full on-chain transaction cost

**Execution** is the verifier call frame (`vm.lastCallGas().gasTotalUsed`). **Total** adds the
ACK-only service overhead (124,785), the EIP-2028 calldata gas, and the 21,000 tx base.

| Scenario | Execution (verify) | Service overhead | Calldata | Tx base | **Total** |
|---|---|---|---|---|---|
| Header mode, steady state (1 validator) | 122,295 | 124,785 | 13,528 | 21,000 | **281,608** |
| Contract mode, steady, 3 validators | 153,038 | 124,785 | 20,404 | 21,000 | **319,227** |
| Contract mode, steady, 10 validators | 202,137 | 124,785 | 28,104 | 21,000 | **376,026** |
| Contract mode, steady, 25 validators | 314,215 | 124,785 | 43,664 | 21,000 | **503,664** |
| Contract mode, steady, 52 validators | 539,736 | 124,785 | 71,888 | 21,000 | **757,409** |
| Contract mode, rotation 10 → 11 (1 hop) | 470,567 | 124,785 | 137,288 | 21,000 | **753,640** |
| Contract mode, rotation 51 → 52 (1 hop) | 1,664,114 | 124,785 | 773,084 | 21,000 | **2,582,983** |

In every contract-mode row the current block carries only the validator contract's account proof,
with an empty storage list: its storage root equals the anchored one (steady state) or the hop's
(rotation), so the verifier skips the array (§2).

Header mode lets a relay omit the trusted-set list when no rotation is crossed:
the verifier then sorts and hashes the current header's own list against
the anchor instead of parsing, sorting and hashing a second copy from the payload. Measured on the
same synthetic steady state as the rows above:

| Validators | Execution (omitted) | Δ execution | Δ proof bytes | Δ calldata gas | **Total (omitted)** |
|---|---|---|---|---|---|
| 3 | 132,755 | −6,572 | −65 B | −1,016 | **293,444** |
| 10 | 187,997 | −16,092 | −212 B | −3,356 | **356,338** |
| 25 | 309,099 | −44,586 | −529 B | −8,404 | **493,168** |
| 52 | 570,869 | −129,571 | −1,096 B | −17,428 | **783,126** |

The saving grows faster than linearly (the omitted work includes an O(N²) insertion sort of the
submitted list) and is ~16% of the total at 52 validators. Relays should send `0xc0` whenever the
hop list is empty.

The worst case above (a 51 → 52 rotation, ~2.6M) is under a tenth of a 30M block. Each additional
hop crossed in one bundle adds approximately one hop-quorum + one hop-resolveSet (§3) plus its share
of calldata.

There is no hard set-size limit below `ClprQbftQuorum.MAX_VALIDATORS = 256` —
gas is the constraint. Extrapolating the §3 per-validator terms (~15k
per slot proof, ~10k per seal, an O(N²) sort, ~0.75M calldata per 52 validators), a contract-mode
one-hop rotation is ~5M total at 100 validators, ~10M at 200, and ~13M at the cap. Steady state
proves no array, so it scales like header mode: seals plus list handling (§2a). Extrapolating ~13k
execution and ~1.4k calldata per validator gives roughly 1.7M total at 100 validators and ~4M at the
256 cap. The synthetic builders in
`QbftContractModeProofBuilders` do not reach those sizes (they exhaust test memory above ~60
validators), so treat these as estimates and measure on the target chain's block gas limit.

`verifyConfig` (contract mode, 3 validators, channel setup — runs once per channel, via
`createChannel` rather than `submitBundle`): **166,111** execution + 23,156 calldata gas over a
1,955-byte config proof. Header mode (3 validators): **107,457** execution.

## 2. How contract mode scales with the validator-set size

The anchor pins the validator contract's storage root. Every bundle proves the validator contract's
account under the current state root. When its storage root equals the anchored one, or the last
hop's, the storage is unchanged, so the array is too: the storage proof is an empty list and the
verifier proves no slot. Only a hop, or a bundle whose validator-contract storage moved, proves the
full array (`resolveSet`: one MPT slot proof per validator plus the length slot). A steady-state
bundle still opens the anchor's set commitment against the full submitted list.

| Validators | Execution | Δ vs previous row | Proof bytes | Calldata gas |
|---|---|---|---|---|
| 3 | 153,038 | — | 1,876 B | 20,404 |
| 10 | 202,137 | +7.0k/validator | 2,361 B | 28,104 |
| 25 | 314,215 | +7.5k/validator | 3,347 B | 43,664 |
| 52 | 539,736 | +8.4k/validator | 5,120 B | 71,888 |

Each added validator costs its share of the quorum `ecrecover`s (⌈2N/3⌉ seals, ~6.7k), its share of
the trusted list's O(N²) insertion sort, and ~35 B of proof calldata (20 B in the trusted list and ⅔
of a 65-byte seal). A bundle whose validator-contract storage moved also pays the full array: at 52
validators about 0.76M execution and ~650k calldata gas (the hop `resolveSet` of §3).

## 2a. How header mode scales with the validator-set size

A header-mode steady-state bundle carries no validator storage proof at all: the set is the current
header's own `extraData.validators`, and the payload repeats it as the trusted list (or omits it, see
§1). What grows with `N` is the quorum check — ⌈2N/3⌉ `ecrecover` seals — and the list handling:
parse, sort (in-place insertion sort, O(N²)) and hash of the header list and of the trusted list,
plus the `equals` comparison between them.

| Validators | Seals | Execution | Δ vs previous row | Proof bytes | Calldata gas |
|---|---|---|---|---|---|
| 1 | 1 | 122,295 | — | 1,318 B | 13,528 |
| 3 | 2 | 139,327 | +8.5k/validator | 1,472 B | 15,920 |
| 10 | 7 | 204,089 | +9.3k/validator | 2,104 B | 25,912 |
| 25 | 17 | 353,685 | +10.0k/validator | 3,407 B | 46,688 |
| 52 | 35 | 700,440 | +12.8k/validator | 5,747 B | 83,900 |

Roughly ⅔ of a seal (~10k each, so ~6.7k) per added validator is the floor; the rest of the marginal
cost is the two list sorts, which is why the per-validator term drifts upward with the set. Each
validator adds ~87 B of proof (20 B in the header list, 20 B in the trusted list, and ⅔ of a 65-byte
seal), about 1.4k calldata gas. At 52 validators contract mode's steady state (757,409) is below header
mode's with the list sent (930,125): its header carries no validator list, so it parses, sorts and
hashes one list instead of two.

The 1-validator row is the single-node shape in `GasUsage.t.sol` (a 1-seal header built by
`_buildSealedCurrentHeader`); the 3–52 rows come from `QbftHeaderModeProofBuilders._steadyScenario`
and share one measurement run with the contract-mode rows of §1. All header-mode figures are post the
single `extraData` decode per header: one `ClprQbftSeal.decodeHeader` now serves both the validator
list and the seal check, where each header used to be copied and RLP-split twice. That took roughly
9–10k gas off every header-mode verification, per header and per hop, independent of the set size.
They also include the member-list parser's two checks, canonical 21-byte items only and no zero
address, at about 18 gas per listed member on every path that parses a list.

## 3. Rotation 51 → 52 breakdown

Component replays of the same inputs, each as its own call frame through a small harness contract
(`vm.lastCallGas()`, like the full call), over the trusted set exactly as the bundle submits it
(unsorted). The header decode sits inside each quorum row; the trusted-set list parse and the
channel/service-account proofs sit in the remainder.

| Step | Gas | Share |
|---|---|---|
| Open set commitment (sort + hash 51 members) | 83,352 | 5.0% |
| Hop quorum (34 `ecrecover` seals) | 333,288 | 20.0% |
| **Hop `resolveSet` (52 slot proofs)** | **762,957** | **45.8%** |
| Current-header quorum (35 `ecrecover` seals) | 344,242 | 20.7% |
| Final harvest (account proof only, storage unchanged since the hop) | 18,406 | 1.1% |
| Measured steps sum | 1,542,245 | 92.7% |
| Remainder (payload decode, trusted-set parse, service account proof, channel slots) | 121,869 | 7.3% |
| **Full `verifyBundle`** | **1,664,114** |  |

The hop's `resolveSet` is ~46% of the rotation. The current block's validator-contract storage equals
the hop's, so its harvest proves only the account. A quorum check costs ~10k gas per seal
(`ecrecover` + the sealing-digest keccak and header decode amortized). A steady-state bundle at the
same set size drops the hop pair as well, which is why it runs at ~0.54M (§2).

## Test infrastructure

| File | Role |
|---|---|
| `test/verifiers/evm/qbft/QbftGasReport.t.sol` | The measurement suite behind this report (6 tests: `QbftGasReportTest` for the 1-validator header row and contract mode, `QbftHeaderModeGasReportTest` for header mode by set size, listed and omitted trusted set). |
| `test/verifiers/evm/qbft/ContractModeGasUsage.t.sol` | The regression-tracked contract-mode baselines (`script/gas/baselines.yml` / `npm run gas:check`). |
| `test/verifiers/evm/qbft/GasUsage.t.sol` | The regression-tracked header-mode baselines. |
| `test/verifiers/evm/qbft/QbftHeaderModeProofBuilders.sol` | Assembles complete header-mode bundles (listed sets, hops, anchors, config proofs). |
| `test/verifiers/evm/qbft/QbftContractModeProofBuilders.sol` | Assembles complete contract-mode bundles (sets, hops, anchors) from the helpers below. |
| `test/helpers/QbftContractProofs.sol` | Validator-array storage proofs, sealed headers with listed sets, contract-proof wrapping. |
| `test/helpers/QbftSyntheticProofs.sol` | Header-mode synthetic proofs: sealed headers, service-account and channel storage proofs. |
| `test/helpers/EvmMptBuilder.sol` | Real hexary Merkle-Patricia trie builder validated against the production walker. |
