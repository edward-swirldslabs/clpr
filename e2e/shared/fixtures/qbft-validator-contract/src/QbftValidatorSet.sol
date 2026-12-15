// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.28;

/**
 * The validator set of a contract-mode QBFT network. Besu reads it through getValidators() at each block
 * (the genesis's qbft.validatorcontractaddress), and the CLPR verifiers prove it from the array's storage:
 * its length at slot 0, its members from keccak256(0). Genesis allocates it with code and storage, so it
 * has no constructor; the admin, at slot 1, is the only account that may write it.
 *
 * `revision`, at slot 2, is storage beside the set, as a governance contract keeps proposals or votes:
 * bumping it moves the contract's storage root and leaves the set as it is.
 */
contract QbftValidatorSet {
    address[] private validators;
    address private admin;
    uint256 private revision;

    error NotAdmin();
    error EmptySet();

    function getValidators() external view returns (address[] memory) {
        return validators;
    }

    function setValidators(address[] calldata next) external {
        if (msg.sender != admin) revert NotAdmin();
        if (next.length == 0) revert EmptySet();
        validators = next;
    }

    function bumpRevision() external {
        if (msg.sender != admin) revert NotAdmin();
        revision += 1;
    }
}
