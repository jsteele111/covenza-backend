// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "@openzeppelin/contracts/proxy/Clones.sol";
import "../PurchasePlanVault.sol";

/// @notice TEST ONLY. Stands in for the Purchase Plan factory (step 5): clones
///         the vault template, sends it the purchase price from the caller,
///         and initialises it, all in one transaction.
contract MockPlanStarter {
    event Started(address vault);

    function start(
        address template,
        PurchasePlanVault.Parties calldata p,
        PlanAssetSettings.Snapshot calldata t,
        address loanAsset,
        Route calldata route,
        uint256 minAssetOut
    ) external returns (address vault) {
        vault = Clones.clone(template);
        require(IERC20(loanAsset).transferFrom(msg.sender, vault, p.purchasePrice), "funding failed");
        PurchasePlanVault(vault).initialize(p, t, loanAsset, route, minAssetOut);
        emit Started(vault);
    }
}
