// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {Test} from "forge-std/Test.sol";
import {ClprBeaconSpec} from "@hiero-ledger/clpr/verifiers/proof/beacon/ClprBeaconSpec.sol";
import {ClprBeaconSsz} from "@hiero-ledger/clpr/verifiers/proof/beacon/ClprBeaconSsz.sol";
import {ClprBeaconBls} from "@hiero-ledger/clpr/verifiers/proof/beacon/ClprBeaconBls.sol";
import {EthMainnetCodec} from "@hiero-ledger/clpr/verifiers/evm/ethereum/EthMainnetCodec.sol";

/// @dev Real Sepolia light-client data after the Gloas fork (epoch 353024), served by the beacon API
///      (`lodestar-sepolia.chainsafe.io`, `Eth-Consensus-Version: gloas`), and one execution header:
///      - the rotation update `/eth/v1/beacon/light_client/updates?start_period=1399&count=1`;
///      - a `/eth/v1/beacon/light_client/finality_update` in period 1399;
///      - the RLP header of that update's finalized `execution_block_hash`, rebuilt from
///        `eth_getBlockByHash` with the Amsterdam fields `blockAccessListHash` and `slotNumber` (23 fields).
///      Both updates are signed at 512/512 by the period-1399 committee, whose aggregate comes from the
///      period-1398 update's `next_sync_committee`. Keys and signatures are uncompressed EIP-2537 form.
library SepoliaGloasLightClientFixture {
    bytes32 internal constant GENESIS_VALIDATORS_ROOT =
        0xd8ea171f3c94aea21ebc42a1ed61052acf3f9209c00e4efbaaddac09ed9b8078;
    bytes4 internal constant GLOAS_FORK_VERSION = 0x90000076;

    // ── Rotation update: /light_client/updates?start_period=1399 (signed by C(1399), 512/512) ──
    uint64 internal constant ROT_ATTESTED_SLOT = 11460672;
    uint64 internal constant ROT_ATTESTED_PROPOSER = 760;
    bytes32 internal constant ROT_ATTESTED_PARENT_ROOT =
        0xf02e250dff4b7ea12ab2d79631ed5ab9b3470b2352b3f6fac525b27be4276ffd;
    bytes32 internal constant ROT_ATTESTED_STATE_ROOT =
        0x870db2f686acaba6c2a3ae1d2fa0af8406d8855c939f67fdbc2b06fd1eb404f5;
    bytes32 internal constant ROT_ATTESTED_BODY_ROOT =
        0xce1501881f15f5dfa28ee5ce5f83432df250efe437a46c449b61737138974b1d;
    uint64 internal constant ROT_SIGNATURE_SLOT = 11460673;
    uint64 internal constant ROT_FINALIZED_SLOT = 11460608;
    uint64 internal constant ROT_FINALIZED_PROPOSER = 1664;
    bytes32 internal constant ROT_FINALIZED_PARENT_ROOT =
        0xbd4bf6d6d303d71ad66b3a33584a8228deb6ccfed35f378090a32b27b5f638f4;
    bytes32 internal constant ROT_FINALIZED_STATE_ROOT =
        0x0f3f992f6b77887b54758ad9efaa1f774e9c0c0890e3518d5e7ed1b7b53c7e7f;
    bytes32 internal constant ROT_FINALIZED_BODY_ROOT =
        0x5c4becac87fae3ee6cd6f166a7489a0b4115d1dd43a02626b15bf6a6c491152a;

    function rotFinalityBranch() internal pure returns (bytes32[] memory b) {
        b = new bytes32[](9);
        b[0] = 0x0077050000000000000000000000000000000000000000000000000000000000;
        b[1] = 0xc0b1728587c7374ceb39605cc25288bc6d27e09a58185d68b3975639e30f1804;
        b[2] = 0x31975ddb0ad899bc3f67e5acd8788cb41023288abc7d964814d192f61232136c;
        b[3] = 0x19ee07e3e9825d50bda0af1bdc2eb597b2dee2efcb8683189858d9e3d14b1381;
        b[4] = 0xf159c6df3b61f795a39dcbfaf88015c06a376b4faf62f2bc852ef38c9b548fd4;
        b[5] = 0xb3c0f6db7259a9e58dc544ac26f983b5b36dc77ad724897299598ba203818efb;
        b[6] = 0x7af335342342742bd382b4c7519dbee68bd63aa27d434581315100ad1043c490;
        b[7] = 0x607db06200000000000000000000000000000000000000000000000000000000;
        b[8] = 0xffffffffff3f0000000000000000000000000000000000000000000000000000;
    }

    function rotNextCommitteeBranch() internal pure returns (bytes32[] memory b) {
        b = new bytes32[](11);
        b[0] = 0xf19d3a5c31d338e84b99d43aaad88b6343149d1a656a83e834968f3f5e39d52a;
        b[1] = 0x890db61d277d25622c89af6d065e2afaf12d65e7e4f906a303895588c209216b;
        b[2] = 0x013ebde32c3a8ad904f84c71dc5792373a193f3e67be33c6b8b0cb32531e439d;
        b[3] = 0xd6f88ffe4157b9de810e2dc70450089489854915c79e379c8bcbe14dc4eb38f7;
        b[4] = 0x1185ca37b185924395a877197b1f6809f6f43b5ceea28520ab034c70e0f0a7e3;
        b[5] = 0x9efde052aa15429fae05bad4d0b1d7c64da64d03d7a1854a588c2cb8430c0d30;
        b[6] = 0x0000000000000000000000000000000000000000000000000000000000000000;
        b[7] = 0xb96ef1ef59a99f1ed0547e04745048514c6a301e987c6ea99f30d69c87684bd0;
        b[8] = 0x7af335342342742bd382b4c7519dbee68bd63aa27d434581315100ad1043c490;
        b[9] = 0x607db06200000000000000000000000000000000000000000000000000000000;
        b[10] = 0xffffffffff3f0000000000000000000000000000000000000000000000000000;
    }

    bytes32 internal constant ROT_NEXT_COMMITTEE_PUBKEYS_ROOT =
        0xb5f5ccaf209bb2d38c26a6ae88f08072449cc622438391ca80c1849d5eaf6efb;
    bytes internal constant ROT_NEXT_COMMITTEE_AGGREGATE =
        hex"00000000000000000000000000000000054a1a0a12c7b40f48ad66d48849a823ed4919e7b0dbb41f9cab9384e6f5883cdea412429bb2660b2edd303b4e8b298b0000000000000000000000000000000012e5b5f00603ef14c4f6efffafc285ba4ee98e65da8eb8200402677ff63378a1900f94a07901ef552d9af3ad11d04b01";
    bytes internal constant ROT_SIGNATURE =
        hex"0000000000000000000000000000000013c96c2461731b61157532075f91bd3d80386cf698bcc2535e30c8a9ce2ff519b4bd8c401ac17ef0cf63e04cd6e8f5ac0000000000000000000000000000000015f6d08e995aaf50305364521c100faa7bdf9b45b96360671843260401adcae1ed6db20e51bd96c49102a0e77c8492a00000000000000000000000000000000003b9121e7cd07c6081ecbe7e7f116f9525a4503b68f8549ddb8b6041e09f537dfed4ac9ecd05e4d2ae3c8adc565fc75d000000000000000000000000000000000745f9b8007edb27408e2484690ffb5f645c7b76e68f6d68b664784bbba872bd09b981595fb0e9ae2633d441e96ea7ba";

    // ── Finality update in period 1399 (signed by C(1399), 512/512) ──
    uint64 internal constant FU_ATTESTED_SLOT = 11468288;
    uint64 internal constant FU_ATTESTED_PROPOSER = 259;
    bytes32 internal constant FU_ATTESTED_PARENT_ROOT =
        0xb05181a25d6d96390dab06e6fd3beecf06ab1611a9a06f486e1b8324f5892d4d;
    bytes32 internal constant FU_ATTESTED_STATE_ROOT =
        0xfa2313c77994a5e0313a19a411cb57a4faf1e54f2ef0f47e15b5a8f43ce28c94;
    bytes32 internal constant FU_ATTESTED_BODY_ROOT =
        0xa5238dbef4389ce59fc77a0d4416f1d8a49ac6e13e4f7d5b5cff8f13bf48ad4a;
    uint64 internal constant FU_SIGNATURE_SLOT = 11468289;
    uint64 internal constant FU_FINALIZED_SLOT = 11468224;
    uint64 internal constant FU_FINALIZED_PROPOSER = 113;
    bytes32 internal constant FU_FINALIZED_PARENT_ROOT =
        0x8df4ce8537c57c176d1af71227cf07063fc341f3dae01860d762946a05380dc2;
    bytes32 internal constant FU_FINALIZED_STATE_ROOT =
        0xfda6c88f738bd9762fed1b68c315fa503fdd17a837cd4275f19090649af89178;
    bytes32 internal constant FU_FINALIZED_BODY_ROOT =
        0x64a958a1a37ed3f22dc170be4610cc7f95914f0cbe6a54acbca1e056c4365bf3;

    function fuFinalityBranch() internal pure returns (bytes32[] memory b) {
        b = new bytes32[](9);
        b[0] = 0xee77050000000000000000000000000000000000000000000000000000000000;
        b[1] = 0xe7552776e8744982c15e44fa77601d2fdb4ced38af4f7f3cca446c29c7c44ba4;
        b[2] = 0x4e3b4c59ec10086f68efaf1bd9f38f407d922ad843c48797102acf626b92fa9d;
        b[3] = 0x198449f2816a85362f4353e07a25154f421c94d5d999ffa9f2013072a28add0a;
        b[4] = 0xc2e760651ecec31a3ead9fb109f5239d9ed71c710f9dfc95be03265848e8d827;
        b[5] = 0x5be8b3c77a957fbfaa786d3e1745e45b2e31445675e16815659e4d0374962b86;
        b[6] = 0x8cad0479335e20602680ce92b9c27403cb823970c39a2d82b755cc17adc0a2bc;
        b[7] = 0x607db06200000000000000000000000000000000000000000000000000000000;
        b[8] = 0xffffffffff3f0000000000000000000000000000000000000000000000000000;
    }

    /// @dev The finalized header's `execution_block_hash` (the bid's `parent_block_hash`) and its branch.
    bytes32 internal constant FU_EXECUTION_BLOCK_HASH =
        0x5ea6ae552a76437d22193636ce3a3092258bd82721e6d9aa8d95b335e5e15ed8;

    function fuExecutionBranch() internal pure returns (bytes32[] memory b) {
        b = new bytes32[](11);
        b[0] = 0x5e32ae551cf897c4d8ae99324341383a2b1673f204b9c980d6784a6caf807844;
        b[1] = 0xff0f000000000000000000000000000000000000000000000000000000000000;
        b[2] = 0xb48a42bf970c3ce735de4c95e3a70cd87320250ea5b7d245e254640633f3825c;
        b[3] = 0xf5a5fd42d16a20302798ef6ed309979b43003d2320d9f0e8ea9831a92759fb4b;
        b[4] = 0xd4b8f471edd9ef70d85555ad8ecfa07267073aaf4f3e09a26c5ef7921a05959e;
        b[5] = 0x48d5dcb9c3e29c7657c99634266d4a3a7bdbd0e4aeec7017f04302fbaed2847d;
        b[6] = 0xc78009fdf07fc56a11f122370658a353aaa542ed63e44c4bc15ff4cd105ab33c;
        b[7] = 0x0000000000000000000000000000000000000000000000000000000000000000;
        b[8] = 0x2b89cccd5b322e36b446b500dd879a568bea2b04f59ae78cd3dcac2927a927c8;
        b[9] = 0x3f15e7acbdb1a3796644c917f7a6def905f1c17ad7f30ad641917343b673a1e4;
        b[10] = 0xff1f000000000000000000000000000000000000000000000000000000000000;
    }

    bytes internal constant FU_SIGNATURE =
        hex"000000000000000000000000000000000291710a3b805786eb57a0f296b5ff7ff77d29e01e5a0cca286791e9eda9bb5713115c8537cae8f95912310ec96c39df000000000000000000000000000000001230295469be85063a96ff43cc1bfd7c865557ea5903c5087a1771091c2f2487a4245ef5a8206282e6690fcccac783a7000000000000000000000000000000000ff8ccc9ab7c95d47d050c98b12bc7dfe4fdac433b313e750e6a91fddadc45b47ca5ec81cd34661f110d6ad0d4f1b2b90000000000000000000000000000000017479deb32ff7aa12499df9480653e64fc5802b5428d093442365d7f515b9ccb812764597399864f925788a6891bdd3e";

    bytes internal constant C1399_AGGREGATE =
        hex"0000000000000000000000000000000003ed3663ba7cd7a6f6e17afccd716fbfe15b57c2757475275abb62e02e94aafb0218b33ec98ba9a1645d9e0b587ef7a1000000000000000000000000000000000530c73399a95928d4cfc7cc454cafb9ee47d4ad3d93e7b94c17afcc02a6c01e71c4704d25e22b161cf545e0dbd72ddc";

    // ── Execution header of FU_EXECUTION_BLOCK_HASH (block 12025760) ──
    bytes32 internal constant EXEC_STATE_ROOT = 0x295460c86b6f647b12ca1b6d3e0b45ea0412cfdd8efe23f8c27fb8bb535ffc33;
    bytes internal constant EXEC_HEADER =
        hex"f902a3a007258ced6005afd99b3bbb79cbe3dc72a5f410f2c65637f92b234e485434e2bba01dcc4de8dec75d7aab85b567b6ccd41ad312451b948a7413f0a142fd40d4934794421df94fe5cb177c666df6402e7de7d368319ec3a0295460c86b6f647b12ca1b6d3e0b45ea0412cfdd8efe23f8c27fb8bb535ffc33a0b8f4128b30a8e205a19d3526aaa49406582839c83ff7b3a29bcdce3dcb871f04a0d60dd3de72ca44df5076ad3cc35825445bd615e43731852778ee6da0573f0782b901001ea44f68a18e5fd107c02118ad579991f9f2294ded62a63b53b8026ff742947b6b89495421a02648b630654372f94323264f982767b6741108411b887a20760eb984ff530a209b8865d9028fd4788631025d8f3821820718a3af0eaf9ca46d192712609e327ca710f00140469c710e78ea2433103445c4829e2af450845ea630a7865b364b16e814bde921f0c7a275e459e1a68d381e296d5006b4531193ee2906f6d2671034604bd44889e4e80be21e02ee31318aee855ca2422f983e9917334a0dd1230492945c0219ee66db5050aa4f32c1954cc9883b53139508004d3a45acd01f0840a25bd3812f10092c09c88635b7208ab9808249778e2f029e0d5a0c8083b77fa0840bebc14184047de82b846ae4625495726275696c6465722e6d6967616c6162732e657468a05c2fd1ace507b82150682e587f809962b9ed308c0937b8d2f55ec7735b93036a8800000000000000000fa0e718ed8ca3203e7d4c88f7a665955ab5d015474fd3e36981018a02764eaf03e683240000840bf00000a0398762af604d5c98bdbcc4dcc48e2eb0b61dcfc8cd18b9a8c58b00ab5ddb831aa0e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855a0b2a33c2309adef8c9fe8656d71c2d53494c324d34b8530eac2bfe836982144bf83aefdbf";
}

contract BlsComplementHarness {
    function verify(bytes memory aggregate, bytes[] memory nonSigners, bytes memory signature, bytes32 signingRoot)
        external
        view
    {
        ClprBeaconBls.aggregateVerifyComplement(aggregate, nonSigners, signature, signingRoot);
    }
}

/// @notice Pins the SSZ hashing, branch folding and BLS domain behind {ClprBeaconSpec} to real Gloas
///         light-client data from Sepolia, and derives every generalized index from the container
///         layouts. Gloas only renumbers fields, so the same gindices apply on mainnet.
contract ClprBeaconSpecGloasTest is Test {
    // Gloas field positions (`gloas/beacon-chain.md`; every field active).
    uint256 internal constant STATE_FINALIZED_CHECKPOINT_FIELD = 20;
    uint256 internal constant STATE_CURRENT_SYNC_COMMITTEE_FIELD = 22;
    uint256 internal constant STATE_NEXT_SYNC_COMMITTEE_FIELD = 23;
    uint256 internal constant BODY_SIGNED_EXECUTION_PAYLOAD_BID_FIELD = 10;
    uint256 internal constant BID_PARENT_BLOCK_HASH_FIELD = 0;
    /// @dev Mainnet's `GLOAS_FORK_VERSION`: a Gloas domain, but another network's.
    bytes4 internal constant MAINNET_GLOAS_FORK_VERSION = 0x07000000;

    BlsComplementHarness internal bls;

    function setUp() public {
        bls = new BlsComplementHarness();
    }

    // ── Spec constants ───────────────────────────────────────────────────────

    function test_gindexDepths_matchGindexBitLength() public pure {
        assertEq(ClprBeaconSpec.FINALIZED_ROOT_GINDEX >> ClprBeaconSpec.FINALIZED_ROOT_DEPTH, 1);
        assertEq(ClprBeaconSpec.CURRENT_SYNC_COMMITTEE_GINDEX >> ClprBeaconSpec.CURRENT_SYNC_COMMITTEE_DEPTH, 1);
        assertEq(ClprBeaconSpec.NEXT_SYNC_COMMITTEE_GINDEX >> ClprBeaconSpec.NEXT_SYNC_COMMITTEE_DEPTH, 1);
        assertEq(ClprBeaconSpec.EXECUTION_BLOCK_HASH_GINDEX >> ClprBeaconSpec.EXECUTION_BLOCK_HASH_DEPTH, 1);
    }

    /// @dev `BeaconState` is a progressive container; `finalized_checkpoint` is a plain
    ///      `Checkpoint(epoch, root)`.
    function test_stateGindices_matchProgressiveLayout() public pure {
        uint256 checkpoint = _progressiveFieldGindex(1, STATE_FINALIZED_CHECKPOINT_FIELD);
        assertEq(ClprBeaconSpec.FINALIZED_ROOT_GINDEX, checkpoint * 2 + 1, "finalized_checkpoint.root");
        assertEq(
            ClprBeaconSpec.CURRENT_SYNC_COMMITTEE_GINDEX,
            _progressiveFieldGindex(1, STATE_CURRENT_SYNC_COMMITTEE_FIELD),
            "current_sync_committee"
        );
        assertEq(
            ClprBeaconSpec.NEXT_SYNC_COMMITTEE_GINDEX,
            _progressiveFieldGindex(1, STATE_NEXT_SYNC_COMMITTEE_FIELD),
            "next_sync_committee"
        );
    }

    /// @dev `BeaconBlockBody` and `ExecutionPayloadBid` are progressive containers;
    ///      `SignedExecutionPayloadBid(message, signature)` is plain.
    function test_executionBlockHashGindex_matchesProgressiveLayout() public pure {
        uint256 signedBid = _progressiveFieldGindex(1, BODY_SIGNED_EXECUTION_PAYLOAD_BID_FIELD);
        uint256 message = signedBid * 2;
        assertEq(
            ClprBeaconSpec.EXECUTION_BLOCK_HASH_GINDEX,
            _progressiveFieldGindex(message, BID_PARENT_BLOCK_HASH_FIELD),
            "signed_execution_payload_bid.message.parent_block_hash"
        );
    }

    /// @dev EIP-7495 / EIP-7916: a progressive container's root is `hash(data, active_fields)`, and
    ///      `data` is `hash(subtree(first n), progressive(rest, 4n))` starting from n = 1.
    function _progressiveFieldGindex(uint256 container, uint256 field) private pure returns (uint256) {
        uint256 node = container * 2;
        uint256 leaves = 1;
        while (field >= leaves) {
            field -= leaves;
            node = node * 2 + 1;
            leaves *= 4;
        }
        return node * 2 * leaves + field;
    }

    // ── Finality branch, gindex 735 ──────────────────────────────────────────

    function test_finalityBranch_rotationUpdate_foldsToAttestedStateRoot() public pure {
        assertTrue(
            ClprBeaconSsz.verifyProof(
                ClprBeaconSsz.beaconBlockHeaderRoot(_rotFinalized()),
                SepoliaGloasLightClientFixture.rotFinalityBranch(),
                SepoliaGloasLightClientFixture.ROT_ATTESTED_STATE_ROOT,
                ClprBeaconSpec.FINALIZED_ROOT_GINDEX
            )
        );
    }

    function test_finalityBranch_finalityUpdate_foldsToAttestedStateRoot() public pure {
        assertTrue(
            ClprBeaconSsz.verifyProof(
                ClprBeaconSsz.beaconBlockHeaderRoot(_fuFinalized()),
                SepoliaGloasLightClientFixture.fuFinalityBranch(),
                SepoliaGloasLightClientFixture.FU_ATTESTED_STATE_ROOT,
                ClprBeaconSpec.FINALIZED_ROOT_GINDEX
            )
        );
    }

    /// @dev The first sibling of the finality branch is `finalized_checkpoint.epoch`, little-endian.
    function test_finalityBranch_firstSiblingIsCheckpointEpoch() public pure {
        uint64 epoch = SepoliaGloasLightClientFixture.FU_FINALIZED_SLOT / 32;
        bytes32 sibling = SepoliaGloasLightClientFixture.fuFinalityBranch()[0];
        assertEq(sibling, bytes32(uint256(_swap64(epoch)) << 192));
    }

    // ── Next-sync-committee branch, gindex 2946 ──────────────────────────────

    /// @dev The leaf is rebuilt the way a rotation rebuilds it: from the `pubkeys` root and the
    ///      uncompressed aggregate.
    function test_nextCommitteeBranch_rotationUpdate_foldsToAttestedStateRoot() public pure {
        bytes32 leaf = ClprBeaconSsz.syncCommitteeRoot(
            SepoliaGloasLightClientFixture.ROT_NEXT_COMMITTEE_PUBKEYS_ROOT,
            SepoliaGloasLightClientFixture.ROT_NEXT_COMMITTEE_AGGREGATE
        );
        assertTrue(
            ClprBeaconSsz.verifyProof(
                leaf,
                SepoliaGloasLightClientFixture.rotNextCommitteeBranch(),
                SepoliaGloasLightClientFixture.ROT_ATTESTED_STATE_ROOT,
                ClprBeaconSpec.NEXT_SYNC_COMMITTEE_GINDEX
            )
        );
    }

    // ── Execution block hash, gindex 2856 ────────────────────────────────────

    /// @dev The verifier's execution step: the header hashes to the bid's `parent_block_hash`, which
    ///      folds to the finalized `body_root`.
    function test_executionHeader_foldsToFinalizedBodyRoot() public pure {
        bytes memory header = SepoliaGloasLightClientFixture.EXEC_HEADER;
        assertEq(keccak256(header), SepoliaGloasLightClientFixture.FU_EXECUTION_BLOCK_HASH, "header hash");
        assertTrue(
            ClprBeaconSsz.verifyProof(
                keccak256(header),
                SepoliaGloasLightClientFixture.fuExecutionBranch(),
                SepoliaGloasLightClientFixture.FU_FINALIZED_BODY_ROOT,
                ClprBeaconSpec.EXECUTION_BLOCK_HASH_GINDEX
            )
        );
    }

    /// @dev A real Amsterdam header has 23 fields (`blockAccessListHash`, `slotNumber` appended).
    function test_executionHeaderStateRoot_readsAmsterdamHeader() public pure {
        assertEq(
            EthMainnetCodec.executionHeaderStateRoot(SepoliaGloasLightClientFixture.EXEC_HEADER),
            SepoliaGloasLightClientFixture.EXEC_STATE_ROOT
        );
    }

    // ── Branch length must equal the gindex depth ────────────────────────────

    function test_verifyProof_branchShorterThanDepth_returnsFalse() public pure {
        bytes32 leaf = SepoliaGloasLightClientFixture.FU_EXECUTION_BLOCK_HASH;
        bytes32[] memory full = SepoliaGloasLightClientFixture.fuExecutionBranch();
        bytes32[] memory shorter = new bytes32[](full.length - 1);
        for (uint256 i = 0; i < shorter.length; i++) {
            shorter[i] = full[i];
        }
        // Folding all but the last sibling reproduces a real internal node of the body tree;
        // only the depth check stops it from being accepted at the gindex-2856 leaf position.
        bytes32 node = leaf;
        uint256 idx = ClprBeaconSpec.EXECUTION_BLOCK_HASH_GINDEX;
        for (uint256 i = 0; i < shorter.length; i++) {
            node = (idx & 1) == 1
                ? sha256(abi.encodePacked(shorter[i], node))
                : sha256(abi.encodePacked(node, shorter[i]));
            idx >>= 1;
        }
        bytes32[] memory last = new bytes32[](1);
        last[0] = full[full.length - 1];
        assertTrue(ClprBeaconSsz.verifyProof(node, last, SepoliaGloasLightClientFixture.FU_FINALIZED_BODY_ROOT, idx));
        assertFalse(ClprBeaconSsz.verifyProof(leaf, shorter, node, ClprBeaconSpec.EXECUTION_BLOCK_HASH_GINDEX));
    }

    function test_verifyProof_branchLongerThanDepth_returnsFalse() public pure {
        bytes32[] memory full = SepoliaGloasLightClientFixture.fuExecutionBranch();
        bytes32[] memory longer = new bytes32[](full.length + 1);
        for (uint256 i = 0; i < full.length; i++) {
            longer[i] = full[i];
        }
        assertFalse(
            ClprBeaconSsz.verifyProof(
                SepoliaGloasLightClientFixture.FU_EXECUTION_BLOCK_HASH,
                longer,
                SepoliaGloasLightClientFixture.FU_FINALIZED_BODY_ROOT,
                ClprBeaconSpec.EXECUTION_BLOCK_HASH_GINDEX
            )
        );
    }

    // ── Sync-committee signatures with the Gloas domain ──────────────────────

    function test_syncSignature_rotationUpdate_verifiesWithGloasDomain() public view {
        bls.verify(
            SepoliaGloasLightClientFixture.C1399_AGGREGATE,
            new bytes[](0),
            SepoliaGloasLightClientFixture.ROT_SIGNATURE,
            _signingRoot(_rotAttested(), SepoliaGloasLightClientFixture.GLOAS_FORK_VERSION)
        );
    }

    function test_syncSignature_finalityUpdate_verifiesWithGloasDomain() public view {
        bls.verify(
            SepoliaGloasLightClientFixture.C1399_AGGREGATE,
            new bytes[](0),
            SepoliaGloasLightClientFixture.FU_SIGNATURE,
            _signingRoot(_fuAttested(), SepoliaGloasLightClientFixture.GLOAS_FORK_VERSION)
        );
    }

    function test_syncSignature_otherForkVersion_reverts() public {
        bytes32 signingRoot = _signingRoot(_fuAttested(), MAINNET_GLOAS_FORK_VERSION);
        vm.expectRevert(ClprBeaconBls.BlsSignatureInvalid.selector);
        bls.verify(
            SepoliaGloasLightClientFixture.C1399_AGGREGATE,
            new bytes[](0),
            SepoliaGloasLightClientFixture.FU_SIGNATURE,
            signingRoot
        );
    }

    /// @dev Both updates are signed in their attested period, one slot later.
    function test_signatureSlots_followAttestedSlots() public pure {
        assertEq(
            SepoliaGloasLightClientFixture.ROT_SIGNATURE_SLOT, SepoliaGloasLightClientFixture.ROT_ATTESTED_SLOT + 1
        );
        assertEq(SepoliaGloasLightClientFixture.FU_SIGNATURE_SLOT, SepoliaGloasLightClientFixture.FU_ATTESTED_SLOT + 1);
    }

    // ── Helpers ──────────────────────────────────────────────────────────────

    function _signingRoot(ClprBeaconSpec.BeaconBlockHeader memory attested, bytes4 forkVersion)
        internal
        pure
        returns (bytes32)
    {
        bytes32 domain = ClprBeaconSsz.computeSyncCommitteeDomain(
            forkVersion, SepoliaGloasLightClientFixture.GENESIS_VALIDATORS_ROOT
        );
        return ClprBeaconSsz.computeSigningRoot(ClprBeaconSsz.beaconBlockHeaderRoot(attested), domain);
    }

    function _rotAttested() internal pure returns (ClprBeaconSpec.BeaconBlockHeader memory) {
        return ClprBeaconSpec.BeaconBlockHeader({
            slot: SepoliaGloasLightClientFixture.ROT_ATTESTED_SLOT,
            proposerIndex: SepoliaGloasLightClientFixture.ROT_ATTESTED_PROPOSER,
            parentRoot: SepoliaGloasLightClientFixture.ROT_ATTESTED_PARENT_ROOT,
            stateRoot: SepoliaGloasLightClientFixture.ROT_ATTESTED_STATE_ROOT,
            bodyRoot: SepoliaGloasLightClientFixture.ROT_ATTESTED_BODY_ROOT
        });
    }

    function _rotFinalized() internal pure returns (ClprBeaconSpec.BeaconBlockHeader memory) {
        return ClprBeaconSpec.BeaconBlockHeader({
            slot: SepoliaGloasLightClientFixture.ROT_FINALIZED_SLOT,
            proposerIndex: SepoliaGloasLightClientFixture.ROT_FINALIZED_PROPOSER,
            parentRoot: SepoliaGloasLightClientFixture.ROT_FINALIZED_PARENT_ROOT,
            stateRoot: SepoliaGloasLightClientFixture.ROT_FINALIZED_STATE_ROOT,
            bodyRoot: SepoliaGloasLightClientFixture.ROT_FINALIZED_BODY_ROOT
        });
    }

    function _fuAttested() internal pure returns (ClprBeaconSpec.BeaconBlockHeader memory) {
        return ClprBeaconSpec.BeaconBlockHeader({
            slot: SepoliaGloasLightClientFixture.FU_ATTESTED_SLOT,
            proposerIndex: SepoliaGloasLightClientFixture.FU_ATTESTED_PROPOSER,
            parentRoot: SepoliaGloasLightClientFixture.FU_ATTESTED_PARENT_ROOT,
            stateRoot: SepoliaGloasLightClientFixture.FU_ATTESTED_STATE_ROOT,
            bodyRoot: SepoliaGloasLightClientFixture.FU_ATTESTED_BODY_ROOT
        });
    }

    function _fuFinalized() internal pure returns (ClprBeaconSpec.BeaconBlockHeader memory) {
        return ClprBeaconSpec.BeaconBlockHeader({
            slot: SepoliaGloasLightClientFixture.FU_FINALIZED_SLOT,
            proposerIndex: SepoliaGloasLightClientFixture.FU_FINALIZED_PROPOSER,
            parentRoot: SepoliaGloasLightClientFixture.FU_FINALIZED_PARENT_ROOT,
            stateRoot: SepoliaGloasLightClientFixture.FU_FINALIZED_STATE_ROOT,
            bodyRoot: SepoliaGloasLightClientFixture.FU_FINALIZED_BODY_ROOT
        });
    }

    function _swap64(uint64 v) internal pure returns (uint64 r) {
        for (uint256 i = 0; i < 8; i++) {
            r = (r << 8) | (v & 0xff);
            v >>= 8;
        }
    }
}
