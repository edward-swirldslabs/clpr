// SPDX-License-Identifier: Apache-2.0
package org.hiero.clpr.relay.qbft;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import com.hedera.pbj.runtime.io.buffer.Bytes;
import org.hiero.clpr.relay.evm.common.AbiCodec;
import org.hiero.clpr.relay.evm.common.model.Address;
import org.junit.jupiter.api.Test;

/** Tests {@link QbftExtraData}'s decoding of a Besu QBFT header's {@code extraData}. */
class QbftExtraDataTest {

    private static final Address A = Address.fromHexString("0x0000000000000000000000000000000000000a01");
    private static final Address B = Address.fromHexString("0x0000000000000000000000000000000000000b02");
    private static final Address C = Address.fromHexString("0x0000000000000000000000000000000000000c03");

    private static byte[] addressItem(final Address a) {
        return AbiCodec.rlpBytes(a.value());
    }

    private static byte[] validatorList(final Address... addresses) {
        final byte[][] items = new byte[addresses.length][];
        for (int i = 0; i < addresses.length; i++) {
            items[i] = addressItem(addresses[i]);
        }
        return AbiCodec.rlpList(items);
    }

    /** {@code RLP([vanity(32), validators, vote, round, committedSeals])} with the given validators item. */
    private static Bytes extraData(final byte[] validatorsItem) {
        return Bytes.wrap(AbiCodec.rlpList(
                AbiCodec.rlpBytes(new byte[32]), // vanity
                validatorsItem,
                AbiCodec.rlpBytes(new byte[0]), // vote
                AbiCodec.rlpBytes(new byte[0]), // round
                AbiCodec.rlpList(AbiCodec.rlpBytes(new byte[65])))); // committedSeals
    }

    @Test
    void decodesValidatorsInHeaderOrder() {
        final QbftExtraData decoded = QbftExtraData.decode(extraData(validatorList(C, A, B)));

        assertThat(decoded.validators()).containsExactly(C, A, B);
    }

    @Test
    void sortedValidatorsAreAscendingAndDeduplicated() {
        final QbftExtraData decoded = QbftExtraData.decode(extraData(validatorList(C, A, B, A)));

        assertThat(decoded.validators()).containsExactly(C, A, B, A);
        assertThat(decoded.sortedValidators()).containsExactly(A, B, C);
    }

    @Test
    void sortsByUnsignedByteValue() {
        // 0x80... is larger than 0x7f... as an unsigned value, although it is negative as a signed byte.
        final Address high = Address.fromHexString("0x8000000000000000000000000000000000000000");
        final Address low = Address.fromHexString("0x7f00000000000000000000000000000000000000");

        final QbftExtraData decoded = QbftExtraData.decode(extraData(validatorList(high, low)));

        assertThat(decoded.sortedValidators()).containsExactly(low, high);
    }

    /** {@code count} distinct, non-zero addresses. */
    private static Address[] distinctAddresses(final int count) {
        final Address[] addresses = new Address[count];
        for (int i = 0; i < count; i++) {
            final int n = i + 1; // never zero
            final byte[] bytes = new byte[20];
            bytes[18] = (byte) (n >> 8);
            bytes[19] = (byte) n;
            addresses[i] = new Address(bytes);
        }
        return addresses;
    }

    @Test
    void acceptsTheMaximumValidatorCount() {
        final Address[] max = distinctAddresses(QbftExtraData.MAX_VALIDATORS);

        assertThat(QbftExtraData.decode(extraData(validatorList(max))).validators())
                .hasSize(QbftExtraData.MAX_VALIDATORS);
    }

    @Test
    void rejectsMoreThanTheMaximumValidatorCount() {
        final Address[] tooMany = distinctAddresses(QbftExtraData.MAX_VALIDATORS + 1);

        assertThatThrownBy(() -> QbftExtraData.decode(extraData(validatorList(tooMany))))
                .isInstanceOf(IllegalArgumentException.class)
                .hasMessageContaining("257 validators")
                .hasMessageContaining("cap of 256");
    }

    @Test
    void rejectsAnEmptyValidatorList() {
        assertThatThrownBy(() -> QbftExtraData.decode(extraData(AbiCodec.rlpList())))
                .isInstanceOf(IllegalArgumentException.class)
                .hasMessageContaining("lists no validators");
    }

    @Test
    void rejectsAnExtraDataWithTheWrongItemCount() {
        final Bytes fourItems = Bytes.wrap(AbiCodec.rlpList(
                AbiCodec.rlpBytes(new byte[32]),
                validatorList(A),
                AbiCodec.rlpBytes(new byte[0]),
                AbiCodec.rlpBytes(new byte[0])));

        assertThatThrownBy(() -> QbftExtraData.decode(fourItems))
                .isInstanceOf(IllegalArgumentException.class)
                .hasMessageContaining("list of 5 items, got 4");
    }

    @Test
    void rejectsAnExtraDataThatIsNotAList() {
        final Bytes notAList = Bytes.wrap(AbiCodec.rlpBytes(new byte[32]));

        assertThatThrownBy(() -> QbftExtraData.decode(notAList))
                .isInstanceOf(IllegalArgumentException.class)
                .hasMessageContaining("not an RLP list");
    }

    @Test
    void rejectsAValidatorsItemThatIsNotAList() {
        assertThatThrownBy(() -> QbftExtraData.decode(extraData(AbiCodec.rlpBytes(A.value()))))
                .isInstanceOf(IllegalArgumentException.class)
                .hasMessageContaining("validators (item 1) is not an RLP list");
    }

    @Test
    void rejectsAValidatorThatIsNotTwentyBytes() {
        final byte[] shortValidator = AbiCodec.rlpList(addressItem(A), AbiCodec.rlpBytes(new byte[19]));

        assertThatThrownBy(() -> QbftExtraData.decode(extraData(shortValidator)))
                .isInstanceOf(IllegalArgumentException.class)
                .hasMessageContaining("validator 1 must be 20 bytes, got 19");
    }

    @Test
    void rejectsAValidatorThatIsNestedList() {
        final byte[] nested = AbiCodec.rlpList(addressItem(A), AbiCodec.rlpList());

        assertThatThrownBy(() -> QbftExtraData.decode(extraData(nested)))
                .isInstanceOf(IllegalArgumentException.class)
                .hasMessageContaining("validator 1 is not a byte string");
    }

    @Test
    void rejectsTheZeroAddress() {
        final byte[] withZero = AbiCodec.rlpList(addressItem(A), addressItem(Address.ZERO));

        assertThatThrownBy(() -> QbftExtraData.decode(extraData(withZero)))
                .isInstanceOf(IllegalArgumentException.class)
                .hasMessageContaining("validator 1 is the zero address");
    }

    @Test
    void validatorListIsImmutable() {
        final QbftExtraData decoded = QbftExtraData.decode(extraData(validatorList(A, B)));

        assertThatThrownBy(() -> decoded.validators().add(C)).isInstanceOf(UnsupportedOperationException.class);
    }
}
