// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @notice TEST ONLY. Stand-in for the two AssetRegistry views the Purchase
///         Plan reads: the approved pool per pair, and the entry limit.
contract MockPlanRegistry {
    mapping(bytes32 => uint24) private _fee;
    uint256 public maxEntryImpactBps = 100;
    function _k(address a, address b) private pure returns (bytes32) {
        return a < b ? keccak256(abi.encode(a, b)) : keccak256(abi.encode(b, a));
    }
    function setPool(address a, address b, uint24 fee) external { _fee[_k(a, b)] = fee; }
    function poolFeeTier(address a, address b) external view returns (uint24) { return _fee[_k(a, b)]; }
    function setMaxEntryImpactBps(uint256 v) external { maxEntryImpactBps = v; }
}
