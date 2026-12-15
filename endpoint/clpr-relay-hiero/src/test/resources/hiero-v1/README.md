HieroProof v1 vectors exported by hiero-consensus-node `ClprHieroProofInteropTest` (commit 6b74aee5,
branch 281790-v2-endpoint-choice-pt2) against clpr-smart-contracts fixtures at 37fd0777.
`pinned.sha256` holds HCN's own `native-hiero-proof-v1.sha256` lines for the files it pins; the
others (matching-anchor, short-rotation) are deterministic outputs of the same test.
Regenerate: CLPR_HIERO_INTEROP_DIR=<scratch copy of contracts test/ tree> ./gradlew :app:test --tests '*ClprHieroProofInteropTest'
(the test also writes a .t.sol into that directory, so do not point it at a real checkout).
