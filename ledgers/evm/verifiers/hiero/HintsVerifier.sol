// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {SafeCast} from "@openzeppelin/contracts/utils/math/SafeCast.sol";
import {ClprBls12381} from "@hiero-ledger/clpr/verifiers/proof/beacon/ClprBls12381.sol";

/// @dev Byte length of an ArkWorks-uncompressed hinTS V2 verification key.
uint256 constant HINTS_VK_LEN = 1096;

/// @dev Byte length of an ArkWorks-uncompressed hinTS V2 aggregate signature.
uint256 constant HINTS_SIG_LEN = 1248;

/// @dev Byte length of the signature prefix aggPk (96) ‖ aggWeight (32) that `verifyCachedAggregate`'s
///      commitment is the keccak256 of.
uint256 constant HINTS_AGG_COMMITMENT_LEN = 128;

/// @dev The aggregate commitment keccak256(aggPk ‖ aggWeight) of a hinTS V2 aggregate signature.
function hintsAggCommitment(bytes calldata hintSig) pure returns (bytes32) {
    return keccak256(hintSig[0:HINTS_AGG_COMMITMENT_LEN]);
}

/// @dev `hintsAggCommitment` of a signature held in memory, at least `HINTS_AGG_COMMITMENT_LEN` bytes long.
function hintsAggCommitmentInMemory(bytes memory hintSig) pure returns (bytes32 commitment) {
    assembly ("memory-safe") {
        commitment := keccak256(add(hintSig, 0x20), HINTS_AGG_COMMITMENT_LEN)
    }
}

/// @title HintsVerifier
/// @notice Verifies Hiero hinTS aggregate BLS12-381 signatures, such as those over a block root or a successor key.
/// @dev Port of hiero-cryptography `hints.rs` verification (3.23.0–3.25.0) on EIP-2537 precompiles.
contract HintsVerifier {
    // hinTS cryptographic parameters

    /// @dev Hash-to-curve domain-separation tag for the Hiero hinTS BLS scheme.
    bytes internal constant HIERO_DST = "BLS_SIG_BLS12381G2_XMD:SHA-256_SSWU_RO_POP_";

    // ArkWorks wire-format sizes for BLS12-381 elements.
    // (Hiero uses ArkWorks-uncompressed for VK/sig and ArkWorks-compressed
    // for the Fiat-Shamir transcript — NEITHER is EIP-2537 wire format.)

    uint256 internal constant ARK_FR_LEN = 32; // Fr little-endian
    uint256 internal constant ARK_G1_COMP_LEN = 48; // ZCash-style flagged x_BE
    uint256 internal constant ARK_G2_COMP_LEN = 96; // ZCash-style flagged (xIm_BE || xRe_BE)
    /// @dev Top three bits of an uncompressed point's first byte: compression, infinity, y-sign.
    uint8 internal constant ARK_FLAG_MASK = 0xe0;
    uint8 internal constant ARK_INFINITY_FLAG = 0x40;

    // hinTS VK byte offsets

    uint256 internal constant VK_OFFSET_N = 0; //   8 B   u64 LE
    uint256 internal constant VK_OFFSET_TOTAL_WEIGHT = 8; //  32 B   Fr LE
    uint256 internal constant VK_OFFSET_G0 = 40; //  96 B   G1 — SRS base [1]₁
    uint256 internal constant VK_OFFSET_H0 = 136; // 192 B   G2 — SRS [1]₂
    uint256 internal constant VK_OFFSET_H1 = 328; // 192 B   G2 — SRS [τ]₂
    uint256 internal constant VK_OFFSET_LN_MINUS_1 = 520; //  96 B   G1 — [L_{n-1}(τ)]₁
    uint256 internal constant VK_OFFSET_W = 616; //  96 B   G1 — [W(τ)]₁
    uint256 internal constant VK_OFFSET_SK = 712; // 192 B   G2 — [SK(τ)]₂
    uint256 internal constant VK_OFFSET_Z = 904; // 192 B   G2 — [Z(τ)]₂

    // hinTS signature byte offsets

    uint256 internal constant SIG_OFFSET_AGG_PK = 0; //  96 B   G1
    uint256 internal constant SIG_OFFSET_AGG_WEIGHT = 96; //  32 B   Fr LE
    uint256 internal constant SIG_OFFSET_AGG_SIG = 128; // 192 B   G2
    uint256 internal constant SIG_OFFSET_B = 320; //  96 B   G1
    uint256 internal constant SIG_OFFSET_QX = 416; //  96 B   G1
    uint256 internal constant SIG_OFFSET_QX_MUL_TAU = 512; //  96 B   G1
    uint256 internal constant SIG_OFFSET_QZ = 608; //  96 B   G1
    uint256 internal constant SIG_OFFSET_PARSUM = 704; //  96 B   G1
    uint256 internal constant SIG_OFFSET_QMRG = 800; //  96 B   G1  merged quotient
    uint256 internal constant SIG_OFFSET_OPENING_R = 896; //  96 B   G1
    uint256 internal constant SIG_OFFSET_OPENING_R_DIV_OMEGA = 992; //  96 B   G1
    uint256 internal constant SIG_OFFSET_PARSUM_OF_R = 1088; //  32 B   Fr
    uint256 internal constant SIG_OFFSET_PARSUM_OF_R_DIV_OMG = 1120; //  32 B   Fr
    uint256 internal constant SIG_OFFSET_W_OF_R = 1152; //  32 B   Fr
    uint256 internal constant SIG_OFFSET_B_OF_R = 1184; //  32 B   Fr
    uint256 internal constant SIG_OFFSET_QMRG_OF_R = 1216; //  32 B   Fr

    // BLS12-381 Fr modulus (scalar field order).

    uint256 internal constant BLS_FR_ORDER = 0x73eda753299d7d483339d80809a1d80553bda402fffe5bfeffffffff00000001;

    // hinTS verification protocol constants.

    /// @dev Signing threshold: agg_weight > total_weight × NUM / DEN.
    uint256 internal constant THRESHOLD_NUM = 1;
    uint256 internal constant THRESHOLD_DEN = 3;

    /// @dev Domain-separation tags of the three chained Fiat-Shamir challenges.
    bytes internal constant DST_QUOTIENT_MERGE = "HINTS_SIG_BLS12381:FIAT_SHAMIR_V2_QUOTIENT_MERGE";
    bytes internal constant DST_EVALUATION_POINT = "HINTS_SIG_BLS12381:FIAT_SHAMIR_V2_EVALUATION_POINT";
    bytes internal constant DST_OPENING_BATCH = "HINTS_SIG_BLS12381:FIAT_SHAMIR_V2_OPENING_BATCH";

    /// @dev ArkWorks expand_message_xmd output length used for hash-to-Fr.
    ///      Deviates from RFC 9380 by using Z_pad = L = 48 instead of s_in_bytes = 64.
    uint256 internal constant ARK_HASH_TO_FR_LEN = 48;

    /// @dev BLS12-381 Fr 2-adicity. The largest power-of-2 subgroup has order 2^32.
    uint256 internal constant BLS_FR_TWO_ADICITY = 32;

    /// @dev ω⁻¹ mod r, where ω is the arkworks BLS12-381 Fr `TWO_ADIC_ROOT_OF_UNITY` (order 2^32):
    ///      ω = 0x16a2a19edfe81f20d09b681922c813b4b63683508c2280b93829971f439f0d2b.
    uint256 internal constant BLS_FR_TWO_ADIC_ROOT_INV =
        0x0538a6f66e19c653ed4f2f74a35d01686f67d4a2b566f8330fb4d6e13cf19a78;

    /// @dev 2⁻¹ mod r = (r + 1) / 2.
    uint256 internal constant BLS_FR_INV_TWO = 0x39f6d3a994cebea4199cec0404d0ec02a9ded2017fff2dff7fffffff80000001;

    error HieroHintsBadVkLen(uint256 got);
    error HieroHintsBadSigLen(uint256 got);
    /// @notice The message passed to `verifyAggregate` is empty.
    error HieroHintsEmptyMessage();
    /// @dev `n` (address-book size, read from hintVk[0..8]) must be a power of
    ///      two in [2, 2^32]. Anything else either breaks the polynomial
    ///      domain assumption or exceeds Fr 2-adicity.
    error HieroHintsBadN(uint64 got);
    error HieroHintsBelowThreshold();
    /// @notice The aggregate weight exceeds the key's total weight.
    error HieroHintsWeightAboveTotal();
    /// @notice The key's total weight is zero.
    error HieroHintsZeroTotalWeight();
    /// @notice The key's g0, [1]₂ or [τ]₂ is the point at infinity, which makes the pairing checks vacuous.
    error HieroHintsInfinityGenerator();
    error HieroHintsKzgMergedFailed();
    error HieroHintsKzgShiftedFailed();
    error HieroHintsBSkIdentityFailed();
    error HieroHintsDegreeBoundFailed();
    error HieroHintsFinalPairingFailed();
    /// @notice A scalar in the VK or signature is not a canonical Fr element.
    error HieroHintsNonCanonicalScalar();
    /// @notice A point in the VK or signature is all zero without the Arkworks infinity flag, carries a flag
    ///         other than a bare infinity flag followed by zero bytes, or is a G1 point negated here whose y is
    ///         not below p.
    error HieroHintsNonCanonicalPoint();
    /// @notice aggPk or aggSig is the point at infinity, which satisfies the BLS equation trivially.
    error HieroHintsInfinityAggregate();
    /// @notice Z_H(r) = 0, so the merged relation is undefined.
    error HieroHintsVanishingZero();
    /// @notice The merged quotient relation at r does not hold.
    error HieroHintsMergedRelationFailed();
    /// @notice keccak256(aggPk ‖ aggWeight) of the signature differs from the commitment passed to
    ///         `verifyCachedAggregate`.
    error HieroHintsAggregateCommitmentMismatch();

    struct Challenges {
        uint256 chiQ;
        uint256 r;
        uint256 chiOp;
    }

    /// @notice Verify a hinTS aggregate signature over arbitrary message bytes, such as a successor
    ///         verification key authorized at a roster handoff.
    /// @dev    Authenticates the signers against `hintVk` only; the caller must already trust `hintVk`.
    ///         Reverts on any failed check.
    /// @param hintVk 1,096-byte uncompressed hinTS verification key.
    /// @param hintSig 1,248-byte hinTS aggregate signature.
    /// @param message Non-empty signed bytes, hashed to G2 under the same DST as block roots.
    function verifyAggregate(bytes calldata hintVk, bytes calldata hintSig, bytes calldata message) external view {
        if (message.length == 0) revert HieroHintsEmptyMessage();
        _verifyHintsAggregate(hintVk, hintSig, message);
    }

    /// @notice Verify a hinTS aggregate signature whose aggregate key and weight were already authenticated by a
    ///         full `verifyAggregate` under the same `hintVk`.
    /// @dev    Runs only the threshold check and the BLS pairing e(aggPk, H(m)) · e(−g0, aggSig) = 1. The pairing
    ///         alone is forgeable with a self-chosen aggPk; this is sound only if `aggCommitment` was taken from a
    ///         signature that passed `verifyAggregate` under this `hintVk`, because those checks depend on
    ///         (hintVk, aggPk, aggWeight) and not on the message. The caller must pin `hintVk` and must never
    ///         accept `aggCommitment` from the party supplying the signature. Reverts on any failed check.
    /// @param hintVk 1,096-byte uncompressed hinTS verification key.
    /// @param hintSig 1,248-byte hinTS aggregate signature.
    /// @param message Non-empty signed bytes, hashed to G2 under the same DST as block roots.
    /// @param aggCommitment keccak256 of the first `HINTS_AGG_COMMITMENT_LEN` bytes (aggPk ‖ aggWeight) of the
    ///        previously verified signature.
    function verifyCachedAggregate(
        bytes calldata hintVk,
        bytes calldata hintSig,
        bytes calldata message,
        bytes32 aggCommitment
    ) external view {
        if (message.length == 0) revert HieroHintsEmptyMessage();
        if (hintVk.length != HINTS_VK_LEN) revert HieroHintsBadVkLen(hintVk.length);
        if (hintSig.length != HINTS_SIG_LEN) revert HieroHintsBadSigLen(hintSig.length);
        if (hintsAggCommitment(hintSig) != aggCommitment) {
            revert HieroHintsAggregateCommitmentMismatch();
        }
        _checkThreshold(hintVk, hintSig);
        _verifyBls12381SignaturePairing(message, hintSig, _arkG1ToEip2537(hintVk, VK_OFFSET_G0));
    }

    /// @notice Check that `hintVk` is a well-formed hinTS verification key.
    /// @dev    Needed for a key authenticated only by a signature, such as a provenance successor: the
    ///         verification equations never pair [L_{n-1}(τ)]₁, and a zero total weight or an infinity
    ///         generator makes them vacuous. A point with a non-canonical ArkWorks flag encoding reverts
    ///         with `HieroHintsNonCanonicalPoint`; one with a coordinate ≥ p, off its curve or outside the
    ///         prime-order subgroup reverts with `ClprBls12381.BlsPrecompileCallFailed`, because EIP-2537
    ///         MSMs reject such inputs.
    /// @param hintVk 1,096-byte uncompressed hinTS verification key.
    function validateKey(bytes calldata hintVk) external view {
        if (hintVk.length != HINTS_VK_LEN) revert HieroHintsBadVkLen(hintVk.length);
        _readDomainSize(hintVk);
        if (_readFrLe(hintVk, VK_OFFSET_TOTAL_WEIGHT) == 0) revert HieroHintsZeroTotalWeight();
        if (
            _isArkInfinity(hintVk, VK_OFFSET_G0, 96) || _isArkInfinity(hintVk, VK_OFFSET_H0, 192)
                || _isArkInfinity(hintVk, VK_OFFSET_H1, 192)
        ) revert HieroHintsInfinityGenerator();

        // The MSM outputs are unused: the precompile reverts unless every input point is canonical and in G1 / G2.
        // slither-disable-next-line unused-return
        ClprBls12381.g1Msm(
            abi.encodePacked(
                _arkG1ToEip2537(hintVk, VK_OFFSET_G0),
                uint256(1),
                _arkG1ToEip2537(hintVk, VK_OFFSET_LN_MINUS_1),
                uint256(1),
                _arkG1ToEip2537(hintVk, VK_OFFSET_W),
                uint256(1)
            )
        );
        // slither-disable-next-line unused-return
        ClprBls12381.g2Msm(
            abi.encodePacked(
                _arkG2ToEip2537(hintVk, VK_OFFSET_H0),
                uint256(1),
                _arkG2ToEip2537(hintVk, VK_OFFSET_H1),
                uint256(1),
                _arkG2ToEip2537(hintVk, VK_OFFSET_SK),
                uint256(1),
                _arkG2ToEip2537(hintVk, VK_OFFSET_Z),
                uint256(1)
            )
        );
    }

    /// @notice Verify a Hiero hinTS aggregate signature `hintSig` produced under
    ///         the aggregate verification key `hintVk` over `message`.
    function _verifyHintsAggregate(bytes calldata hintVk, bytes calldata hintSig, bytes calldata message)
        internal
        view
    {
        if (hintVk.length != HINTS_VK_LEN) revert HieroHintsBadVkLen(hintVk.length);
        if (hintSig.length != HINTS_SIG_LEN) revert HieroHintsBadSigLen(hintSig.length);

        _checkThreshold(hintVk, hintSig);
        _checkAggregatesNotInfinity(hintSig);

        uint64 n = _readDomainSize(hintVk);

        Challenges memory c = _computeChallenges(hintVk, hintSig);
        uint256 omegaInv = _nthRootOfUnityInverse(n);

        // [L_{n-1}(τ)]₁ is the setup's KZG commitment to the Lagrange basis polynomial L_{n-1} (1 at ω^{n-1}, 0 at
        // every other point of the size-n domain), evaluated at the secret τ. The verifier needs only the scalar
        // L_{n-1}(r), which `_verifyMergedRelation` computes from r, ω and n, so the point enters the Fiat–Shamir
        // transcript and nothing else; no pairing or MSM below would reject it if it were off the curve. This 1-term
        // MSM is that check: the EIP-2537 precompile reverts on a point off the curve or outside the prime-order
        // subgroup, and the output is unused. `validateKey` covers the same point, so for a key that passed it and is
        // pinned by hash (as in `HieroVerifier`) the check is redundant; here it keeps verdicts equal to the native
        // verifier for any key.
        // slither-disable-next-line unused-return
        ClprBls12381.g1Msm(abi.encodePacked(_arkG1ToEip2537(hintVk, VK_OFFSET_LN_MINUS_1), uint256(1)));

        bytes memory g0 = _arkG1ToEip2537(hintVk, VK_OFFSET_G0);
        bytes memory h0 = _arkG2ToEip2537(hintVk, VK_OFFSET_H0);
        bytes memory h1 = _arkG2ToEip2537(hintVk, VK_OFFSET_H1);

        _verifyBls12381SignaturePairing(message, hintSig, g0);
        _verifyMergedRelation(hintSig, n, omegaInv, c);
        _verifyOpeningAtR(hintVk, hintSig, c, g0, h0, h1);
        _verifyOpeningAtRDivOmega(hintSig, mulmod(c.r, omegaInv, BLS_FR_ORDER), g0, h0, h1);
        _verifyBskIdentity(hintVk, hintSig, h0, h1);
        _verifyDegreeBound(hintSig, h0, h1);
    }

    /// @dev Read `n` (address-book size) and require a power of two in [2, 2^32].
    function _readDomainSize(bytes calldata hintVk) internal pure returns (uint64 n) {
        n = _readU64Le(hintVk, VK_OFFSET_N);
        if (n < 2 || (n & (n - 1)) != 0 || uint256(n) > (uint256(1) << BLS_FR_TWO_ADICITY)) revert HieroHintsBadN(n);
    }

    // Per-step helpers. Each one reverts on failure; otherwise returns silently.

    /// @dev Step 0b — Threshold: `aggWeight ≤ totalWeight` and `DEN · aggWeight > NUM · totalWeight`
    ///      DEN × aggWeight can exceed uint256.max
    ///      since aggWeight ≤ r-1 ≈ 2^254, so short-circuit when the multiply
    ///      would overflow.
    function _checkThreshold(bytes calldata hintVk, bytes calldata hintSig) internal pure {
        uint256 totalWeight = _readFrLe(hintVk, VK_OFFSET_TOTAL_WEIGHT);
        uint256 aggWeight = _readFrLe(hintSig, SIG_OFFSET_AGG_WEIGHT);
        if (aggWeight > totalWeight) revert HieroHintsWeightAboveTotal();

        bool thresholdMet;
        if (aggWeight > type(uint256).max / THRESHOLD_DEN) {
            thresholdMet = true;
        } else {
            unchecked {
                thresholdMet = THRESHOLD_DEN * aggWeight > THRESHOLD_NUM * totalWeight;
            }
        }
        if (!thresholdMet) revert HieroHintsBelowThreshold();
    }

    /// @dev An infinity aggPk with an infinity aggSig satisfies the BLS pairing for any message.
    function _checkAggregatesNotInfinity(bytes calldata hintSig) internal pure {
        if (_isArkInfinity(hintSig, SIG_OFFSET_AGG_PK, 96) || _isArkInfinity(hintSig, SIG_OFFSET_AGG_SIG, 192)) {
            revert HieroHintsInfinityAggregate();
        }
    }

    /// @dev Step 4 — BLS sig pairing  e(aggPk, H_G2(m)) · e(-g0, aggSig) == 1
    function _verifyBls12381SignaturePairing(bytes calldata message, bytes calldata hintSig, bytes memory g0)
        internal
        view
    {
        bytes memory hG2 = ClprBls12381.hashToG2(message, HIERO_DST);
        bytes memory aggPk = _arkG1ToEip2537(hintSig, SIG_OFFSET_AGG_PK);
        bytes memory aggSig = _arkG2ToEip2537(hintSig, SIG_OFFSET_AGG_SIG);

        if (!ClprBls12381.pairing(bytes.concat(aggPk, hG2, _negG1Eip(g0), aggSig))) {
            revert HieroHintsFinalPairingFailed();
        }
    }

    /// @dev KZG opening at r of Q = Qmrg + x·ParSum + x²·B + x³·W (x = χ_op), checked as
    ///      e(Q − v·g0 + r·π, h0) = e(π, h1) so every scalar multiplication stays in G1.
    function _verifyOpeningAtR(
        bytes calldata hintVk,
        bytes calldata hintSig,
        Challenges memory c,
        bytes memory g0,
        bytes memory h0,
        bytes memory h1
    ) internal view {
        uint256 x2 = mulmod(c.chiOp, c.chiOp, BLS_FR_ORDER);
        uint256 x3 = mulmod(x2, c.chiOp, BLS_FR_ORDER);
        uint256 evaluation = _merge4(
            _readFrLe(hintSig, SIG_OFFSET_QMRG_OF_R),
            _readFrLe(hintSig, SIG_OFFSET_PARSUM_OF_R),
            _readFrLe(hintSig, SIG_OFFSET_B_OF_R),
            _readFrLe(hintSig, SIG_OFFSET_W_OF_R),
            c.chiOp
        );
        bytes memory openingR = _arkG1ToEip2537(hintSig, SIG_OFFSET_OPENING_R);

        bytes memory input = new bytes(6 * 160);
        _writeMsmTerm(input, 0, _arkG1ToEip2537(hintSig, SIG_OFFSET_QMRG), 1);
        _writeMsmTerm(input, 160, _arkG1ToEip2537(hintSig, SIG_OFFSET_PARSUM), c.chiOp);
        _writeMsmTerm(input, 320, _arkG1ToEip2537(hintSig, SIG_OFFSET_B), x2);
        _writeMsmTerm(input, 480, _arkG1ToEip2537(hintVk, VK_OFFSET_W), x3);
        _writeMsmTerm(input, 640, g0, _frNeg(evaluation));
        _writeMsmTerm(input, 800, openingR, c.r);

        if (!ClprBls12381.pairing(bytes.concat(ClprBls12381.g1Msm(input), h0, _negG1Eip(openingR), h1))) {
            revert HieroHintsKzgMergedFailed();
        }
    }

    /// @dev KZG opening of ParSum at r/ω, in the same G1-only form as `_verifyOpeningAtR`.
    function _verifyOpeningAtRDivOmega(
        bytes calldata hintSig,
        uint256 rDivOmega,
        bytes memory g0,
        bytes memory h0,
        bytes memory h1
    ) internal view {
        bytes memory opening = _arkG1ToEip2537(hintSig, SIG_OFFSET_OPENING_R_DIV_OMEGA);
        bytes memory input = new bytes(3 * 160);
        _writeMsmTerm(input, 0, _arkG1ToEip2537(hintSig, SIG_OFFSET_PARSUM), 1);
        _writeMsmTerm(input, 160, g0, _frNeg(_readFrLe(hintSig, SIG_OFFSET_PARSUM_OF_R_DIV_OMG)));
        _writeMsmTerm(input, 320, opening, rDivOmega);

        if (!ClprBls12381.pairing(bytes.concat(ClprBls12381.g1Msm(input), h0, _negG1Eip(opening), h1))) {
            revert HieroHintsKzgShiftedFailed();
        }
    }

    /// @dev Write one EIP-2537 G1MSM term `(point_128 || scalar_32)` into `buf` at `offset`.
    ///      Direct assembly write avoids a temporary bytes.concat allocation.
    function _writeMsmTerm(bytes memory buf, uint256 offset, bytes memory point, uint256 scalar) internal pure {
        assembly ("memory-safe") {
            let dst := add(add(buf, 0x20), offset)
            mcopy(dst, add(point, 0x20), 128) // 128-byte G1 point
            mstore(add(dst, 128), scalar) // 32-byte scalar
        }
    }

    /// @dev B·SK identity check (hinTS step 7). 4-pair batched pairing.
    ///      Verifies that B·SK = QZ·Z + QX·h1 + aggPK·h0 holds on the curve.
    function _verifyBskIdentity(bytes calldata hintVk, bytes calldata hintSig, bytes memory h0, bytes memory h1)
        internal
        view
    {
        if (!ClprBls12381.pairing(
                bytes.concat(
                    _arkG1ToEip2537(hintSig, SIG_OFFSET_B),
                    _arkG2ToEip2537(hintVk, VK_OFFSET_SK),
                    _negG1Eip(_arkG1ToEip2537(hintSig, SIG_OFFSET_QZ)),
                    _arkG2ToEip2537(hintVk, VK_OFFSET_Z),
                    _negG1Eip(_arkG1ToEip2537(hintSig, SIG_OFFSET_QX)),
                    h1,
                    _negG1Eip(_arkG1ToEip2537(hintSig, SIG_OFFSET_AGG_PK)),
                    h0
                )
            )) {
            revert HieroHintsBSkIdentityFailed();
        }
    }

    /// @dev p1 + χ·p2 + χ²·p3 + χ³·p4 == qMrg(r)·Z_H(r), with χ = χ_Q and
    ///      p1: parsum recurrence, p2: bitmap binary, p3: parsum endpoint, p4: bitmap endpoint.
    function _verifyMergedRelation(bytes calldata hintSig, uint64 n, uint256 omegaInv, Challenges memory c)
        internal
        view
    {
        uint256 logN = _log2(n);
        // n = 2^logN: r^n by logN squarings, n⁻¹ = (2⁻¹)^logN, and ω^{n-1} = ω⁻¹.
        uint256 vanishing = addmod(_frSquareN(c.r, logN), BLS_FR_ORDER - 1, BLS_FR_ORDER);
        if (vanishing == 0) revert HieroHintsVanishingZero();
        uint256 omegaPowNm1 = omegaInv;
        uint256 nInv = 1;
        for (uint256 i; i < logN; ++i) {
            nInv = mulmod(nInv, BLS_FR_INV_TWO, BLS_FR_ORDER);
        }
        // L_{n-1}(r) = (ω^{n-1}·n⁻¹) · (Z_H(r) · (r − ω^{n-1})⁻¹)
        uint256 lnMinus1 = mulmod(
            mulmod(omegaPowNm1, nInv, BLS_FR_ORDER),
            mulmod(vanishing, _frInv(addmod(c.r, _frNeg(omegaPowNm1), BLS_FR_ORDER)), BLS_FR_ORDER),
            BLS_FR_ORDER
        );

        uint256 parsumR = _readFrLe(hintSig, SIG_OFFSET_PARSUM_OF_R);
        uint256 bR = _readFrLe(hintSig, SIG_OFFSET_B_OF_R);
        uint256 weightTerm = addmod(
            _readFrLe(hintSig, SIG_OFFSET_W_OF_R),
            _frNeg(mulmod(_readFrLe(hintSig, SIG_OFFSET_AGG_WEIGHT), lnMinus1, BLS_FR_ORDER)),
            BLS_FR_ORDER
        );
        uint256 p1 = addmod(
            addmod(parsumR, _frNeg(_readFrLe(hintSig, SIG_OFFSET_PARSUM_OF_R_DIV_OMG)), BLS_FR_ORDER),
            _frNeg(mulmod(weightTerm, bR, BLS_FR_ORDER)),
            BLS_FR_ORDER
        );
        uint256 p2 = addmod(mulmod(bR, bR, BLS_FR_ORDER), _frNeg(bR), BLS_FR_ORDER);
        uint256 p3 = mulmod(lnMinus1, parsumR, BLS_FR_ORDER);
        uint256 p4 = mulmod(lnMinus1, addmod(bR, BLS_FR_ORDER - 1, BLS_FR_ORDER), BLS_FR_ORDER);

        uint256 rhs = mulmod(_readFrLe(hintSig, SIG_OFFSET_QMRG_OF_R), vanishing, BLS_FR_ORDER);
        if (_merge4(p1, p2, p3, p4, c.chiQ) != rhs) revert HieroHintsMergedRelationFailed();
    }

    /// @dev a0 + x·a1 + x²·a2 + x³·a3
    function _merge4(uint256 a0, uint256 a1, uint256 a2, uint256 a3, uint256 x) internal pure returns (uint256) {
        uint256 acc = addmod(a2, mulmod(x, a3, BLS_FR_ORDER), BLS_FR_ORDER);
        acc = addmod(a1, mulmod(x, acc, BLS_FR_ORDER), BLS_FR_ORDER);
        return addmod(a0, mulmod(x, acc, BLS_FR_ORDER), BLS_FR_ORDER);
    }

    /// @dev Degree bound check (hinTS step 9).
    ///      Verifies e([Qx]₁, [τ]₂) · e(−[Qx·τ]₁, [1]₂) == 1.
    function _verifyDegreeBound(bytes calldata hintSig, bytes memory h0, bytes memory h1) internal view {
        if (!ClprBls12381.pairing(
                bytes.concat(
                    _arkG1ToEip2537(hintSig, SIG_OFFSET_QX),
                    h1,
                    _negG1Eip(_arkG1ToEip2537(hintSig, SIG_OFFSET_QX_MUL_TAU)),
                    h0
                )
            )) {
            revert HieroHintsDegreeBoundFailed();
        }
    }

    /// @dev Read a 32-byte little-endian Fr element from `src` at `offset`.
    ///      Rejects values ≥ BLS_FR_ORDER: the transcript hashes the raw bytes, so a reduced
    ///      non-canonical value would differ from what the challenges commit to.
    function _readFrLe(bytes calldata src, uint256 offset) internal pure returns (uint256 v) {
        bytes32 raw;
        assembly ("memory-safe") {
            raw := calldataload(add(src.offset, offset))
        }
        v = _reverseBytes32(uint256(raw));
        if (v >= BLS_FR_ORDER) revert HieroHintsNonCanonicalScalar();
    }

    /// @dev Byte-reverse a uint256 (treats it as 32-byte big-endian or vice
    ///      versa). Standard bit-twiddling — same trick as in Solady etc.
    function _reverseBytes32(uint256 v) internal pure returns (uint256) {
        v = (v & 0xff00ff00ff00ff00ff00ff00ff00ff00ff00ff00ff00ff00ff00ff00ff00ff00) >> 8
            | (v & 0x00ff00ff00ff00ff00ff00ff00ff00ff00ff00ff00ff00ff00ff00ff00ff00ff) << 8;
        v = (v & 0xffff0000ffff0000ffff0000ffff0000ffff0000ffff0000ffff0000ffff0000) >> 16
            | (v & 0x0000ffff0000ffff0000ffff0000ffff0000ffff0000ffff0000ffff0000ffff) << 16;
        v = (v & 0xffffffff00000000ffffffff00000000ffffffff00000000ffffffff00000000) >> 32
            | (v & 0x00000000ffffffff00000000ffffffff00000000ffffffff00000000ffffffff) << 32;
        v = (v & 0xffffffffffffffff0000000000000000ffffffffffffffff0000000000000000) >> 64
            | (v & 0x0000000000000000ffffffffffffffff0000000000000000ffffffffffffffff) << 64;
        v = v >> 128 | v << 128;
        return v;
    }

    /// @dev True iff the 48-byte big-endian Fp value at `src[fpOffset:fpOffset+48]`
    ///      is strictly greater than (p−1)/2. Used for compressed-point y-sign.
    function _isFpAboveHalf(bytes calldata src, uint256 fpOffset) internal pure returns (bool) {
        uint256 hi32; // top 32 bytes of the loaded word
        uint256 lo32; // next 32 bytes
        assembly ("memory-safe") {
            hi32 := calldataload(add(src.offset, fpOffset))
            lo32 := calldataload(add(src.offset, add(fpOffset, 16)))
        }
        uint256 hi = hi32 >> 128; // upper 16 bytes of the 48-byte BE value
        if (hi > ClprBls12381.P_HALF_HI) return true;
        if (hi < ClprBls12381.P_HALF_HI) return false;
        return lo32 > ClprBls12381.P_HALF_LO;
    }

    /// @dev True iff the 48-byte Fp value at `src[fpOffset:fpOffset+48]` is zero.
    function _isFpZero(bytes calldata src, uint256 fpOffset) internal pure returns (bool) {
        uint256 hi32;
        uint256 lo32;
        assembly ("memory-safe") {
            hi32 := calldataload(add(src.offset, fpOffset))
            lo32 := calldataload(add(src.offset, add(fpOffset, 16)))
        }
        return (hi32 >> 128) == 0 && lo32 == 0;
    }

    /// @dev True iff the `len`-byte point at `src[offset:]` is all zero.
    function _isZeroPoint(bytes calldata src, uint256 offset, uint256 len) internal pure returns (bool) {
        for (uint256 i; i < len; i += 48) {
            if (!_isFpZero(src, offset + i)) return false;
        }
        return true;
    }

    /// @dev True iff the `len`-byte ArkWorks-uncompressed point at `src[offset:]` is the point at infinity.
    ///      ArkWorks encodes it as first byte 0x40 and all other bytes zero; any other flagged encoding, or
    ///      an unflagged all-zero point, is non-canonical and reverts with `HieroHintsNonCanonicalPoint`.
    function _isArkInfinity(bytes calldata src, uint256 offset, uint256 len) internal pure returns (bool) {
        // Fast path: clear flag bits plus a non-zero first word rule out both infinity and the non-canonical
        // all-zero encoding. An out-of-range offset skips it so `src[offset]` below does the bounds check.
        bool canonicalFinite;
        assembly ("memory-safe") {
            let first := calldataload(add(src.offset, offset))
            canonicalFinite := and(
                lt(offset, src.length),
                and(iszero(and(byte(0, first), ARK_FLAG_MASK)), iszero(iszero(first)))
            )
        }
        if (canonicalFinite) return false;
        uint8 lead = uint8(src[offset]);
        if (lead & ARK_FLAG_MASK == 0) {
            // An all-zero point has lead == 0, so any other unflagged lead byte is already non-zero.
            if (lead == 0 && _isZeroPoint(src, offset, len)) revert HieroHintsNonCanonicalPoint();
            return false;
        }
        if (lead != ARK_INFINITY_FLAG) revert HieroHintsNonCanonicalPoint();
        // `len` is 96 or 192, a whole number of words, so the loop covers exactly the point's bytes 1..len-1.
        uint256 rest;
        assembly ("memory-safe") {
            let p := add(src.offset, offset)
            rest := shl(8, calldataload(p))
            for { let i := 32 } lt(i, len) { i := add(i, 32) } { rest := or(rest, calldataload(add(p, i))) }
        }
        if (rest != 0) revert HieroHintsNonCanonicalPoint();
        return true;
    }

    /// @dev Serialize an ArkWorks-uncompressed G1 point at `src[offset:offset+96]`
    ///      into a 48-byte ArkWorks-compressed (ZCash-style) encoding.
    ///      Flag layout: byte[0] bit7 = compressed (always), bit6 = infinity,
    ///      bit5 = y-sign (y > (p−1)/2).
    function _compressG1Ark(bytes calldata src, uint256 offset) internal pure returns (bytes memory out) {
        out = new bytes(ARK_G1_COMP_LEN);

        if (_isArkInfinity(src, offset, 96)) {
            out[0] = 0xc0; // compressed + infinity
            return out;
        }

        // Copy x (48 bytes BE) from src into out.
        assembly ("memory-safe") {
            let srcPtr := add(src.offset, offset)
            let dstPtr := add(out, 0x20)
            calldatacopy(dstPtr, srcPtr, 48)
        }

        // Set compressed flag.
        uint8 flag = uint8(out[0]) | 0x80;
        if (_isFpAboveHalf(src, offset + 48)) {
            flag |= 0x20;
        }
        out[0] = bytes1(flag);
    }

    /// @dev Serialize an ArkWorks-uncompressed G2 point at `src[offset:offset+192]`
    ///      into a 96-byte ArkWorks-compressed encoding (xIm || xRe with flags).
    ///      y-sign rule: yIm > (p−1)/2, or (yIm == 0 AND yRe > (p−1)/2).
    function _compressG2Ark(bytes calldata src, uint256 offset) internal pure returns (bytes memory out) {
        out = new bytes(ARK_G2_COMP_LEN);

        if (_isArkInfinity(src, offset, 192)) {
            out[0] = 0xc0;
            return out;
        }
        bool yImZero = _isFpZero(src, offset + 96);

        // Copy xIm || xRe (96 bytes) from src into out.
        assembly ("memory-safe") {
            let srcPtr := add(src.offset, offset)
            let dstPtr := add(out, 0x20)
            calldatacopy(dstPtr, srcPtr, 96)
        }

        uint8 flag = uint8(out[0]) | 0x80;
        bool ySign = yImZero
            ? _isFpAboveHalf(src, offset + 144)  // yIm == 0 ⇒ inspect yRe
            : _isFpAboveHalf(src, offset + 96); // otherwise yIm
        if (ySign) flag |= 0x20;
        out[0] = bytes1(flag);
    }

    /// @notice Compute the three chained Fiat-Shamir challenges χ_Q, r, χ_op
    /// @dev    The transcript is the ArkWorks-compressed VK, then the round-one signature elements; each challenge
    ///         absorbs the next round's prover message. Element order is load-bearing — do not reorder.
    function _computeChallenges(bytes calldata hintVk, bytes calldata hintSig)
        internal
        pure
        returns (Challenges memory c)
    {
        bytes memory transcript = bytes.concat(
            hintVk[VK_OFFSET_N:VK_OFFSET_G0], // n (u64 LE) || totalWeight (Fr LE)
            _compressG1Ark(hintVk, VK_OFFSET_G0),
            _compressG2Ark(hintVk, VK_OFFSET_H0),
            _compressG2Ark(hintVk, VK_OFFSET_H1),
            _compressG1Ark(hintVk, VK_OFFSET_LN_MINUS_1),
            _compressG1Ark(hintVk, VK_OFFSET_W),
            _compressG2Ark(hintVk, VK_OFFSET_SK),
            _compressG2Ark(hintVk, VK_OFFSET_Z)
        );
        transcript = bytes.concat(
            transcript,
            _compressG1Ark(hintSig, SIG_OFFSET_AGG_PK),
            hintSig[SIG_OFFSET_AGG_WEIGHT:SIG_OFFSET_AGG_WEIGHT + ARK_FR_LEN],
            _compressG1Ark(hintSig, SIG_OFFSET_B),
            _compressG1Ark(hintSig, SIG_OFFSET_PARSUM),
            _compressG1Ark(hintSig, SIG_OFFSET_QX),
            _compressG1Ark(hintSig, SIG_OFFSET_QZ),
            _compressG1Ark(hintSig, SIG_OFFSET_QX_MUL_TAU)
        );
        c.chiQ = _hashToFr(transcript, DST_QUOTIENT_MERGE);
        transcript = bytes.concat(transcript, _compressG1Ark(hintSig, SIG_OFFSET_QMRG));
        c.r = _hashToFr(transcript, DST_EVALUATION_POINT);
        // Evaluations are hashed as their raw LE bytes; `_readFrLe` rejects non-canonical ones.
        // No collision: every transcript element is fixed-length (hintVk/hintSig lengths are checked on entry).
        // slither-disable-next-line encode-packed-collision
        transcript = abi.encodePacked(transcript, hintSig[SIG_OFFSET_PARSUM_OF_R:HINTS_SIG_LEN]);
        c.chiOp = _hashToFr(transcript, DST_OPENING_BATCH);
    }

    /// @dev ArkWorks DefaultFieldHasher<Sha256, 128> applied to `message` with
    ///      DST `dst`, producing one BLS12-381 Fr element.
    ///
    ///      Deviates from RFC 9380 `expand_message_xmd`: uses Z_pad of L = 48 bytes
    ///      instead of the SHA-256 block size 64. ArkWorks 0.4.2 quirk.
    ///
    ///      With len_in_bytes = 48 and SHA-256, ell = ceil(48/32) = 2, so we
    ///      need exactly b_0, b_1, b_2 and concatenate b_1 || top16(b_2).
    function _hashToFr(bytes memory message, bytes memory dst) internal pure returns (uint256) {
        bytes memory dstPrime = abi.encodePacked(dst, SafeCast.toUint8(dst.length));

        // msg_prime = Z_pad(L=48) || msg || I2OSP(48, 2) || I2OSP(0, 1) || DST_prime
        bytes memory msgPrime = abi.encodePacked(
            new bytes(ARK_HASH_TO_FR_LEN), message, SafeCast.toUint16(ARK_HASH_TO_FR_LEN), SafeCast.toUint8(0), dstPrime
        );

        bytes32 b0 = sha256(msgPrime);
        bytes32 b1 = sha256(abi.encodePacked(b0, uint8(1), dstPrime));
        bytes32 b2 = sha256(abi.encodePacked(b0 ^ b1, uint8(2), dstPrime));

        // b1 ‖ top16(b2) read as a 48-byte BE integer is b1·2^128 + (b2 >> 128).
        return addmod(mulmod(uint256(b1), 1 << 128, BLS_FR_ORDER), uint256(b2) >> 128, BLS_FR_ORDER);
    }

    // hinTS helpers added for Steps 4–9: byte readers, ArkWorks↔EIP-2537
    // converters, and Fr arithmetic.

    /// @dev Read a u64 little-endian value from `src[offset..offset+8]`.
    ///      Uses a single calldataload + 64-bit byte-reversal instead of an 8-iteration loop.
    function _readU64Le(bytes calldata src, uint256 offset) internal pure returns (uint64 v) {
        uint256 word;
        assembly ("memory-safe") {
            // Load 32 bytes; the 8 bytes we need are the top 8 bytes (bits 255..192).
            word := calldataload(add(src.offset, offset))
        }
        // Shift right 192 bits to get our 8 bytes as a big-endian uint64,
        // then byte-reverse to convert little-endian → host order.
        uint64 raw = SafeCast.toUint64(word >> 192);
        // 64-bit byte-swap (bit-twiddling, branchless).
        raw = (raw & 0xFF00FF00FF00FF00) >> 8 | (raw & 0x00FF00FF00FF00FF) << 8;
        raw = (raw & 0xFFFF0000FFFF0000) >> 16 | (raw & 0x0000FFFF0000FFFF) << 16;
        v = raw >> 32 | raw << 32;
    }

    /// @dev Convert an ArkWorks-uncompressed G1 point (96 B: x_BE(48) || y_BE(48))
    ///      at `src[offset:offset+96]` to EIP-2537 G1 wire format (128 B:
    ///      16-byte zero pad || x_BE(48) || 16-byte zero pad || y_BE(48)).
    function _arkG1ToEip2537(bytes calldata src, uint256 offset) internal pure returns (bytes memory out) {
        out = new bytes(ClprBls12381.G1_POINT_LENGTH); // 128, zero-initialized — the 16-byte pads stay zero
        if (_isArkInfinity(src, offset, 96)) return out; // EIP-2537 encodes infinity as all zero
        assembly ("memory-safe") {
            let srcPtr := add(src.offset, offset)
            let dstPtr := add(out, 0x20)
            // x at out[16..64]
            calldatacopy(add(dstPtr, 16), srcPtr, 48)
            // y at out[80..128]
            calldatacopy(add(dstPtr, 80), add(srcPtr, 48), 48)
        }
    }

    /// @dev Convert an ArkWorks-uncompressed G2 point (192 B:
    ///      xIm_BE || xRe_BE || yIm_BE || yRe_BE, each 48 BE) at
    ///      `src[offset:offset+192]` to EIP-2537 G2 wire format (256 B:
    ///      pad(16) || xRe || pad(16) || xIm || pad(16) || yRe || pad(16) || yIm).
    ///      Note the c0/c1 swap: ArkWorks stores imaginary first, EIP-2537 wants
    ///      real (c0) first.
    function _arkG2ToEip2537(bytes calldata src, uint256 offset) internal pure returns (bytes memory out) {
        out = new bytes(ClprBls12381.G2_POINT_LENGTH); // 256, zero-initialized
        if (_isArkInfinity(src, offset, 192)) return out;
        assembly ("memory-safe") {
            let srcPtr := add(src.offset, offset)
            let dstPtr := add(out, 0x20)
            // xRe (Ark +48) → out[16..64]
            calldatacopy(add(dstPtr, 16), add(srcPtr, 48), 48)
            // xIm (Ark +0)  → out[80..128]
            calldatacopy(add(dstPtr, 80), srcPtr, 48)
            // yRe (Ark +144) → out[144..192]
            calldatacopy(add(dstPtr, 144), add(srcPtr, 144), 48)
            // yIm (Ark +96)  → out[208..256]
            calldatacopy(add(dstPtr, 208), add(srcPtr, 96), 48)
        }
    }

    /// @dev Negate an EIP-2537 G1 point by flipping the y-coordinate in Fp:  −y = p − y.
    ///      EIP-2537 G1 layout (128 bytes):
    ///        [0..16)  = 16 zero bytes (x padding)
    ///        [16..64) = x_BE (48-byte BLS Fp element)
    ///        [64..80) = 16 zero bytes (y padding)
    ///        [80..128)= y_BE (48-byte BLS Fp element)
    ///      The point at infinity (all zero) maps to itself. A y ≥ p reverts with `HieroHintsNonCanonicalPoint`:
    ///      some points reach a precompile only negated, and p − y = 0 would turn (0, p) into the all-zero
    ///      infinity encoding.
    function _negG1Eip(bytes memory g1Eip) internal pure returns (bytes memory neg) {
        bool yNotBelowP;
        neg = new bytes(ClprBls12381.G1_POINT_LENGTH); // 128 bytes, zero-initialised
        assembly ("memory-safe") {
            let src := add(g1Eip, 0x20)
            let dst := add(neg, 0x20)

            // Copy x-section unchanged: bytes[0..80) = [x-pad][x][y-pad].
            mcopy(dst, src, 80)

            // Load y as two chunks:
            //   mload(src+64) → bytes[64..96): top 16B are 0 (y-pad), bottom 16B are y_hi.
            //   mload(src+96) → bytes[96..128): y_lo (32 bytes).
            let y_hi := and(mload(add(src, 64)), 0xffffffffffffffffffffffffffffffff)
            let y_lo := mload(add(src, 96))

            // BLS12-381 base-field prime p, split at the 16-byte boundary.
            let p_lo := 0x64774b84f38512bf6730d2a0f6b0f6241eabfffeb153ffffb9feffffffffaaab
            let p_hi := 0x1a0111ea397fe69a4b1ba7b6434bacd7
            yNotBelowP := or(gt(y_hi, p_hi), and(eq(y_hi, p_hi), iszero(lt(y_lo, p_lo))))

            // 48-byte subtraction: r = p − y, tracking borrow across the 32/16-byte boundary.
            let r_lo := sub(p_lo, y_lo)
            let borrow := lt(p_lo, y_lo)
            let r_hi := sub(sub(p_hi, y_hi), borrow)

            // Write negated y back unless y = 0 (infinity), which keeps neg's zeros.
            // mstore(dst+64, r_hi): for y < p, r_hi ≤ p_hi < 2^128, so bits[255:128] = 0 ← y-pad zeros;
            //                       bits[127:0]   = r_hi                      ← y_hi bytes[80..96).
            if or(y_hi, y_lo) {
                mstore(add(dst, 64), r_hi)
                mstore(add(dst, 96), r_lo)
            }
        }
        if (yNotBelowP) revert HieroHintsNonCanonicalPoint();
    }

    /// @dev Fr negation: −x mod r.
    function _frNeg(uint256 x) internal pure returns (uint256) {
        return x == 0 ? 0 : BLS_FR_ORDER - x;
    }

    /// @dev base^exp mod BLS_FR_ORDER via the MODEXP precompile.
    function _frPow(uint256 base, uint256 exp) internal view returns (uint256) {
        bytes memory input = abi.encodePacked(uint256(32), uint256(32), uint256(32), base, exp, BLS_FR_ORDER);
        (bool ok, bytes memory out) = ClprBls12381.MODEXP.staticcall(input);
        if (!ok || out.length != 32) revert ClprBls12381.BlsPrecompileCallFailed();
        // casting to 'bytes32' is safe because there is a check above for out.length to equal 32
        // forge-lint: disable-next-line(unsafe-typecast)
        return uint256(bytes32(out));
    }

    /// @dev Fr multiplicative inverse via Fermat's little theorem: x^(r−2) mod r.
    ///      Reverts implicitly via MODEXP cost on x = 0 (returns 0; callers should
    ///      ensure x != 0 to avoid silently mapping to zero).
    function _frInv(uint256 x) internal view returns (uint256) {
        return _frPow(x, BLS_FR_ORDER - 2);
    }

    /// @dev ω_n⁻¹ = TWO_ADIC_ROOT⁻¹^{2^{32−k}} for n = 2^k, by 32 − k squarings. Caller must have validated
    ///      that n is a power of two with 2 ≤ n ≤ 2^32.
    function _nthRootOfUnityInverse(uint64 n) internal pure returns (uint256) {
        return _frSquareN(BLS_FR_TWO_ADIC_ROOT_INV, BLS_FR_TWO_ADICITY - _log2(n));
    }

    function _frSquareN(uint256 x, uint256 times) internal pure returns (uint256 y) {
        assembly ("memory-safe") {
            y := x
            for {} times { times := sub(times, 1) } { y := mulmod(y, y, BLS_FR_ORDER) }
        }
    }

    function _log2(uint64 n) internal pure returns (uint256 k) {
        while (n > 1) {
            n >>= 1;
            ++k;
        }
    }
}
