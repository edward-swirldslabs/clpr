# Ledgers

Each folder holds what one ledger type needs to work with CLPR. The layout follows the
[ledger specifications](https://github.com/LFDT-CLPR/clpr-spec/blob/main/ledgers/README.md).

Every ledger has the same subsections:

| Folder | Contents |
|---|---|
| `service/` | The ledger's CLPR Service |
| `bundle/data/` | The bundle content format |
| `bundle/proof/<scheme>/` | The schema of one proof scheme |
| `verifiers/` | The verifier contracts for bundles from other ledgers, with the local verifier API in `verifiers/api/` |
| `endpoint/` | The endpoint plugin: gathering bundle content and building proofs for this ledger |

A ledger that uses its family's implementation of a subsection holds a `README.md` there that points to it.

## Ledgers

| Folder | Kind | Specification |
|---|---|---|
| [`evm/`](evm/) | Family: the Solidity CLPR Service, the EVM bundle content format, the EVM verifier API and verifiers, and the shared EVM endpoint code | [`ledgers/evm/`](https://github.com/LFDT-CLPR/clpr-spec/blob/main/ledgers/evm/README.md) |
| [`besu/`](besu/) | EVM ledger | [`ledgers/besu/`](https://github.com/LFDT-CLPR/clpr-spec/blob/main/ledgers/besu/README.md) |
| [`ethereum/`](ethereum/) | EVM ledger | Not yet specified |
| [`hiero/`](hiero/) | Ledger with a native CLPR Service | [`ledgers/hiero/`](https://github.com/LFDT-CLPR/clpr-spec/blob/main/ledgers/hiero/README.md) |

## Verifiers

A verifier contract combines one proof scheme of the source ledger with the verifier API of the destination ledger.

| Destination | Source | Proof scheme | Verifier |
|---|---|---|---|
| EVM | Besu | [`besu/bundle/proof/qbft/`](besu/bundle/proof/qbft/) | [`evm/verifiers/evm/qbft/`](evm/verifiers/evm/qbft/) |
| EVM | Ethereum | [`ethereum/bundle/proof/pos/`](ethereum/bundle/proof/pos/) | [`evm/verifiers/evm/ethereum/`](evm/verifiers/evm/ethereum/) |
| EVM | Hiero | [`hiero/bundle/proof/hints/`](hiero/bundle/proof/hints/) | [`evm/verifiers/hiero/`](evm/verifiers/hiero/) |
| Hiero | Besu, Ethereum | as above | Built into the Hiero consensus node |

## Known exceptions

- The EVM bundle content format in `evm/bundle/data/` is compiled by the endpoint's core proto module
  (`core/endpoint/clpr-relay-proto`), because core endpoint code uses `ClprBundleContent`.
- The endpoint application (`core/endpoint/clpr-relay-app`) depends on every ledger's endpoint plugin and selects
  one by `ProofType`.
