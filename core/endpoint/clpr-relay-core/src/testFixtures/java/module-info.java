// SPDX-License-Identifier: Apache-2.0
module org.hiero.clpr.relay.core.test.fixtures {
    requires transitive com.hedera.pbj.runtime;
    requires transitive org.hiero.clpr.relay.core;
    requires org.hiero.clpr.relay.proto;
    requires org.assertj.core;
    requires org.junit.jupiter.api;

    exports org.hiero.clpr.relay.core.testfixtures;

    // JUnit reflects on the inherited @Test methods of BundleConstructorManifestContract, which every
    // network module's tests extend from their own module.
    opens org.hiero.clpr.relay.core.testfixtures to
            org.junit.platform.commons;
}
