// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @notice TEST ONLY. Stand-in for the identity registry as the Purchase Plan
///         reads it: eligibility (expiry-aware) and the "admitted and not
///         revoked" flag (not expiry-aware), set separately so a test can
///         tell an expired attestation from a revoked one.
contract MockPlanIdentity {
    mapping(address => uint256) public claimsOf;
    mapping(address => bool) public expired;
    mapping(address => bool) public isVerified;

    function admit(address wallet, uint256 claims) external {
        claimsOf[wallet] = claims; isVerified[wallet] = true; expired[wallet] = false;
    }
    function revoke(address wallet) external { isVerified[wallet] = false; }
    function expire(address wallet) external { expired[wallet] = true; }

    function isEligible(address wallet, uint256 requiredClaims) external view returns (bool) {
        return isVerified[wallet] && !expired[wallet] && (claimsOf[wallet] & requiredClaims) == requiredClaims;
    }
}
