// SPDX-License-Identifier: Apache-2.0
module org.hiero.clpr.relay.proto {
    requires transitive com.hedera.pbj.runtime;
    requires org.antlr.antlr4.runtime;
    requires static transitive com.github.spotbugs.annotations;
    requires static transitive org.jspecify;
    requires static java.annotation;

    exports org.hiero.clpr;
    exports org.hiero.clpr.codec;
    exports org.hiero.clpr.schema;
}
