// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "./MockChainlinkFeed.sol";

/// @notice A test feed that also reports its description(), as real Chainlink
///         proxies do, so deploy scripts' description checks can be exercised.
contract MockDescribedFeed is MockChainlinkFeed {
    string public description;

    constructor(uint8 _decimals, int256 _answer, string memory _description) MockChainlinkFeed(_decimals, _answer) {
        description = _description;
    }
}
