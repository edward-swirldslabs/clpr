# Native hinTS V2 differential check

`Differential.java` emits 370 bounded, deterministic vectors, each with the verdict of the released
hiero-cryptography JNI verifier at threshold `1/3`. `HintsNativeDifferentialTest` then requires
`HintsVerifier.verifyAggregate` to reach the same verdict on every vector. A JNI parsing exception
counts as rejection.

The corpus is built from the committed fixtures in `test/verifiers/hiero/fixtures/provenance/`:

- every valid signing configuration (`key0`–`key8` with `link0`–`link7`, `block-signature`,
  `wide-signature`, `threshold-equal`)
- the unequal-weight boundaries (`weighted16-*` and `weighted64-*`)
- for `key0`/`link0`/`key1`: the VK header and every point's first and last coordinate bytes,
  each with bit 0 and the y-sign, infinity and compression flag bits flipped
- every signature field boundary, 96 seeded bit flips, lengths off by one, and a wrong message

Run it with the published `hedera-cryptography-hints` and `hedera-common-nativesupport` jars, at
3.23.0 or 3.24.0:

```sh
HINTS_CLASSPATH=/path/to/hedera-cryptography-hints-3.23.0.jar:/path/to/hedera-common-nativesupport-3.23.0.jar \
  tools/hints-fixtures/differential.sh
```

The script writes a temporary corpus into the fixture directory, so that Foundry can read it, and
deletes it on exit; no corpus is committed. It neither downloads dependencies nor invokes a Rust
toolchain. Without `HINTS_NATIVE_CORPUS`, the ordinary suite skips the test.

Each verification is capped at eight million gas, because an invalid EIP-2537 point consumes all
forwarded gas. Only the differential test transaction's gas limit is raised. For parallel runs,
pass isolated Foundry outputs:

```sh
tools/hints-fixtures/differential.sh --out /tmp/hints-native-out --cache-path /tmp/hints-native-cache
```

The corpus is reproducible evidence of native compatibility. It is not an exhaustive soundness
proof or a substitute for a cryptographic audit.

`HintsVerifierEquivalenceTest` runs in the ordinary suite with no native dependency. It compares
`HintsVerifier` with `test/verifiers/hiero/hints/HintsVerifierReference.sol`, an earlier revision of the verifier,
on the same fixtures and on every single-byte mutation of a valid key and signature.
