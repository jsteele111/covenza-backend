// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @notice TEST ONLY. A stand-in for a Safe that can execute: owners and a
///         threshold, and execTransaction() that, like a real Safe, does NOT
///         revert when the inner call fails (it returns false and emits
///         ExecutionFailure). Accepts only a single pre-validated signature
///         from an owner who is the caller (r = owner, s = 0, v = 1), and only
///         when the threshold is 1. Holds no other logic.
contract MockExecSafe {
    address[] private _owners;
    uint256 private _threshold;
    event ExecutionSuccess(bytes32 txHash, uint256 payment);
    event ExecutionFailure(bytes32 txHash, uint256 payment);

    constructor(address[] memory owners_, uint256 threshold_) { _owners = owners_; _threshold = threshold_; }
    function getOwners() external view returns (address[] memory) { return _owners; }
    function getThreshold() external view returns (uint256) { return _threshold; }

    function execTransaction(address to, uint256 value, bytes calldata data, uint8, uint256, uint256, uint256,
        address, address, bytes calldata signatures) external payable returns (bool success)
    {
        require(_threshold == 1 && signatures.length == 65, "Signatures");
        address signer = address(uint160(uint256(bytes32(signatures[0:32]))));
        require(signer == msg.sender && uint8(signatures[64]) == 1, "Not pre-validated by the caller");
        bool owner;
        for (uint256 i = 0; i < _owners.length; i++) if (_owners[i] == signer) owner = true;
        require(owner, "Not an owner");
        (success, ) = to.call{value: value}(data);
        if (success) emit ExecutionSuccess(keccak256(data), 0); else emit ExecutionFailure(keccak256(data), 0);
    }
}
