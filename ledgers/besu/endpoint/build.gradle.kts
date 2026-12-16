// SPDX-License-Identifier: Apache-2.0
plugins {
    id("org.hiero.gradle.module.library")
    id("com.hedera.pbj.pbj-compiler")
}

description = "CLPR EVM Relay — Besu QBFT proofs: bundle constructors, config providers and codec"

// Only the PBJ model classes are needed; the PBJ-generated protobuf-compatibility tests require a
// protoc-compiled copy of the same protos that this build does not produce.
pbj { generateTestClasses = false }

// This ledger's proof scheme schema lives in ../bundle/proof/qbft/.
sourceSets.main { extensions.getByName<SourceDirectorySet>("pbj").srcDir("../bundle/proof/qbft") }

// Lint warnings on PBJ-generated code that we don't control.
tasks.withType<JavaCompile>().configureEach {
    options.compilerArgs.add("-Xlint:-exports,-deprecation,-removal,-classfile")
    doFirst { options.compilerArgs.remove("-Werror") }
}

dependencies {
    api(project(":clpr-relay-core"))
    api(project(":clpr-relay-evm-common"))
    api(project(":clpr-relay-proto"))
    api("com.hedera.pbj:pbj-runtime")
    testImplementation(testFixtures(project(":clpr-relay-evm-common")))
}

testModuleInfo {
    requires("org.hiero.clpr.relay.evm.common.test.fixtures")
    requires("com.fasterxml.jackson.databind")
    requires("org.junit.jupiter.params")
    runtimeOnly("com.swirlds.config.impl")
}
