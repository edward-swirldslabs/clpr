// SPDX-License-Identifier: Apache-2.0
package org.hiero.clpr.relay.core;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import com.hedera.pbj.runtime.io.buffer.Bytes;
import java.net.InetSocketAddress;
import java.net.SocketAddress;
import org.hiero.clpr.ClprEndpoint;
import org.hiero.clpr.ClprServiceEndpoint;
import org.hiero.clpr.relay.core.SyncPeer.InboundSyncPeer;
import org.hiero.clpr.relay.core.SyncPeer.OutboundSyncPeer;
import org.junit.jupiter.api.Test;

class SyncPeerTest {

    private static OutboundSyncPeer outbound(final String host, final int port) {
        return new OutboundSyncPeer(ClprEndpoint.newBuilder()
                .serviceEndpoint(new ClprServiceEndpoint(host, port))
                .build());
    }

    private static InboundSyncPeer inbound(final String host, final int port) {
        return new InboundSyncPeer(new InetSocketAddress(host, port));
    }

    // -------------------------------------------------------------------------
    // OutboundSyncPeer
    // -------------------------------------------------------------------------

    @Test
    void outbound_keyIgnoresAccountId() {
        final var withAccount = new OutboundSyncPeer(ClprEndpoint.newBuilder()
                .serviceEndpoint(new ClprServiceEndpoint("10.0.0.1", 9545))
                .accountId(Bytes.wrap(new byte[] {1, 2, 3}))
                .build());
        assertThat(withAccount.peerKey()).isEqualTo(outbound("10.0.0.1", 9545).peerKey());
    }

    @Test
    void outbound_endpointWithoutServiceEndpoint_sharesOneKey() {
        // Such endpoints are not dialable, so collapsing them into one key is harmless.
        final var first = new OutboundSyncPeer(ClprEndpoint.newBuilder().build());
        final var second = new OutboundSyncPeer(ClprEndpoint.newBuilder().build());
        assertThat(first.peerKey()).isEqualTo(second.peerKey());
        assertThat(first.peerKey()).isNotEqualTo(outbound("10.0.0.1", 9545).peerKey());
    }

    @Test
    void outbound_sameEndpoint_hasSameKey_differentEndpoint_differs() {
        assertThat(outbound("10.0.0.1", 9545).peerKey())
                .isEqualTo(outbound("10.0.0.1", 9545).peerKey());
        assertThat(outbound("10.0.0.1", 9545).peerKey())
                .isNotEqualTo(outbound("10.0.0.1", 9546).peerKey());
        assertThat(outbound("10.0.0.1", 9545).peerKey())
                .isNotEqualTo(outbound("10.0.0.2", 9545).peerKey());
    }

    @Test
    void peersWithEqualKeys_neednotBeEqual_soCompareKeysNotPeers() {
        // The documented contract: identity is the key; equals() is finer-grained value equality.
        final var withCert = new OutboundSyncPeer(ClprEndpoint.newBuilder()
                .serviceEndpoint(new ClprServiceEndpoint("10.0.0.1", 9545))
                .tlsCertificate(Bytes.wrap(new byte[] {7}))
                .build());
        assertThat(withCert.peerKey()).isEqualTo(outbound("10.0.0.1", 9545).peerKey());
        assertThat(withCert).isNotEqualTo(outbound("10.0.0.1", 9545));

        assertThat(inbound("10.0.0.1", 40001).peerKey())
                .isEqualTo(inbound("10.0.0.1", 40002).peerKey());
        assertThat(inbound("10.0.0.1", 40001)).isNotEqualTo(inbound("10.0.0.1", 40002));
    }

    @Test
    void outbound_labelAndToStringAreHostPort() {
        final var peer = outbound("10.0.0.1", 9545);
        assertThat(peer.label()).isEqualTo("10.0.0.1:9545");
        assertThat(peer).hasToString("10.0.0.1:9545");
    }

    @Test
    void outbound_withoutServiceEndpoint_isLabelledUnknown() {
        assertThat(new OutboundSyncPeer(ClprEndpoint.newBuilder().build()).label())
                .isEqualTo("unknown");
    }

    @Test
    void outbound_blankHost_isLabelledUnknown() {
        assertThat(outbound("", 9545).label()).isEqualTo("unknown");
    }

    @Test
    void outbound_nullEndpoint_isRejected() {
        assertThatThrownBy(() -> new OutboundSyncPeer(null)).isInstanceOf(NullPointerException.class);
    }

    // -------------------------------------------------------------------------
    // InboundSyncPeer
    // -------------------------------------------------------------------------

    @Test
    void inbound_keyIgnoresThePort() {
        // The source port of an inbound connection is ephemeral; two connections from one host are one peer.
        assertThat(inbound("10.0.0.1", 40001).peerKey())
                .isEqualTo(inbound("10.0.0.1", 40002).peerKey());
    }

    @Test
    void inbound_differentHosts_differ() {
        assertThat(inbound("10.0.0.1", 40001).peerKey())
                .isNotEqualTo(inbound("10.0.0.2", 40001).peerKey());
    }

    @Test
    void inbound_keyNeverEqualsAnOutboundKey_evenForTheSameHost() {
        assertThat(inbound("10.0.0.1", 9545).peerKey())
                .isNotEqualTo(outbound("10.0.0.1", 9545).peerKey());
    }

    @Test
    void inbound_labelIsBoundedRegardlessOfAddress() {
        // The label is a Prometheus tag: it must not grow with the number of distinct remote hosts.
        assertThat(inbound("10.0.0.1", 40001).label()).isEqualTo("anonymous");
        assertThat(inbound("10.0.0.2", 40002).label()).isEqualTo("anonymous");
    }

    @Test
    void inbound_toStringKeepsTheRemoteAddressForLogs() {
        assertThat(inbound("10.0.0.1", 40001).toString()).startsWith("inbound ").contains("10.0.0.1");
    }

    @Test
    void inbound_unresolvedAddress_usesItsHostString() {
        final var peer = new InboundSyncPeer(InetSocketAddress.createUnresolved("peer.example", 40001));
        assertThat(peer.peerKey()).isEqualTo("inbound:peer.example");
    }

    @Test
    void inbound_nonInetAddress_usesItsStringForm() {
        final SocketAddress other = new SocketAddress() {
            @Override
            public String toString() {
                return "local:channel-7";
            }
        };
        assertThat(new InboundSyncPeer(other).peerKey()).isEqualTo("inbound:local:channel-7");
    }

    @Test
    void inbound_of_nullAddress_sharesOneUnknownPeer() {
        assertThat(InboundSyncPeer.of(null).peerKey()).isEqualTo("inbound:unknown");
        assertThat(InboundSyncPeer.of(null)).isEqualTo(InboundSyncPeer.of(null));
    }

    @Test
    void inbound_of_address_keepsIt() {
        final var address = new InetSocketAddress("10.0.0.1", 40001);
        assertThat(InboundSyncPeer.of(address).remoteAddress()).isSameAs(address);
    }

    @Test
    void inbound_nullAddress_isRejected() {
        assertThatThrownBy(() -> new InboundSyncPeer(null)).isInstanceOf(NullPointerException.class);
    }
}
