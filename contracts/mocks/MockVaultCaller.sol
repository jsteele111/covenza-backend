// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "./MockERC20.sol";
import "../interfaces/ISwapExecutor.sol";

/// @notice TEST ONLY. Plays a vault: sends the tokens and calls execute() in
///         one transaction, as RoutedVault does, so a refused trade undoes the
///         transfer too and leaves nothing behind in the executor.
contract MockVaultCaller {
    function trade(address executor, address tokenIn, address tokenOut, uint256 amountIn, Route calldata route) external {
        MockERC20(tokenIn).transfer(executor, amountIn);
        ISwapExecutor(executor).execute(tokenIn, tokenOut, amountIn, route);
    }
    /// Calls execute() without sending anything first.
    function executeOnly(address executor, address tokenIn, address tokenOut, uint256 amountIn, Route calldata route) external {
        ISwapExecutor(executor).execute(tokenIn, tokenOut, amountIn, route);
    }
}
