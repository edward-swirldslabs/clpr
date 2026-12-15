// SPDX-License-Identifier: Apache-2.0
plugins {
    id("org.hiero.gradle.module.library")
    id("com.hedera.pbj.pbj-compiler")
}

description = "CLPR EVM Relay — Protobuf / PBJ generated types"

// We only need PBJ model classes; skip the PBJ-generated protobuf-compatibility tests because
// they require a protoc-compiled version of the same protos that we don't produce here.
pbj { generateTestClasses = false }

// Suppress spurious classfile warning from spotbugs-annotations referencing jsr305 internals,
// and other lint warnings on PBJ-generated code that we don't control.
tasks.withType<JavaCompile>().configureEach {
    options.compilerArgs.add("-Xlint:-exports,-deprecation,-removal")
}

// Ship the .proto sources inside the jar. The PBJ plugin extracts them from the jars on a module's
// compile classpath so that the network modules (qbft, ethereum, hiero) can import the common
// messages (ClprLedgerConfiguration, Timestamp, BlockHeader, ...) from their own .proto files and
// get
// generated code that links against this module's classes.
tasks.jar { from("src/main/proto") { include("**/*.proto") } }

dependencies {
    api(platform(project(":hiero-dependency-versions")))
    api("com.hedera.pbj:pbj-runtime")
}
