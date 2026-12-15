// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

import {RLP} from "@openzeppelin/contracts/utils/RLP.sol";
import {Memory} from "@openzeppelin/contracts/utils/Memory.sol";
import {ClprEvmStateProof} from "@hiero-ledger/clpr/libraries/proof/evm/ClprEvmStateProof.sol";
import {ClprQbftQuorum} from "@hiero-ledger/clpr/libraries/proof/qbft/ClprQbftQuorum.sol";
import {QbftValidators, ValidatorSet} from "@hiero-ledger/clpr/libraries/proof/qbft/QbftValidators.sol";

/// @title QbftContractValidatorSource
/// @notice A validator source that reads the set from a validator contract on the source chain.
library QbftContractValidatorSource {
    error InvalidProofShape();
    error TooManyStorageEntries(uint256 count);
    error EmptyValidatorSet();
    error TooManyValidators(uint256 count);
    error WrongValidatorContract(address got, address expected);
    error WrongArraySlot(bytes32 got, bytes32 expected);
    /// @notice The proven array holds the zero address as a member.
    error ZeroValidator();
    /// @notice The proven array holds duplicates, so its distinct size differs from its length.
    error DuplicateValidator(uint256 proven, uint256 distinct);

    /// @notice Prove the validator set held by a contract and return it.
    /// @dev The proof's contract address and array slot must equal the pinned ones. Without this
    ///      rule, a relay can prove the array of a contract it controls.
    /// @param sourceProof      The RLP list `[validatorContract, accountProof, arraySlot, storageProof]`
    ///                         as a Slice (no copy; strip a byte-string envelope with
    ///                         {RlpCursor-payloadSlice} first).
    /// @param stateRoot        The state root already proven for the block.
    /// @param expectedContract The validator contract the trust anchor pins.
    /// @param expectedSlot     The array slot the trust anchor pins.
    /// @return set             The proven validator set, sorted ascending and deduped.
    /// @return codeHash        The validator contract's proven `codeHash`, for the caller to pin.
    /// @return storageRoot     The validator contract's proven storage root, the `knownStorageRoot`
    ///                         for {resolveSetIfChanged} on a later block.
    function resolveSet(Memory.Slice sourceProof, bytes32 stateRoot, address expectedContract, bytes32 expectedSlot)
        internal
        pure
        returns (ValidatorSet memory set, bytes32 codeHash, bytes32 storageRoot)
    {
        Memory.Slice storageProof;
        (storageProof, codeHash, storageRoot) = _proveAccount(sourceProof, stateRoot, expectedContract, expectedSlot);
        set = _proveArray(storageProof, storageRoot, expectedSlot);
    }

    /// @notice {resolveSet}, except that it proves only the validator contract's account when that
    ///         account's storage root equals `knownStorageRoot`. Equal storage holds an equal array,
    ///         so the storage proof may then be an empty list.
    /// @param knownStorageRoot The storage root whose validator set the caller already holds.
    /// @return changed         False when the storage root equals `knownStorageRoot`; `set` is then empty.
    /// @return set             The proven validator set when `changed`, sorted ascending and deduped.
    /// @return codeHash        The validator contract's proven `codeHash`, for the caller to pin.
    /// @return storageRoot     The validator contract's proven storage root.
    function resolveSetIfChanged(
        Memory.Slice sourceProof,
        bytes32 stateRoot,
        address expectedContract,
        bytes32 expectedSlot,
        bytes32 knownStorageRoot
    ) internal pure returns (bool changed, ValidatorSet memory set, bytes32 codeHash, bytes32 storageRoot) {
        Memory.Slice storageProof;
        (storageProof, codeHash, storageRoot) = _proveAccount(sourceProof, stateRoot, expectedContract, expectedSlot);
        if (storageRoot == knownStorageRoot) return (false, set, codeHash, storageRoot);
        changed = true;
        set = _proveArray(storageProof, storageRoot, expectedSlot);
    }

    function _proveAccount(Memory.Slice sourceProof, bytes32 stateRoot, address expectedContract, bytes32 expectedSlot)
        private
        pure
        returns (Memory.Slice storageProof, bytes32 codeHash, bytes32 storageRoot)
    {
        Memory.Slice[] memory p = RLP.readList(sourceProof);
        if (p.length != 4) revert InvalidProofShape();
        address validatorContract = RLP.readAddress(p[0]);
        bytes32 arraySlot = RLP.readBytes32(p[2]);
        if (validatorContract != expectedContract) revert WrongValidatorContract(validatorContract, expectedContract);
        if (arraySlot != expectedSlot) revert WrongArraySlot(arraySlot, expectedSlot);

        (storageRoot, codeHash) = ClprEvmStateProof.verifyAccountFields(p[1], stateRoot, validatorContract);
        storageProof = p[3];
    }

    function _proveArray(Memory.Slice storageProof, bytes32 storageRoot, bytes32 arraySlot)
        private
        pure
        returns (ValidatorSet memory set)
    {
        (bytes32[] memory labels, Memory.Slice[] memory proofs) = ClprEvmStateProof.indexEntries(storageProof);

        // One slot per validator plus the length slot.
        if (labels.length > ClprQbftQuorum.MAX_VALIDATORS + 1) revert TooManyStorageEntries(labels.length);

        bytes32[] memory lengthSlot = new bytes32[](1);
        lengthSlot[0] = arraySlot;
        uint256 n = uint256(ClprEvmStateProof.verifyIndexedSlots(labels, proofs, storageRoot, lengthSlot)[0]);
        if (n == 0) revert EmptyValidatorSet();
        if (n > ClprQbftQuorum.MAX_VALIDATORS) revert TooManyValidators(n);

        bytes32 base = keccak256(abi.encodePacked(arraySlot));
        bytes32[] memory elementSlots = new bytes32[](n);
        for (uint256 i = 0; i < n;) {
            elementSlots[i] = bytes32(uint256(base) + i);
            unchecked {
                i++;
            }
        }
        bytes32[] memory values = ClprEvmStateProof.verifyIndexedSlots(labels, proofs, storageRoot, elementSlots);

        address[] memory members = new address[](n);
        for (uint256 i = 0; i < n;) {
            // forge-lint: disable-next-line(unsafe-typecast)
            address member = address(uint160(uint256(values[i])));
            if (member == address(0)) revert ZeroValidator();
            members[i] = member;
            unchecked {
                i++;
            }
        }
        uint256 distinct = QbftValidators.sortInPlace(members);
        if (distinct != n) revert DuplicateValidator(n, distinct);
        set.members = members;
    }
}
