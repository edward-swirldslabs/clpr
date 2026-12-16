# SPDX-License-Identifier: Apache-2.0

# ── Stage 1: Build ────────────────────────────────────────────────────────────
FROM eclipse-temurin:25-jdk AS builder

# git is required by the hiero Spotless plugin at Gradle configuration time.
RUN apt-get update && apt-get install -y --no-install-recommends git && rm -rf /var/lib/apt/lists/*

# The build context is the repository root (docker build -f deploy/endpoint/Dockerfile .):
# the Gradle build root is core/endpoint/, and the ledger modules live under ledgers/.
# The image keeps the same layout under /workspace.
WORKDIR /workspace/core/endpoint

# Gradle wrapper + settings files — copied first so dependency resolution is a
# separate cached layer that survives source-only changes.
COPY core/endpoint/gradlew core/endpoint/gradlew.bat ./
COPY core/endpoint/gradle/ gradle/
COPY core/endpoint/settings.gradle.kts core/endpoint/build.gradle.kts core/endpoint/gradle.properties ./
COPY core/endpoint/hiero-dependency-versions/ hiero-dependency-versions/

# Subproject build files (needed for dependency resolution).
COPY core/endpoint/clpr-relay-proto/build.gradle.kts clpr-relay-proto/
COPY core/endpoint/clpr-relay-core/build.gradle.kts clpr-relay-core/
COPY ledgers/evm/endpoint/build.gradle.kts /workspace/ledgers/evm/endpoint/
COPY ledgers/besu/endpoint/build.gradle.kts /workspace/ledgers/besu/endpoint/
COPY ledgers/ethereum/endpoint/build.gradle.kts /workspace/ledgers/ethereum/endpoint/
COPY ledgers/hiero/endpoint/build.gradle.kts /workspace/ledgers/hiero/endpoint/
COPY core/endpoint/clpr-relay-grpc-server/build.gradle.kts clpr-relay-grpc-server/
COPY core/endpoint/clpr-relay-grpc-client/build.gradle.kts clpr-relay-grpc-client/
COPY core/endpoint/clpr-relay-sync/build.gradle.kts clpr-relay-sync/
COPY core/endpoint/clpr-relay-app/build.gradle.kts clpr-relay-app/

# Proto schemas compiled by clpr-relay-proto and the ledger modules.
COPY core/schema/ /workspace/core/schema/
COPY ledgers/evm/bundle/ /workspace/ledgers/evm/bundle/
COPY ledgers/besu/bundle/ /workspace/ledgers/besu/bundle/
COPY ledgers/ethereum/bundle/ /workspace/ledgers/ethereum/bundle/
COPY ledgers/hiero/bundle/ /workspace/ledgers/hiero/bundle/

# Warm up the Gradle dependency cache without compiling source.
RUN ./gradlew :clpr-relay-app:dependencies --no-daemon -q 2>/dev/null || true

# Full source — only invalidates the build layer, not the dependency layer.
COPY core/endpoint/clpr-relay-proto/ clpr-relay-proto/
COPY core/endpoint/clpr-relay-core/ clpr-relay-core/
COPY ledgers/evm/endpoint/ /workspace/ledgers/evm/endpoint/
COPY ledgers/besu/endpoint/ /workspace/ledgers/besu/endpoint/
COPY ledgers/ethereum/endpoint/ /workspace/ledgers/ethereum/endpoint/
COPY ledgers/hiero/endpoint/ /workspace/ledgers/hiero/endpoint/
COPY core/endpoint/clpr-relay-grpc-server/ clpr-relay-grpc-server/
COPY core/endpoint/clpr-relay-grpc-client/ clpr-relay-grpc-client/
COPY core/endpoint/clpr-relay-sync/ clpr-relay-sync/
COPY core/endpoint/clpr-relay-app/ clpr-relay-app/

# Build and assemble all JARs under build/install/clpr-relay-app/lib/.
RUN ./gradlew :clpr-relay-app:installDist --no-daemon -q

# ── Stage 2: Runtime ──────────────────────────────────────────────────────────
FROM eclipse-temurin:25-jre AS runtime
WORKDIR /app

# Dedicated non-root user.
RUN groupadd -r clpr && useradd -r -g clpr -d /app clpr

# All JARs — module-path runtime.
COPY --from=builder /workspace/core/endpoint/clpr-relay-app/build/install/clpr-relay-app/lib/ /app/lib/

# Swirlds logging config — must be present in the working directory so that
# FileSystemUtils.waitForPathPresence() returns immediately instead of blocking
# Copied directly from the endpoint build root
COPY core/endpoint/log.properties /app/log.properties

# Entrypoint script — expands RELAY_SIGNING_KEY and JAVA_OPTS at container start.
COPY deploy/endpoint/docker-entrypoint.sh /app/docker-entrypoint.sh
RUN chmod +x /app/docker-entrypoint.sh && chown -R clpr:clpr /app

USER clpr

# gRPC port (9545) and Prometheus metrics port (9547).
EXPOSE 9545 9547

ENTRYPOINT ["/app/docker-entrypoint.sh"]
