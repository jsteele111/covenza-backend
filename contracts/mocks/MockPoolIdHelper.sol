// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @notice TEST ONLY. Computes a Uniswap V4 PoolId exactly as v4-core does
///         (PoolIdLibrary.toId: keccak256 of the ABI-encoded PoolKey), so the
///         survey script's own computation can be checked against Solidity.
contract MockPoolIdHelper {
    struct PoolKey {
        address currency0;
        address currency1;
        uint24 fee;
        int24 tickSpacing;
        address hooks;
    }
    function toId(PoolKey calldata key) external pure returns (bytes32) {
        return keccak256(abi.encode(key));
    }
}
