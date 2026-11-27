// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @notice Test stand-in for a Chainlink price feed (AggregatorV3 proxy).
contract MockChainlinkFeed {
    uint8 public immutable decimals;
    uint80 public roundId = 1;
    int256 public answer;
    uint256 public updatedAt;
    uint80 public answeredInRound = 1;
    bool public reverts;

    constructor(uint8 _decimals, int256 _answer) {
        decimals = _decimals;
        answer = _answer;
        updatedAt = block.timestamp;
    }

    /// @notice A fresh answer, as a feed update would give.
    function setAnswer(int256 _answer) external {
        answer = _answer;
        roundId += 1;
        answeredInRound = roundId;
        updatedAt = block.timestamp;
    }

    function setUpdatedAt(uint256 t) external { updatedAt = t; }
    function setIncompleteRound() external { roundId += 1; }   // answeredInRound now behind roundId
    function setReverts(bool r) external { reverts = r; }

    function latestRoundData() external view returns (uint80, int256, uint256, uint256, uint80) {
        require(!reverts, "feed down");
        return (roundId, answer, updatedAt, updatedAt, answeredInRound);
    }
}
