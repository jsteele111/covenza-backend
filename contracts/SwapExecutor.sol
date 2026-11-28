// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "./OperatorControlled.sol";
import "./Timelocked.sol";
import "./interfaces/IERC20.sol";
import "./interfaces/ISwapExecutor.sol";
import "./libraries/SafeTransfer.sol";

/// @dev What the executor reads from the audited AssetRegistry.
interface IRegistryForSwaps {
    function swapRouter() external view returns (address);                         // Uniswap V3 SwapRouter02
    function poolFeeTier(address tokenA, address tokenB) external view returns (uint24);
}

/// @dev The protection reserve's list of vaults its factory created.
interface IVaultList {
    function isRegisteredVault(address vault) external view returns (bool);
}

/// @dev Uniswap V3 SwapRouter02 (no deadline field), as the audited Vault calls it.
interface ISwapRouter02Single {
    struct ExactInputSingleParams {
        address tokenIn;
        address tokenOut;
        uint24  fee;
        address recipient;
        uint256 amountIn;
        uint256 amountOutMinimum;
        uint160 sqrtPriceLimitX96;
    }
    function exactInputSingle(ExactInputSingleParams calldata params) external payable returns (uint256 amountOut);
}

/**
 * @title SwapExecutor  (NOT AUDITED — aggregator build step 3)
 * @notice Carries out one trade for a vault and keeps nothing.
 *
 * FOR EVERY TRADE (design note, security review, decisions of 28 Nov 2026):
 *   1. Only a vault registered with the protection reserve may call.
 *   2. The route is either the pair's FALLBACK POOL (target = 0: the Uniswap
 *      V3 pool the AssetRegistry approved, the same one the audited Vault
 *      uses) or an APPROVED AGGREGATOR calling one of its APPROVED FUNCTIONS.
 *   3. The aggregator's spender is approved for exactly the amount being
 *      sold, and the approval is set back to zero in the same call. No
 *      standing allowance, no Permit2.
 *   4. Everything received, and any of the sold token left unsold, goes back
 *      to the vault, measured by balance change. Tokens already sitting here
 *      beyond the amount being traded (sent by mistake) are never sent out,
 *      and no function can move them, so the executor holds no admin power
 *      over money. (A vault that calls without sending first could only
 *      trade such a mistaken deposit for itself; RoutedVault always sends
 *      and calls in one transaction, so a refused trade leaves nothing here.)
 *   5. Locked against re-entry; refuses native ETH; never passes an
 *      aggregator's revert data back (security review R1).
 *
 * THE EXECUTOR SETS NO PRICE FLOOR. The vault measures what arrived and
 * applies its own floor, as the audited Vault does (item 17, M-03): a route
 * that pays someone else, under-delivers or fills partly is undone by the
 * vault. The checks here are a second layer.
 *
 * SETTINGS, held by the operator (a 2-of-3 Safe in production): adding an
 * aggregator waits on the timelock; removing one is immediate.
 *
 * Uniswap V4 fallback pools (Robinhood Stock Tokens) are step 3b.
 */
contract SwapExecutor is ISwapExecutor, OperatorControlled, Timelocked {

    struct Aggregator {
        bool     approved;
        address  spender;      // who receives the approval: the router itself for KyberSwap and 1inch
        bytes4[] functions;    // the only functions a route may call on it
    }

    IRegistryForSwaps public immutable registry;
    IVaultList        public immutable vaults;

    mapping(address => Aggregator) private _agg;
    mapping(address => mapping(bytes4 => bool)) public approvedFunction;

    uint256 private _locked = 1;

    event AggregatorAdded(address indexed target, address spender, bytes4[] functions);
    event AggregatorRemoved(address indexed target);
    event Executed(address indexed vault, address indexed target, address tokenIn, address tokenOut, uint256 amountIn, uint256 amountOut, uint256 returnedIn);

    modifier nonReentrant() {
        require(_locked == 1, "Re-entry refused");
        _locked = 2;
        _;
        _locked = 1;
    }

    constructor(address _operator, address _registry, address _vaults, uint256 _timelockDelay)
        OperatorControlled(_operator)
        Timelocked(_timelockDelay)
    {
        require(_registry.code.length > 0, "Registry has no code");
        require(_vaults.code.length > 0, "Vault list has no code");
        registry = IRegistryForSwaps(_registry);
        vaults = IVaultList(_vaults);
    }

    // ------------------------------------------------------------------
    // Settings
    // ------------------------------------------------------------------

    function queueAction(bytes32 _id) external onlyOperator { _queue(_id); }
    function cancelAction(bytes32 _id) external onlyOperator { _cancel(_id); }

    /// @notice Approves an aggregator and the only functions a route may call on it. Waits on the timelock.
    function addAggregator(address target, address spender, bytes4[] calldata functions) external onlyOperator {
        require(target.code.length > 0 && spender.code.length > 0, "Aggregator has no code");
        require(!_agg[target].approved, "Already approved");
        require(functions.length > 0 && functions.length <= 16, "List 1 to 16 functions");
        // Never let a route call a token: approve() or transfer() on a token
        // would turn the executor's exact, temporary approval into a weapon.
        require(target != address(registry) && target != address(vaults), "Not an aggregator");
        _consumeIfDelayed(keccak256(msg.data));

        Aggregator storage a = _agg[target];
        a.approved = true;
        a.spender = spender;
        for (uint256 i = 0; i < functions.length; i++) {
            bytes4 f = functions[i];
            require(f != IERC20.approve.selector && f != IERC20.transfer.selector && f != IERC20.transferFrom.selector,
                "Token functions cannot be approved");
            a.functions.push(f);
            approvedFunction[target][f] = true;
        }
        emit AggregatorAdded(target, spender, functions);
    }

    /// @notice Removes an aggregator at once. Open loans keep the fallback pool.
    function removeAggregator(address target) external onlyOperator {
        Aggregator storage a = _agg[target];
        require(a.approved, "Not approved");
        for (uint256 i = 0; i < a.functions.length; i++) { delete approvedFunction[target][a.functions[i]]; }
        delete _agg[target];
        emit AggregatorRemoved(target);
    }

    function aggregator(address target) external view returns (bool approved, address spender, bytes4[] memory functions) {
        Aggregator storage a = _agg[target];
        return (a.approved, a.spender, a.functions);
    }

    // ------------------------------------------------------------------
    // Trading
    // ------------------------------------------------------------------

    /// @inheritdoc ISwapExecutor
    function hasFallback(address tokenA, address tokenB) external view override returns (bool) {
        return registry.poolFeeTier(tokenA, tokenB) != 0;
    }

    /// @inheritdoc ISwapExecutor
    function execute(address tokenIn, address tokenOut, uint256 amountIn, Route calldata route)
        external override nonReentrant
    {
        require(vaults.isRegisteredVault(msg.sender), "Only registered vaults");
        require(tokenIn != tokenOut && amountIn > 0, "Invalid trade");

        uint256 inBalance = IERC20(tokenIn).balanceOf(address(this));
        require(inBalance >= amountIn, "Send the tokens first");
        uint256 strayIn = inBalance - amountIn;                      // never ours to spend or send
        uint256 outBefore = IERC20(tokenOut).balanceOf(address(this));

        address spender;
        if (route.target == address(0)) {
            spender = _fallback(tokenIn, tokenOut, amountIn, route.data.length);
        } else {
            spender = _aggregatorTrade(tokenIn, amountIn, route);
        }
        SafeTransfer.safeApprove(tokenIn, spender, 0);             // never leave an allowance behind
        require(IERC20(tokenIn).allowance(address(this), spender) == 0, "Allowance left behind");

        uint256 received = IERC20(tokenOut).balanceOf(address(this)) - outBefore;
        uint256 inAfter = IERC20(tokenIn).balanceOf(address(this));
        require(inAfter >= strayIn, "Route took more than it was given");
        uint256 unsold = inAfter - strayIn;

        if (received > 0) { SafeTransfer.safeTransfer(tokenOut, msg.sender, received); }
        if (unsold > 0)   { SafeTransfer.safeTransfer(tokenIn, msg.sender, unsold); }
        emit Executed(msg.sender, route.target, tokenIn, tokenOut, amountIn, received, unsold);
    }

    /// @dev The pair's approved Uniswap V3 pool, through the registry's SwapRouter02.
    function _fallback(address tokenIn, address tokenOut, uint256 amountIn, uint256 dataLength)
        private returns (address router)
    {
        require(dataLength == 0, "The fallback takes no route data");
        uint24 fee = registry.poolFeeTier(tokenIn, tokenOut);
        require(fee != 0, "No fallback pool");
        router = registry.swapRouter();
        SafeTransfer.safeApprove(tokenIn, router, amountIn);
        try ISwapRouter02Single(router).exactInputSingle(ISwapRouter02Single.ExactInputSingleParams({
            tokenIn: tokenIn, tokenOut: tokenOut, fee: fee, recipient: address(this),
            amountIn: amountIn, amountOutMinimum: 0, sqrtPriceLimitX96: 0
        })) returns (uint256) {} catch { revert("Fallback swap failed"); }
    }

    /// @dev An approved aggregator, one of its approved functions, an exact approval.
    function _aggregatorTrade(address tokenIn, uint256 amountIn, Route calldata route) private returns (address spender) {
        Aggregator storage a = _agg[route.target];
        require(a.approved, "Aggregator not approved");
        require(route.data.length >= 4, "No function in route");
        require(approvedFunction[route.target][bytes4(route.data[:4])], "Function not approved");
        spender = a.spender;
        SafeTransfer.safeApprove(tokenIn, spender, amountIn);
        (bool ok, ) = route.target.call(route.data);
        if (!ok) { revert("Route failed"); }                         // the aggregator's own error is never passed on (R1)
    }
}
