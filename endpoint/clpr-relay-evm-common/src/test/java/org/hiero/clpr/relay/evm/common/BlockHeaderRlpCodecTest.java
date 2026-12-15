// SPDX-License-Identifier: Apache-2.0
package org.hiero.clpr.relay.evm.common;

import static org.assertj.core.api.Assertions.assertThat;

import com.hedera.pbj.runtime.io.buffer.Bytes;
import java.math.BigInteger;
import org.hiero.clpr.relay.evm.common.model.Address;
import org.hiero.clpr.relay.evm.common.model.BlockHeader;
import org.junit.jupiter.api.Test;

/**
 * Golden-vector tests for {@link BlockHeaderRlpCodec}.
 *
 * <p>The primary vector is a <b>real</b> Amsterdam/Glamsterdam (ePBS) genesis header produced by
 * {@code geth v1.17.9} ({@code debug_getRawHeader} / {@code eth_getBlockByNumber}). It carries the
 * two post-Prague header fields: {@code blockAccessListHash} (EIP-7928) and {@code slotNumber}
 * (EIP-7732). The codec must reproduce the exact RLP byte string whose keccak256 is the block hash —
 * this is what the Gloas bundle path checks when it resolves a finalized execution block
 * ({@code keccak256(evmHeaderRlp) == executionBlockHash}).
 */
class BlockHeaderRlpCodecTest {

    // ---- Real geth v1.17.9 Amsterdam (Gloas) genesis, minimal preset, chain id 3151908 ----
    private static final Bytes GENESIS_RAW_HEADER_RLP = Bytes.fromHex(
            "f90281a00000000000000000000000000000000000000000000000000000000000000000a01dcc4de8dec75d7aab85b567b6ccd41ad312451b948a7413f0a142fd40d49347940000000000000000000000000000000000000000a01a20cc79adfff868e3e70a9dd9578806b5f6a9a818765588c20a0f53b642b1a1a056e81f171bcc55a6ff8345e692c0f86e5b48e01b996cadc001622fb5e363b421a056e81f171bcc55a6ff8345e692c0f86e5b48e01b996cadc001622fb5e363b421b90100000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000008080840bebc20080846553f10080a00000000000000000000000000000000000000000000000000000000000000000880000000000001234843b9aca00a056e81f171bcc55a6ff8345e692c0f86e5b48e01b996cadc001622fb5e363b4218080a00000000000000000000000000000000000000000000000000000000000000000a0e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855a01dcc4de8dec75d7aab85b567b6ccd41ad312451b948a7413f0a142fd40d4934780");
    private static final Bytes GENESIS_BLOCK_HASH =
            Bytes.fromHex("e9007563f442c2d2ae1b8b329421318bb6fdd0e503301a95a965da177c0a6d17");

    private static final Bytes EMPTY_LIST_KECCAK =
            Bytes.fromHex("1dcc4de8dec75d7aab85b567b6ccd41ad312451b948a7413f0a142fd40d49347");
    private static final Bytes EMPTY_TRIE_ROOT =
            Bytes.fromHex("56e81f171bcc55a6ff8345e692c0f86e5b48e01b996cadc001622fb5e363b421");
    private static final Bytes EMPTY_KECCAK =
            Bytes.fromHex("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
    private static final Bytes ZERO32 = Bytes.wrap(new byte[32]);

    /** Builds the real Amsterdam genesis header as a {@link BlockHeader}. */
    private static BlockHeader amsterdamGenesis() {
        return new BlockHeader(
                ZERO32, // parentHash
                EMPTY_LIST_KECCAK, // sha3Uncles
                Address.ZERO, // miner
                Bytes.fromHex("1a20cc79adfff868e3e70a9dd9578806b5f6a9a818765588c20a0f53b642b1a1"), // stateRoot
                EMPTY_TRIE_ROOT, // transactionsRoot
                EMPTY_TRIE_ROOT, // receiptsRoot
                Bytes.wrap(new byte[256]), // logsBloom
                BigInteger.ZERO, // difficulty
                BigInteger.ZERO, // number
                BigInteger.valueOf(0x0bebc200L), // gasLimit (200,000,000)
                BigInteger.ZERO, // gasUsed
                BigInteger.valueOf(0x6553f100L), // timestamp (1,700,000,000)
                Bytes.EMPTY, // extraData
                ZERO32, // mixHash
                Bytes.fromHex("0000000000001234"), // nonce (8 bytes, not stripped)
                BigInteger.valueOf(0x3b9aca00L), // baseFeePerGas (1,000,000,000) — EIP-1559
                EMPTY_TRIE_ROOT, // withdrawalsRoot — EIP-4895
                BigInteger.ZERO, // blobGasUsed — EIP-4844
                BigInteger.ZERO, // excessBlobGas — EIP-4844
                ZERO32, // parentBeaconBlockRoot — EIP-4788
                EMPTY_KECCAK, // requestsHash — EIP-7685
                EMPTY_LIST_KECCAK, // blockAccessListHash — EIP-7928 (Amsterdam)
                BigInteger.ZERO, // slotNumber — EIP-7732 ePBS (Amsterdam); 0 → empty RLP scalar
                GENESIS_BLOCK_HASH); // derived, not RLP-encoded
    }

    @Test
    void encodesRealAmsterdamGenesisHeaderToTheCanonicalRlp() {
        assertThat(BlockHeaderRlpCodec.encodeRlp(amsterdamGenesis()).toByteArray())
                .as("codec must reproduce geth's exact Amsterdam header RLP bytes")
                .isEqualTo(GENESIS_RAW_HEADER_RLP.toByteArray());
    }

    @Test
    void amsterdamHeaderRlpKeccakEqualsBlockHash() {
        final byte[] rlp = BlockHeaderRlpCodec.encodeRlp(amsterdamGenesis()).toByteArray();
        assertThat(AbiCodec.Keccak256.keccak256(rlp))
                .as("keccak256(headerRlp) must equal the block hash (the Gloas finalized-execution self-check)")
                .isEqualTo(GENESIS_BLOCK_HASH.toByteArray());
    }

    @Test
    void praguePreAmsterdamHeaderOmitsBalAndSlot() {
        // A Prague-only header (no BAL hash, no ePBS slot): the optional-field chain must stop at
        // requestsHash, so neither trailing Amsterdam field is appended.
        final BlockHeader prague = withTrailing(EMPTY_KECCAK, null, null);
        final long withBoth = BlockHeaderRlpCodec.encodeRlp(amsterdamGenesis()).length();
        final long pragueLen = BlockHeaderRlpCodec.encodeRlp(prague).length();
        // Amsterdam adds a 32-byte hash (33 RLP bytes) + an empty scalar (1 RLP byte) = 34 bytes.
        assertThat(withBoth - pragueLen).isEqualTo(34L);
    }

    @Test
    void balPresentButSlotNullOmitsSlotOnly() {
        // BAL present but slot null: the chain writes the BAL hash then breaks before the slot.
        final BlockHeader balOnly = withTrailing(EMPTY_KECCAK, EMPTY_LIST_KECCAK, null);
        final long balOnlyLen = BlockHeaderRlpCodec.encodeRlp(balOnly).length();
        final long pragueLen = BlockHeaderRlpCodec.encodeRlp(withTrailing(EMPTY_KECCAK, null, null))
                .length();
        assertThat(balOnlyLen - pragueLen)
                .as("BAL hash adds exactly 33 RLP bytes")
                .isEqualTo(33L);
    }

    /** The genesis header with its last three optional fields overridden (requestsHash, BAL hash, slot). */
    private static BlockHeader withTrailing(
            final Bytes requestsHash, final Bytes blockAccessListHash, final BigInteger slotNumber) {
        final BlockHeader g = amsterdamGenesis();
        return new BlockHeader(
                g.parentHash(),
                g.sha3Uncles(),
                g.miner(),
                g.stateRoot(),
                g.transactionsRoot(),
                g.receiptsRoot(),
                g.logsBloom(),
                g.difficulty(),
                g.number(),
                g.gasLimit(),
                g.gasUsed(),
                g.timestamp(),
                g.extraData(),
                g.mixHash(),
                g.nonce(),
                g.baseFeePerGas(),
                g.withdrawalsRoot(),
                g.blobGasUsed(),
                g.excessBlobGas(),
                g.parentBeaconBlockRoot(),
                requestsHash,
                blockAccessListHash,
                slotNumber,
                g.blockHash());
    }
}
