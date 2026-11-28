// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @notice Test stand-in for the AssetRegistry views the SwapExecutor reads, so a
///         fork test can point it at the real Uniswap V3 SwapRouter02 and pool.
contract MockRegistryForSwaps {
    address public immutable swapRouter;
    mapping(bytes32 => uint24) private _fee;
    constructor(address _swapRouter) { swapRouter = _swapRouter; }
    function _k(address a, address b) private pure returns (bytes32) {
        return a < b ? keccak256(abi.encode(a, b)) : keccak256(abi.encode(b, a));
    }
    function setPool(address a, address b, uint24 fee) external { _fee[_k(a, b)] = fee; }
    function poolFeeTier(address a, address b) external view returns (uint24) { return _fee[_k(a, b)]; }
}
