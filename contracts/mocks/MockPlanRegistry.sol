// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @notice TEST ONLY. Stand-in for the two AssetRegistry views the Purchase
///         Plan reads: the approved pool per pair, the entry limit and the sale tolerance.
contract MockPlanRegistry {
    mapping(bytes32 => uint24) private _fee;
    uint256 public maxEntryImpactBps = 100;
    uint256 public twapToleranceBps = 200;
    function _k(address a, address b) private pure returns (bytes32) {
        return a < b ? keccak256(abi.encode(a, b)) : keccak256(abi.encode(b, a));
    }
    function setPool(address a, address b, uint24 fee) external { _fee[_k(a, b)] = fee; }
    function poolFeeTier(address a, address b) external view returns (uint24) { return _fee[_k(a, b)]; }
    function setMaxEntryImpactBps(uint256 v) external { maxEntryImpactBps = v; }
    function setTwapToleranceBps(uint256 v) external { twapToleranceBps = v; }
}
