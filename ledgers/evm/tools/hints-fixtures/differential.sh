#!/usr/bin/env bash
set -euo pipefail

# HINTS_CLASSPATH must contain matching published hints and nativesupport jars.
: "${HINTS_CLASSPATH:?Set HINTS_CLASSPATH to the published hints and nativesupport jars}"
cd "$(dirname "$0")/../.."
corpus=$(mktemp test/verifiers/hiero/fixtures/provenance/native-verdicts.XXXXXX)
trap 'rm -f "$corpus"' EXIT
java --enable-native-access=ALL-UNNAMED --class-path "$HINTS_CLASSPATH" \
  tools/hints-fixtures/Differential.java test/verifiers/hiero/fixtures/provenance "$corpus"
HINTS_NATIVE_CORPUS="$corpus" FOUNDRY_PROFILE=test FOUNDRY_GAS_LIMIT=100000000000 \
  forge test --match-contract HintsNativeDifferentialTest -vv "$@"
