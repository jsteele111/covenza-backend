// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @notice Test stand-in for the protection reserve's list of registered vaults.
contract MockVaultList {
    mapping(address => bool) public isRegisteredVault;
    function setRegistered(address v, bool r) external { isRegisteredVault[v] = r; }
}
