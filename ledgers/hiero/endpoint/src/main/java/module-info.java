// SPDX-License-Identifier: Apache-2.0
/**
 * Hiero network, inbound only: decodes the block-stream state proofs and the compact bundle envelope a
 * Hiero peer sends. The relay constructs no Hiero bundles.
 */
module org.hiero.clpr.relay.hiero {
    requires transitive com.hedera.pbj.runtime;
    requires transitive org.hiero.clpr.relay.core;
    requires transitive org.hiero.clpr.relay.proto;
    requires org.antlr.antlr4.runtime;
    requires static transitive com.github.spotbugs.annotations;
    requires static java.annotation;
    requires static org.jspecify;

    exports org.hiero.clpr.relay.hiero;
    exports org.hiero.clpr.hiero;
    exports org.hiero.clpr.hiero.codec;
    exports org.hiero.clpr.hiero.schema;
}
