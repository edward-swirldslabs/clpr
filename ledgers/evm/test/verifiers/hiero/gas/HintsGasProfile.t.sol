// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {Test, console} from "forge-std/Test.sol";
import {ClprBls12381} from "@hiero-ledger/clpr/verifiers/proof/beacon/ClprBls12381.sol";
import {HieroProofHarness} from "@test/helpers/HieroProofHarness.sol";
import {HintsVerifier} from "@hiero-ledger/clpr/verifiers/hiero/HintsVerifier.sol";

/// @dev Runs `_verifyHintsAggregate`'s steps one by one with `gasleft()` deltas.
contract HintsProfiler is HintsVerifier {
    function baseline(bytes calldata vk, bytes calldata sig, bytes calldata m) external view {
        _verifyHintsAggregate(vk, sig, m);
    }

    function profile(bytes calldata vk, bytes calldata sig, bytes calldata m)
        external
        view
        returns (uint256[10] memory g)
    {
        uint256 t = gasleft();
        _checkThreshold(vk, sig);
        _checkAggregatesNotInfinity(sig);
        uint64 n = _readU64Le(vk, VK_OFFSET_N);
        g[0] = t - gasleft();

        t = gasleft();
        Challenges memory c = _computeChallenges(vk, sig);
        g[1] = t - gasleft();

        t = gasleft();
        uint256 omegaInv = _nthRootOfUnityInverse(n);
        g[2] = t - gasleft();

        t = gasleft();
        bytes memory g0 = _arkG1ToEip2537(vk, VK_OFFSET_G0);
        bytes memory h0 = _arkG2ToEip2537(vk, VK_OFFSET_H0);
        bytes memory h1 = _arkG2ToEip2537(vk, VK_OFFSET_H1);
        g[3] = t - gasleft();

        t = gasleft();
        _verifyBls12381SignaturePairing(m, sig, g0);
        g[4] = t - gasleft();

        t = gasleft();
        _verifyMergedRelation(sig, n, omegaInv, c);
        g[5] = t - gasleft();

        t = gasleft();
        _verifyOpeningAtR(vk, sig, c, g0, h0, h1);
        g[6] = t - gasleft();

        t = gasleft();
        _verifyOpeningAtRDivOmega(sig, mulmod(c.r, omegaInv, BLS_FR_ORDER), g0, h0, h1);
        g[7] = t - gasleft();

        t = gasleft();
        _verifyBskIdentity(vk, sig, h0, h1);
        g[8] = t - gasleft();

        t = gasleft();
        _verifyDegreeBound(sig, h0, h1);
        g[9] = t - gasleft();
    }

    /// @return g [hashToG2, 2-pair pairing, 4-pair pairing, 3-term G1MSM, 6-term G1MSM, _frInv, _hashToFr]
    function micro(bytes calldata vk, bytes calldata sig, bytes calldata m)
        external
        view
        returns (uint256[7] memory g)
    {
        bytes memory g0 = _arkG1ToEip2537(vk, VK_OFFSET_G0);
        bytes memory h0 = _arkG2ToEip2537(vk, VK_OFFSET_H0);
        bytes memory h1 = _arkG2ToEip2537(vk, VK_OFFSET_H1);
        bytes memory qx = _arkG1ToEip2537(sig, SIG_OFFSET_QX);
        bytes memory qxTau = _negG1Eip(_arkG1ToEip2537(sig, SIG_OFFSET_QX_MUL_TAU));

        uint256 t = gasleft();
        ClprBls12381.hashToG2(m, HIERO_DST);
        g[0] = t - gasleft();

        bytes memory two = bytes.concat(qx, h1, qxTau, h0);
        t = gasleft();
        ClprBls12381.pairing(two);
        g[1] = t - gasleft();

        bytes memory four = bytes.concat(two, two);
        t = gasleft();
        ClprBls12381.pairing(four);
        g[2] = t - gasleft();

        bytes memory msm3 = new bytes(3 * 160);
        for (uint256 i = 0; i < 3; i++) {
            _writeMsmTerm(msm3, i * 160, g0, i + 2);
        }
        t = gasleft();
        ClprBls12381.g1Msm(msm3);
        g[3] = t - gasleft();

        bytes memory msm6 = bytes.concat(msm3, msm3);
        t = gasleft();
        ClprBls12381.g1Msm(msm6);
        g[4] = t - gasleft();

        t = gasleft();
        _frInv(12345);
        g[5] = t - gasleft();

        t = gasleft();
        _hashToFr(vk, DST_QUOTIENT_MERGE);
        g[6] = t - gasleft();
    }
}

/// @notice Per-step and per-operation gas of the hinTS check, on the real fixture's key and signature.
contract HintsGasProfileTest is Test {
    uint256 internal constant HINTS_VK_LEN = 1096;
    uint256 internal constant HINTS_SIG_LEN = 1248;

    HintsProfiler internal profiler;
    bytes internal vk;
    bytes internal sig;
    bytes internal root;

    function setUp() public {
        profiler = new HintsProfiler();
        HieroProofHarness proofs = new HieroProofHarness();
        bytes memory proof = vm.readFileBinary("test/verifiers/hiero/fixtures/stateProof.bin");
        root = abi.encodePacked(proofs.blockRoot(proof));
        bytes memory signature = proofs.signature(proof);
        vk = _slice(signature, 0, HINTS_VK_LEN);
        sig = _slice(signature, HINTS_VK_LEN, HINTS_SIG_LEN);
    }

    function test_profile() public view {
        uint256[10] memory g = profiler.profile(vk, sig, root);
        string[10] memory names = [
            "threshold + infinity + n",
            "_computeChallenges",
            "_nthRootOfUnity",
            "g0/h0/h1 -> EIP-2537",
            "_verifyBls12381SignaturePairing",
            "_verifyMergedRelation",
            "_verifyOpeningAtR",
            "_verifyOpeningAtRDivOmega",
            "_verifyBskIdentity",
            "_verifyDegreeBound"
        ];
        uint256 sum;
        for (uint256 i = 0; i < 10; i++) {
            sum += g[i];
            console.log(names[i], g[i]);
        }
        uint256 t = gasleft();
        profiler.baseline(vk, sig, root);
        uint256 total = t - gasleft();
        console.log("sum of steps", sum);
        console.log("external call total (baseline)", total);
    }

    /// @dev Full aggregate check against the cache-hit path, which runs only the threshold check and the BLS pairing.
    function test_cachedAggregate() public view {
        profiler.baseline(vk, sig, root);
        uint256 full = vm.lastCallGas().gasTotalUsed;
        profiler.verifyCachedAggregate(vk, sig, root, keccak256(_slice(sig, 0, 128)));
        uint256 cached = vm.lastCallGas().gasTotalUsed;
        console.log("full aggregate (baseline)", full);
        console.log("cached aggregate (cache hit)", cached);
        console.log("  saved", full - cached);
    }

    function test_micro() public view {
        uint256[7] memory g = profiler.micro(vk, sig, root);
        string[7] memory names = [
            "hashToG2 (32-byte message)",
            "pairing, 2 pairs",
            "pairing, 4 pairs",
            "G1MSM, 3 terms",
            "G1MSM, 6 terms",
            "_frInv",
            "_hashToFr (1,096-byte transcript)"
        ];
        for (uint256 i = 0; i < 7; i++) {
            console.log(names[i], g[i]);
        }
    }

    function _slice(bytes memory d, uint256 o, uint256 l) internal pure returns (bytes memory out) {
        out = new bytes(l);
        for (uint256 i = 0; i < l; i++) {
            out[i] = d[o + i];
        }
    }
}
