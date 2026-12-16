# Real Besu QBFT header fixture

`chain.json` holds 12 consecutive blocks (2 to 13) captured from a real four-validator Besu QBFT chain in header
validator-selection mode (image `hyperledger/besu:26.5.0`, Prague at time 0, block period 1 s). Two validators
were voted out in turn while it ran, so the validator set goes 4, then 3 (first listed at block 8), then 2
(first listed at block 11).

For every block it stores:

|    Field     |                                   Source                                   |
|--------------|----------------------------------------------------------------------------|
| `json`       | the node's own `eth_getBlockByNumber(n, false)` result                     |
| `rawRlp`     | `debug_getRawHeader(n)`: the exact header bytes the validators sealed over |
| `validators` | `qbft_getValidatorsByBlockNumber(n)`: the set Besu itself reports          |

Used by `QbftRealBesuHeadersTest`, which checks `BlockHeaderRlpCodec` against `rawRlp`, `QbftExtraData` against
`validators`, and `QbftBundleConstructor` against the real chain.

Not covered by these tests: the committed seals are never signature-checked here (no `ecrecover` in the relay).
The e2e suite does that against the real on-chain verifier.

## Regenerating

```bash
CLPR_FIXTURES_DIR=/tmp/besu-headers RUN_E2E_TESTS=1 \
  ./gradlew :clpr-relay-e2e-tests:test --tests '*BesuHeaderFixtureGenerator' -Dclpr.e2e.profile=local
cp /tmp/besu-headers/chain.json clpr-relay-qbft/src/test/resources/besu-headers/chain.json
```

Needs Docker. Block numbers and hashes differ on every run, so a regenerated file changes the expected change
blocks (8 and 11) asserted in `QbftRealBesuHeadersTest`; update them from the new file.

The generator is `@EnabledIfEnvironmentVariable(CLPR_FIXTURES_DIR)`, so a normal e2e run skips it. Running it with
`--tests` but without the variable set fails with "No tests found" (a disabled class has no test descriptors), which
is the expected sign that it was skipped.
