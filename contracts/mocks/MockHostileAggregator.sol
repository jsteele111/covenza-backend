// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "./MockERC20.sol";
import "../interfaces/ISwapExecutor.sol";

/// @notice TEST ONLY. Aggregators that misbehave towards the SwapExecutor itself.
///   mode 0 honest             takes amountIn, pays amountIn * rate to the caller
///   mode 1 takes too much     tries to pull twice the amount it was approved for
///   mode 2 pays elsewhere     takes the input, sends the output to `elsewhere`
///   mode 3 re-enters          calls the executor again mid-trade
///   mode 4 leaves allowance   takes only a tenth, leaving most of the approval unused
contract MockHostileAggregator {
    uint8 public mode;
    uint256 public num = 1;
    uint256 public den = 1;
    address public elsewhere;

    function setMode(uint8 m) external { mode = m; }
    function setRate(uint256 n, uint256 d) external { num = n; den = d; }
    function setElsewhere(address e) external { elsewhere = e; }

    function swap(address tokenIn, address tokenOut, uint256 amountIn) external {
        if (mode == 3) {
            ISwapExecutor(msg.sender).execute(tokenIn, tokenOut, amountIn, Route(address(0), ""));
        }
        uint256 take = mode == 1 ? amountIn * 2 : mode == 4 ? amountIn / 10 : amountIn;
        MockERC20(tokenIn).transferFrom(msg.sender, address(this), take);
        uint256 out = take * num / den;
        MockERC20(tokenOut).transfer(mode == 2 ? elsewhere : msg.sender, out);
    }

    /// Not a swap function: must never be callable through the executor.
    function drain(address token, address to) external {
        MockERC20(token).transfer(to, MockERC20(token).balanceOf(address(this)));
    }
}
