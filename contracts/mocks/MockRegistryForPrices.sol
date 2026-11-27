// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @notice Test stand-in for the AssetRegistry views PriceRouter reads, so a
///         fork test can point the router at a real Uniswap pool and real
///         Chainlink feeds without a full deployment.
contract MockRegistryForPrices {
    address public immutable uniswapFactory;
    uint32 public twapWindow = 1800;
    uint256 public recoveryPeriod = 1 hours;
    mapping(bytes32 => uint24) private _fee;
    mapping(bytes32 => uint128) private _minLiq;

    constructor(address _factory) { uniswapFactory = _factory; }

    function _k(address a, address b) private pure returns (bytes32) {
        return a < b ? keccak256(abi.encode(a, b)) : keccak256(abi.encode(b, a));
    }
    function setPool(address a, address b, uint24 fee, uint128 minLiq) external {
        _fee[_k(a, b)] = fee;
        _minLiq[_k(a, b)] = minLiq;
    }
    function poolFeeTier(address a, address b) external view returns (uint24) { return _fee[_k(a, b)]; }
    function minPoolLiquidity(address a, address b) external view returns (uint128) { return _minLiq[_k(a, b)]; }
    function outageCount() external pure returns (uint256) { return 0; }
    function outageAt(uint256) external pure returns (uint256, uint256) { return (0, 0); }
}
