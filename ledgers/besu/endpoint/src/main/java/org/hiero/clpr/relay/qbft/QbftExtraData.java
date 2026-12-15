// SPDX-License-Identifier: Apache-2.0
package org.hiero.clpr.relay.qbft;

import com.hedera.pbj.runtime.io.buffer.Bytes;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Comparator;
import java.util.List;
import org.hiero.clpr.relay.evm.common.RlpReader;
import org.hiero.clpr.relay.evm.common.model.Address;

/**
 * The validator list a Besu QBFT block header carries in its {@code extraData} (header validator-selection
 * mode).
 *
 * <p>Header field 12 is a byte string whose content is itself an RLP list of exactly five items:
 *
 * <pre>
 * extraData = RLP([vanity(32), validators[], vote, round, committedSeals[]])
 * </pre>
 *
 * Only {@code validators} is read here. The other items are part of the header bytes the on-chain
 * verifier hashes, but the relay never needs their values (see {@code state_proof.md}, "extraData").
 *
 * @param validators the validators exactly as the header lists them, in header order
 */
public record QbftExtraData(List<Address> validators) {

    /** Mirrors {@code ClprQbftQuorum.MAX_VALIDATORS} in clpr-smart-contracts: the verifier's structural cap. */
    public static final int MAX_VALIDATORS = 256;

    private static final int EXTRA_DATA_ITEMS = 5;
    private static final int VALIDATORS_INDEX = 1;
    private static final int ADDRESS_LENGTH = 20;

    /** Ascending unsigned order of the 20-byte address, the order the verifier sorts a set into. */
    private static final Comparator<Address> ADDRESS_ORDER = (a, b) -> Arrays.compareUnsigned(a.value(), b.value());

    public QbftExtraData {
        validators = List.copyOf(validators);
    }

    /**
     * Decodes the validator list from a block header's {@code extraData} content (the bytes
     * {@code BlockHeader.extraData()} holds, that is, the content of header field 12).
     *
     * @throws IllegalArgumentException if the bytes are not a well-formed QBFT {@code extraData}: not an RLP
     *         list of exactly five items, a validator that is not a 20-byte non-zero address, an empty
     *         validator list, or more than {@value #MAX_VALIDATORS} validators
     */
    public static QbftExtraData decode(final Bytes extraData) {
        final List<Bytes> items = split(extraData);
        if (items.size() != EXTRA_DATA_ITEMS) {
            throw new IllegalArgumentException(
                    "QBFT extraData must be an RLP list of " + EXTRA_DATA_ITEMS + " items, got " + items.size());
        }

        final List<Bytes> rawValidators;
        try {
            rawValidators = RlpReader.splitList(items.get(VALIDATORS_INDEX));
        } catch (final IllegalArgumentException e) {
            throw new IllegalArgumentException("QBFT extraData validators (item 1) is not an RLP list", e);
        }
        if (rawValidators.isEmpty()) {
            throw new IllegalArgumentException("QBFT extraData lists no validators");
        }
        if (rawValidators.size() > MAX_VALIDATORS) {
            throw new IllegalArgumentException("QBFT extraData lists " + rawValidators.size()
                    + " validators, more than the verifier's cap of " + MAX_VALIDATORS);
        }

        final List<Address> validators = new ArrayList<>(rawValidators.size());
        for (int i = 0; i < rawValidators.size(); i++) {
            validators.add(readValidator(rawValidators.get(i), i));
        }
        return new QbftExtraData(validators);
    }

    /**
     * The validators sorted ascending and de-duplicated: the form the verifier hashes into
     * {@code setCommitment} ({@code keccak256(abi.encode(sortedMembers))}) and compares sets in.
     */
    public List<Address> sortedValidators() {
        final List<Address> sorted = new ArrayList<>(validators);
        sorted.sort(ADDRESS_ORDER);
        final List<Address> distinct = new ArrayList<>(sorted.size());
        for (final Address address : sorted) {
            if (distinct.isEmpty() || ADDRESS_ORDER.compare(distinct.getLast(), address) != 0) {
                distinct.add(address);
            }
        }
        return distinct;
    }

    private static List<Bytes> split(final Bytes extraData) {
        try {
            return RlpReader.splitList(extraData);
        } catch (final IllegalArgumentException e) {
            throw new IllegalArgumentException("QBFT extraData is not an RLP list", e);
        }
    }

    private static Address readValidator(final Bytes rawItem, final int index) {
        final Bytes value;
        try {
            value = RlpReader.bytesValue(rawItem);
        } catch (final IllegalArgumentException e) {
            throw new IllegalArgumentException("QBFT extraData validator " + index + " is not a byte string", e);
        }
        if (value.length() != ADDRESS_LENGTH) {
            throw new IllegalArgumentException("QBFT extraData validator " + index + " must be " + ADDRESS_LENGTH
                    + " bytes, got " + value.length());
        }
        final Address address = new Address(value.toByteArray());
        if (Arrays.equals(address.value(), Address.ZERO.value())) {
            throw new IllegalArgumentException("QBFT extraData validator " + index + " is the zero address");
        }
        return address;
    }
}
