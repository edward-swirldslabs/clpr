// SPDX-License-Identifier: Apache-2.0
package org.hiero.clpr.relay.qbft;

/**
 * The bounds on one QBFT bundle, shared by {@link QbftBundleConstructor} and
 * {@link QbftContractModeBundleConstructor}. Grouping them keeps the two adjacent {@code int} limits from being
 * passed in the wrong order to a long constructor argument list.
 *
 * @param maxMessagesPerBundle maximum number of messages in one bundle; at least {@code 1}
 * @param maxHopsPerBundle maximum number of validator-set hops in one bundle; at least {@code 1}. If change
 *     blocks remain after that, the bundle is proven at the next change block instead of the head, so a peer that
 *     is far behind catches up over several bundles
 * @param maxBundleSize maximum assembled bundle-proof size in bytes; a bundle over it is not emitted. A backstop
 *     behind {@code maxHopsPerBundle}; at least {@code 1}
 */
public record QbftBundleLimits(int maxMessagesPerBundle, int maxHopsPerBundle, long maxBundleSize) {

    public QbftBundleLimits {
        if (maxMessagesPerBundle < 1) {
            throw new IllegalArgumentException("maxMessagesPerBundle must be at least 1");
        }
        if (maxHopsPerBundle < 1) {
            throw new IllegalArgumentException("maxHopsPerBundle must be at least 1");
        }
        if (maxBundleSize < 1) {
            throw new IllegalArgumentException("maxBundleSize must be at least 1 byte");
        }
    }
}
