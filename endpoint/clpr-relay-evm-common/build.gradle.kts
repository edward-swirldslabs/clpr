// SPDX-License-Identifier: Apache-2.0
plugins {
    id("org.hiero.gradle.module.library")
    id("org.hiero.gradle.feature.test-fixtures")
    id("com.hedera.pbj.pbj-compiler")
}

description =
    "CLPR EVM Relay — Common code for EVM-compatible chains (JSON-RPC, ABI, tx submission)"

// Only the PBJ model classes are needed; the PBJ-generated protobuf-compatibility tests require a
// protoc-compiled copy of the same protos that this build does not produce.
pbj { generateTestClasses = false }

// Ship the .proto source inside the jar: the network modules (qbft, ethereum) import it, and the
// PBJ
// plugin extracts imported protos from the jars on their compile classpath.
tasks.jar { from("src/main/proto") { include("**/*.proto") } }

// Lint warnings on PBJ-generated code that we don't control.
tasks.withType<JavaCompile>().configureEach {
    options.compilerArgs.add("-Xlint:-exports,-deprecation,-removal,-classfile")
    doFirst { options.compilerArgs.remove("-Werror") }
}

dependencies {
    api("com.fasterxml.jackson.core:jackson-databind")
    api(project(":clpr-relay-core"))
    implementation("com.fasterxml.jackson.core:jackson-core")
    // AccountTransactionSubmitterTest feeds the submitter a Hiero-format bundle.
    testImplementation(project(":clpr-relay-hiero"))
}

testModuleInfo {
    requires("org.hiero.clpr.relay.evm.common.test.fixtures")
    requires("org.hiero.clpr.relay.hiero")
    // jdk.httpserver: loopback HTTP server used by EvmJsonRpcClientTest to exercise the
    // real send()/parseResponse() retry + error-decoding state machine without mocking.
    requires("jdk.httpserver")
    requires("org.junit.jupiter.params")
    runtimeOnly("com.swirlds.config.impl")
}
