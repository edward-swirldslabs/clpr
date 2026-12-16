// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {ClprBls12381 as BLS} from "@hiero-ledger/clpr/verifiers/proof/beacon/ClprBls12381.sol";

/// @notice Test-only reference: an earlier revision of `HintsVerifier`, checked against
///         the hiero-cryptography 3.23.0 native verifier (`tools/hints-fixtures/differential.sh`).
/// @dev Ports hints.rs: derive_challenges, merged_relation_check, opening checks, sumcheck and degree check.
///      Canonical Arkworks encodings only; signatures require strictly more than one third of total weight.
contract HintsVerifierReference {
    uint256 internal constant R = 0x73eda753299d7d483339d80809a1d80553bda402fffe5bfeffffffff00000001;
    uint256 internal constant ROOT = 0x16a2a19edfe81f20d09b681922c813b4b63683508c2280b93829971f439f0d2b;
    bytes internal constant DST = "BLS_SIG_BLS12381G2_XMD:SHA-256_SSWU_RO_POP_";
    /// @dev A key, signature, scalar, or point has an invalid or noncanonical encoding.
    error InvalidEncoding();
    /// @dev A required nonzero point or cryptographic verification equation is invalid.
    error InvalidSignature();
    /// @dev The aggregate's signer weight is at most one third or exceeds the key's total weight.
    error InsufficientWeight();

    /// @notice Validate the key's domain, canonical scalars, curve points and subgroups.
    /// @param vk The 1,096-byte uncompressed hinTS V2 verification key.
    function validateKey(bytes calldata vk) external view {
        _keyShape(vk);
        for (uint256 i; i < 3; ++i) {
            uint256 offset = i == 0 ? 40 : (i == 1 ? 520 : 616);
            bytes memory p = _g1(vk, offset);
            if (i == 0 && _zero(p)) revert InvalidEncoding();
            BLS.g1Msm(abi.encodePacked(p, uint256(1)));
        }
        for (uint256 i; i < 4; ++i) {
            uint256 offset = i < 2 ? 136 + i * 192 : 712 + (i - 2) * 192;
            bytes memory p = _g2(vk, offset);
            if (i < 2 && _zero(p)) revert InvalidEncoding();
            BLS.g2Msm(abi.encodePacked(p, uint256(1)));
        }
    }

    /// @notice Verifies an aggregate with strictly more than one third of the key's total weight.
    /// @dev Reverts for invalid proof equations, noncanonical encodings, or weight above the key's total.
    /// @param vk The 1,096-byte uncompressed hinTS V2 verification key.
    /// @param sig The 1,248-byte aggregate signature and weight proof.
    /// @param message The exact nonempty message bytes authenticated by the aggregate.
    function verifyAggregate(bytes calldata vk, bytes calldata sig, bytes calldata message) external view {
        uint256 n = _keyShape(vk);
        if (sig.length != 1248 || message.length == 0) revert InvalidEncoding();
        uint256 total = _scalar(vk, 8);
        uint256 weight = _scalar(sig, 96);
        if (weight > total || weight <= total / 3) revert InsufficientWeight();
        for (uint256 i = 1088; i < 1248; i += 32) {
            _scalar(sig, i);
        }
        bytes memory g0 = _g1(vk, 40);
        bytes memory h0 = _g2(vk, 136);
        bytes memory h1 = _g2(vk, 328);
        bytes memory pk = _g1(sig, 0);
        bytes memory signature = _g2(sig, 128);
        if (_zero(g0) || _zero(h0) || _zero(h1) || _zero(pk) || _zero(signature)) revert InvalidSignature();
        _pair(abi.encodePacked(pk, BLS.hashToG2(message, DST), _neg(g0), signature));
        // This transcript commitment is the only key point absent from the verification equations.
        BLS.g1Msm(abi.encodePacked(_g1(vk, 520), uint256(1)));
        (uint256 chiQ, uint256 r, uint256 chiOp) = _challenges(vk, sig);
        uint256 omega = _pow(ROOT, (uint256(1) << 32) / n);
        _relation(sig, n, omega, chiQ, r);
        _openings(vk, sig, r, omega, chiOp, g0, h0, h1);
        // B*SK = aPK*1 + Qz*Z + Qx*tau.
        _pair(
            abi.encodePacked(
                _g1(sig, 320), _g2(vk, 712), _neg(pk), h0, _neg(_g1(sig, 608)), _g2(vk, 904), _neg(_g1(sig, 416)), h1
            )
        );
        _pair(abi.encodePacked(_g1(sig, 416), h1, _neg(_g1(sig, 512)), h0));
    }

    function _keyShape(bytes calldata vk) internal pure returns (uint256 n) {
        if (vk.length != 1096) revert InvalidEncoding();
        for (uint256 i; i < 8; ++i) {
            n |= uint256(uint8(vk[i])) << (8 * i);
        }
        if (n < 2 || n > 1 << 32 || (n & (n - 1)) != 0 || _scalar(vk, 8) == 0) revert InvalidEncoding();
    }

    function _challenges(bytes calldata vk, bytes calldata s) internal view returns (uint256, uint256, uint256) {
        // Compressed serialization of the entire VerificationKey, followed by round-one commitments.
        bytes memory t = abi.encodePacked(
            vk[:40],
            _compress(_g1(vk, 40), false),
            _compress(_g2(vk, 136), true),
            _compress(_g2(vk, 328), true),
            _compress(_g1(vk, 520), false),
            _compress(_g1(vk, 616), false),
            _compress(_g2(vk, 712), true),
            _compress(_g2(vk, 904), true)
        );
        t = bytes.concat(
            t,
            _compress(_g1(s, 0), false),
            s[96:128],
            _compress(_g1(s, 320), false),
            _compress(_g1(s, 704), false),
            _compress(_g1(s, 416), false),
            _compress(_g1(s, 608), false),
            _compress(_g1(s, 512), false)
        );
        uint256 q = _hash(t, "HINTS_SIG_BLS12381:FIAT_SHAMIR_V2_QUOTIENT_MERGE");
        t = bytes.concat(t, _compress(_g1(s, 800), false));
        uint256 r = _hash(t, "HINTS_SIG_BLS12381:FIAT_SHAMIR_V2_EVALUATION_POINT");
        t = bytes.concat(t, s[1088:1248]);
        return (q, r, _hash(t, "HINTS_SIG_BLS12381:FIAT_SHAMIR_V2_OPENING_BATCH"));
    }

    function _relation(bytes calldata s, uint256 n, uint256 omega, uint256 q, uint256 r) internal view {
        uint256 z = addmod(_pow(r, n), R - 1, R);
        if (z == 0) revert InvalidSignature();
        uint256 omegaLast = _inv(omega);
        uint256 ln = mulmod(mulmod(omegaLast, _inv(n), R), mulmod(z, _inv(_sub(r, omegaLast)), R), R);
        uint256 ps = _scalar(s, 1088);
        uint256 b = _scalar(s, 1184);
        uint256 p1 =
            _sub(_sub(ps, _scalar(s, 1120)), mulmod(_sub(_scalar(s, 1152), mulmod(_scalar(s, 96), ln, R)), b, R));
        uint256 p2 = _sub(mulmod(b, b, R), b);
        uint256 p3 = mulmod(ln, ps, R);
        uint256 p4 = mulmod(ln, _sub(b, 1), R);
        uint256 merged = addmod(p1, mulmod(q, addmod(p2, mulmod(q, addmod(p3, mulmod(q, p4, R), R), R), R), R), R);
        if (merged != mulmod(_scalar(s, 1216), z, R)) revert InvalidSignature();
    }

    function _openings(
        bytes calldata vk,
        bytes calldata s,
        uint256 r,
        uint256 omega,
        uint256 chi,
        bytes memory g0,
        bytes memory h0,
        bytes memory h1
    ) internal view {
        uint256 c2 = mulmod(chi, chi, R);
        uint256 c3 = mulmod(c2, chi, R);
        bytes memory commitment =
            BLS.g1Msm(abi.encodePacked(_g1(s, 800), uint256(1), _g1(s, 704), chi, _g1(s, 320), c2, _g1(vk, 616), c3));
        uint256 value = addmod(
            _scalar(s, 1216),
            addmod(
                mulmod(chi, _scalar(s, 1088), R),
                addmod(mulmod(c2, _scalar(s, 1184), R), mulmod(c3, _scalar(s, 1152), R), R),
                R
            ),
            R
        );
        _opening(commitment, r, value, _g1(s, 896), g0, h0, h1);
        _opening(_g1(s, 704), mulmod(r, _inv(omega), R), _scalar(s, 1120), _g1(s, 992), g0, h0, h1);
    }

    function _opening(
        bytes memory c,
        uint256 x,
        uint256 y,
        bytes memory proof,
        bytes memory g0,
        bytes memory h0,
        bytes memory h1
    ) internal view {
        bytes memory lhs = BLS.g1Msm(abi.encodePacked(c, uint256(1), g0, _sub(0, y)));
        bytes memory rhs = BLS.g2Msm(abi.encodePacked(h1, uint256(1), h0, _sub(0, x)));
        _pair(abi.encodePacked(lhs, h0, _neg(proof), rhs));
    }

    function _pair(bytes memory pairs) internal view {
        if (!BLS.pairing(pairs)) revert InvalidSignature();
    }

    function _sub(uint256 a, uint256 b) internal pure returns (uint256) {
        return addmod(a, R - b, R);
    }

    function _inv(uint256 a) internal view returns (uint256) {
        if (a == 0) revert InvalidSignature();
        return _pow(a, R - 2);
    }

    function _pow(uint256 a, uint256 b) internal view returns (uint256) {
        (bool ok, bytes memory out) =
            address(5).staticcall(abi.encodePacked(uint256(32), uint256(32), uint256(32), a, b, R));
        if (!ok || out.length != 32) revert InvalidSignature();
        return abi.decode(out, (uint256));
    }

    function _hash(bytes memory t, bytes memory dst) internal view returns (uint256) {
        // Arkworks DefaultFieldHasher uses 48-byte XMD expansion and zero padding for Fr.
        // DST constants are shorter than 256 bytes.
        // forge-lint: disable-next-line(unsafe-typecast)
        bytes memory d = abi.encodePacked(dst, uint8(dst.length));
        bytes32 b0 = sha256(abi.encodePacked(new bytes(48), t, uint16(48), uint8(0), d));
        bytes32 b1 = sha256(abi.encodePacked(b0, uint8(1), d));
        bytes32 b2 = sha256(abi.encodePacked(b0 ^ b1, uint8(2), d));
        // forge-lint: disable-next-line(unsafe-typecast)
        bytes16 prefix = bytes16(b2);
        (bool ok, bytes memory out) =
            address(5).staticcall(abi.encodePacked(uint256(48), uint256(1), uint256(32), b1, prefix, uint8(1), R));
        if (!ok || out.length != 32) revert InvalidSignature();
        return abi.decode(out, (uint256));
    }

    function _scalar(bytes calldata data, uint256 offset) internal pure returns (uint256 v) {
        if (offset + 32 > data.length) revert InvalidEncoding();
        assembly ("memory-safe") {
            v := calldataload(add(data.offset, offset))
        }
        v = _bswap(v);
        if (v >= R) revert InvalidEncoding();
    }

    function _bswap(uint256 x) internal pure returns (uint256) {
        x = ((x & 0xFF00FF00FF00FF00FF00FF00FF00FF00FF00FF00FF00FF00FF00FF00FF00FF00) >> 8)
            | ((x & 0x00FF00FF00FF00FF00FF00FF00FF00FF00FF00FF00FF00FF00FF00FF00FF00FF) << 8);
        x = ((x & 0xFFFF0000FFFF0000FFFF0000FFFF0000FFFF0000FFFF0000FFFF0000FFFF0000) >> 16)
            | ((x & 0x0000FFFF0000FFFF0000FFFF0000FFFF0000FFFF0000FFFF0000FFFF0000FFFF) << 16);
        x = ((x & 0xFFFFFFFF00000000FFFFFFFF00000000FFFFFFFF00000000FFFFFFFF00000000) >> 32)
            | ((x & 0x00000000FFFFFFFF00000000FFFFFFFF00000000FFFFFFFF00000000FFFFFFFF) << 32);
        x = ((x & 0xFFFFFFFFFFFFFFFF0000000000000000FFFFFFFFFFFFFFFF0000000000000000) >> 64)
            | ((x & 0x0000000000000000FFFFFFFFFFFFFFFF0000000000000000FFFFFFFFFFFFFFFF) << 64);
        return (x >> 128) | (x << 128);
    }

    function _zero(bytes memory data) internal pure returns (bool z) {
        // Callers supply EIP-2537 points, whose padded lengths are whole words.
        assembly ("memory-safe") {
            let n := mload(data)
            let p := add(data, 32)
            let acc := 0
            for { let i := 0 } lt(i, n) { i := add(i, 32) } { acc := or(acc, mload(add(p, i))) }
            z := iszero(acc)
        }
    }

    function _g1(bytes calldata data, uint256 offset) internal pure returns (bytes memory out) {
        out = new bytes(128);
        if (_infinity(data, offset, 96)) return out;
        if (offset + 96 > data.length) revert InvalidEncoding();
        // Arkworks uses 48-byte coordinates; EIP-2537 left-pads each to 64 bytes.
        assembly ("memory-safe") {
            let b := add(data.offset, offset)
            calldatacopy(add(out, 48), b, 48)
            calldatacopy(add(out, 112), add(b, 48), 48)
        }
        if (_zero(out)) revert InvalidEncoding();
    }

    function _g2(bytes calldata data, uint256 offset) internal pure returns (bytes memory out) {
        out = new bytes(256);
        if (_infinity(data, offset, 192)) return out;
        if (offset + 192 > data.length) revert InvalidEncoding();
        // EIP-2537 also reverses Arkworks' imaginary/real ordering within each coordinate.
        assembly ("memory-safe") {
            let b := add(data.offset, offset)
            calldatacopy(add(out, 48), add(b, 48), 48)
            calldatacopy(add(out, 112), b, 48)
            calldatacopy(add(out, 176), add(b, 144), 48)
            calldatacopy(add(out, 240), add(b, 96), 48)
        }
        if (_zero(out)) revert InvalidEncoding();
    }

    function _infinity(bytes calldata data, uint256 offset, uint256 len) internal pure returns (bool) {
        uint8 flags = uint8(data[offset]) & 0xe0;
        if (flags == 0) return false;
        if (flags != 0x40 || data[offset] != 0x40) revert InvalidEncoding();
        for (uint256 i = 1; i < len; ++i) {
            if (data[offset + i] != 0) revert InvalidEncoding();
        }
        return true;
    }

    function _neg(bytes memory g) internal view returns (bytes memory) {
        return BLS.g1Msm(abi.encodePacked(g, R - 1));
    }

    function _compress(bytes memory p, bool g2) internal pure returns (bytes memory out) {
        out = new bytes(g2 ? 96 : 48);
        if (_zero(p)) {
            out[0] = 0xc0;
            return out;
        }
        assembly ("memory-safe") {
            let o := add(out, 32)
            switch g2
            case 0 { mcopy(o, add(p, 48), 48) }
            default {
                mcopy(o, add(p, 112), 48)
                mcopy(add(o, 48), add(p, 48), 48)
            }
        }
        uint256 y = g2 ? 208 : 80;
        if (g2 && _fpZero(p, y)) y = 144;
        out[0] |= bytes1(uint8(0x80) | (_aboveHalf(p, y) ? uint8(0x20) : uint8(0)));
    }

    function _fpZero(bytes memory p, uint256 offset) internal pure returns (bool) {
        for (uint256 i; i < 48; ++i) {
            if (p[offset + i] != 0) return false;
        }
        return true;
    }

    function _aboveHalf(bytes memory p, uint256 offset) internal pure returns (bool) {
        uint256 hi;
        uint256 lo;
        assembly ("memory-safe") {
            hi := shr(128, mload(add(add(p, 32), offset)))
            lo := mload(add(add(p, 48), offset))
        }
        return hi > BLS.P_HALF_HI || (hi == BLS.P_HALF_HI && lo > BLS.P_HALF_LO);
    }
}
