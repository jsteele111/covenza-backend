// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "./MockERC20.sol";

/// @notice Test stand-in for a Robinhood Stock Token: an ERC-20 with the
///         issuer's oracle pause flag and an ERC-8056 multiplier schedule.
contract MockStockToken is MockERC20 {
    bool public oraclePaused;
    uint256 private _multiplier = 1e18;
    uint256 public newUIMultiplier = 1e18;
    uint256 public effectiveAt;

    constructor(string memory n, string memory s) MockERC20(n, s, 18) {}

    function setOraclePaused(bool p) external { oraclePaused = p; }

    /// @notice Stages a multiplier change, as updateMultiplier(uint256, uint256) does.
    function stageMultiplier(uint256 m, uint256 at) external {
        _multiplier = uiMultiplier();
        newUIMultiplier = m;
        effectiveAt = at;
    }

    /// @notice The active multiplier: the staged one once its time has come.
    function uiMultiplier() public view returns (uint256) {
        return effectiveAt != 0 && block.timestamp >= effectiveAt ? newUIMultiplier : _multiplier;
    }
}
