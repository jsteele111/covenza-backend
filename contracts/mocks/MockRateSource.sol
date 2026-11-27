// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @notice Test stand-in for an on-chain exchange rate such as wstETH.stEthPerToken().
contract MockRateSource {
    uint256 public stEthPerToken;
    constructor(uint256 r) { stEthPerToken = r; }
    function setRate(uint256 r) external { stEthPerToken = r; }
}
