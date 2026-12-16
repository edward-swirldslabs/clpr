# Key Build Commands

All commands invoke the Gradle wrapper from the `core/endpoint/` directory.

- `./gradlew build` — Full build: compile every module, run unit tests, run Spotless, run javadoc. The default verification pipeline; this is also what CI runs (`.github/workflows/endpoint-200-flow-pr-checks.yaml` at the repository root).
- `./gradlew test` — Run unit tests across all modules. JUnit Jupiter is the test framework; AssertJ for assertions; Mockito for doubles. Per-module output: `<module>/build/test-results/test/` and `<module>/build/reports/tests/test/`.
- `./gradlew :clpr-relay-app:installDist` — Stages the runnable application under `clpr-relay-app/build/install/clpr-relay-app/` with launcher scripts at `bin/clpr-relay-app` and a flat `lib/` containing every JAR for module-path execution. The Docker image consumes this output.
- `./gradlew :clpr-relay-app:run` — Compiles and launches the relay from the build directory. Useful for local end-to-end smoke. Pass JVM args via `-Dexec.args` or use system properties on the Gradle command (`-Drelay.<key>=<value>`).
- `./gradlew :clpr-relay-integration-tests:test` — Integration suite. **Requires `RUN_INTEGRATION_TESTS=1`** in the environment (the suite is gated to avoid spinning up Anvil/Besu Testcontainers in unrelated runs). Requires Docker and the contract artifacts from `forge build` in `../../ledgers/evm`. Runs in CI as the `Integration Test` job of `endpoint-200-flow-pr-checks.yaml`.
- `RUN_E2E_TESTS=1 ./gradlew :clpr-relay-e2e-tests:test` — Black-box E2E suite: the endpoint as a container against real Besu QBFT chains and the real QBFT verifiers. **Requires `RUN_E2E_TESTS`** (any value) or `-Dclpr.e2e.enabled=true`; without it every test reports as disabled and the build passes vacuously. Requires Docker and `forge build` run in `../../ledgers/evm`. ~1 h 20 min, strictly sequential (`maxParallelForks = 1`). Sizing comes from `-Dclpr.e2e.profile=local|ci`. See `test/e2e/endpoint/clpr-relay-e2e-tests/README.md`.
- `./gradlew spotlessApply` — Apply Spotless formatting fixes in place. CI's `build` job runs `spotlessCheck` implicitly through the hiero convention; a formatting drift will fail the build.
- `./gradlew :clpr-relay-proto:generatePbjSource` — Regenerate PBJ types from `.proto` files. Normally chained automatically by `build`; invoke directly when iterating on proto definitions to keep IDE incremental-compile snappy.
- `./gradlew dependencyUpdates` — Reports newer dependency versions where available (sourced through `hiero-dependency-versions/build.gradle.kts`).
- `./gradlew clean` — Remove `build/` outputs from every module.

## Container build

- `docker build -f deploy/endpoint/Dockerfile -t clpr-relay:dev .` — Run from the repository root, because the image also builds the ledger modules under `ledgers/`. Two-stage build from the `Dockerfile` in `deploy/endpoint/`. Stage 1 (`eclipse-temurin:25-jdk`) runs `:clpr-relay-app:installDist`; stage 2 (`eclipse-temurin:25-jre`) ships the staged JARs under `/app/lib/` and runs as non-root `clpr`. Exposed ports: `9545` (gRPC) and `9547` (Prometheus metrics).
- The entrypoint script is `deploy/endpoint/docker-entrypoint.sh`; it expands `RELAY_SIGNING_KEY` and `JAVA_OPTS` at container start and execs `java --module-path /app/lib -m org.hiero.clpr.relay.app/...`.

## Helm

The chart is in `deploy/endpoint/charts/`; run these from `deploy/endpoint/`.

- `helm lint charts/` — Lint the chart in place.
- `helm template release-name charts/ -f charts/values.yaml` — Render the chart locally for diffing.
- `helm install release-name charts/ -f my-values.yaml` — Deploy from the working tree. Optional resources (ServiceMonitor, PodLogs) are gated by `.enabled` flags in `values.yaml` and CRD-availability checks in the template; the chart installs cleanly on clusters without those CRDs.

## Notes on what is intentionally not here

- There is no `Taskfile.yaml`, `Makefile`, or other meta-runner — Gradle is the entry point.
- There is no `task generate` step. PBJ generation runs as part of the Gradle build graph.
- There is no separate `vendor`/dependency-fetch step. Gradle resolves on demand and caches under `~/.gradle/caches/`.
