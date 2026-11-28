// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @notice TEST ONLY. Emits Uniswap V4 PoolManager Initialize events, so the
///         survey's pool search can be tested locally. Placed at the real
///         PoolManager's address with hardhat_setCode; holds nothing.
contract MockV4InitEmitter {
    event Initialize(bytes32 indexed id, address indexed currency0, address indexed currency1,
        uint24 fee, int24 tickSpacing, address hooks, uint160 sqrtPriceX96, int24 tick);

    function emitInit(address currency0, address currency1, uint24 fee, int24 tickSpacing, address hooks) external {
        emit Initialize(keccak256(abi.encode(currency0, currency1, fee, tickSpacing, hooks)), currency0, currency1,
            fee, tickSpacing, hooks, uint160(1) << 96, 0);
    }
}
