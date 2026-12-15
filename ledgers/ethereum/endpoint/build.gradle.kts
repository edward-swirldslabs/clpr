// SPDX-License-Identifier: Apache-2.0
plugins {
    id("org.hiero.gradle.module.library")
    id("com.hedera.pbj.pbj-compiler")
}

description =
    "CLPR EVM Relay — Ethereum proof-of-stake proofs: sync-committee bundle constructor and codecs"

// Only the PBJ model classes are needed; the PBJ-generated protobuf-compatibility tests require a
// protoc-compiled copy of the same protos that this build does not produce.
pbj { generateTestClasses = false }

// This ledger's proof scheme schema lives in ../bundle/proof/pos/.
sourceSets.main { extensions.getByName<SourceDirectorySet>("pbj").srcDir("../bundle/proof/pos") }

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
    implementation("com.hedera.cryptography:hedera-cryptography-hints")
    testImplementation(testFixtures(project(":clpr-relay-core")))
    testImplementation(testFixtures(project(":clpr-relay-evm-common")))
}

testModuleInfo {
    requires("org.hiero.clpr.relay.core.test.fixtures")
    requires("org.hiero.clpr.relay.evm.common.test.fixtures")
    requires("jdk.httpserver")
    runtimeOnly("com.swirlds.config.impl")
}

// The BLS sync-committee aggregation calls into the native hinTS library.
tasks.test {
    jvmArgs("--enable-native-access=com.hedera.common.nativesupport,com.hedera.cryptography.hints")
}
