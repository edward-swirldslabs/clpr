// SPDX-License-Identifier: Apache-2.0
plugins {
    id("org.hiero.gradle.module.library")
    id("com.hedera.pbj.pbj-compiler")
}

description =
    "CLPR EVM Relay — Hiero proofs: inbound codec only (the relay builds no Hiero bundles)"

// Only the PBJ model classes are needed; the PBJ-generated protobuf-compatibility tests require a
// protoc-compiled copy of the same protos that this build does not produce.
pbj { generateTestClasses = false }

// This ledger's proof scheme schema lives in ../bundle/proof/hints/.
sourceSets.main { extensions.getByName<SourceDirectorySet>("pbj").srcDir("../bundle/proof/hints") }

// Lint warnings on PBJ-generated code that we don't control.
tasks.withType<JavaCompile>().configureEach {
    options.compilerArgs.add("-Xlint:-exports,-deprecation,-removal,-classfile")
    doFirst { options.compilerArgs.remove("-Werror") }
}

dependencies {
    api(project(":clpr-relay-core"))
    api(project(":clpr-relay-proto"))
    api("com.hedera.pbj:pbj-runtime")
}

testModuleInfo { runtimeOnly("com.swirlds.config.impl") }
