// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "./MockERC20.sol";

/// @notice TEST ONLY. A stand-in for Bebop's RFQ router (BebopRouter,
///   bebop-dex/bebop-rfqa commit cde98215), with the SAME `swap` and `settle`
///   signatures, so their selectors match the real ones (swap 0x9586d0e8,
///   settle 0xafbf9fa9). It keeps the checks the real router makes that matter
///   to us: the caller must be the order's tokensOwner (if set); tx.origin must
///   be the order's originAddress (if set); tokens are pulled from the caller;
///   the output goes to the order's receiver; hooks are raw calls to any
///   contract. Simplifications, for tests only: the order's expiry is the low
///   64 bits of `info` (the real packing differs), no signatures are checked
///   (the real router checks Bebop's router signer and the maker's), and the
///   maker's side is this contract's own token balance.
contract MockBebopRouter {
    struct BebopRouterOrder {
        uint256 fromAmount;
        uint256 toAmount;
        int256 limitAmount;
        address fromToken;
        address toToken;
        address pmmFromToken;
        address pmmToToken;
        address tokensOwner;
        address receiver;
        address originAddress;
        address oracle;
        address checker;
        uint256 info;
        uint256 routerNonce;
        uint256 unsignedFlags;
    }
    struct Hook {
        address targetContract;
        bytes data;
        bytes hookSignature;
        uint256 flags;
    }

    function swap(
        int256 exactAmount,
        BebopRouterOrder calldata order,
        bytes calldata,
        bytes calldata,
        bytes calldata,
        Hook[] calldata hooks
    ) external payable {
        require(order.tokensOwner == address(0) || msg.sender == order.tokensOwner, "InvalidMsgSender");
        require(order.originAddress == address(0) || tx.origin == order.originAddress, "InvalidOrigin");
        require(block.timestamp <= uint64(order.info), "OrderExpired");
        for (uint256 i = 0; i < hooks.length; i++) {            // pre-swap hooks: raw calls, any target
            (bool ok, ) = hooks[i].targetContract.call(hooks[i].data);
            require(ok, "HookExecutionFailed");
        }
        uint256 fromAmount = exactAmount > 0 ? uint256(exactAmount) : order.fromAmount;
        if (exactAmount > 0) MockERC20(order.fromToken).transferFrom(msg.sender, address(this), fromAmount);
        uint256 out = order.toAmount * fromAmount / order.fromAmount;
        MockERC20(order.toToken).transfer(order.receiver, out);
    }

    /// @dev Present only so its selector exists; the swap module must never be allowed to call it.
    function settle(
        int256,
        BebopRouterOrder calldata,
        bytes calldata,
        bytes calldata,
        bytes calldata,
        Hook[] calldata,
        bytes calldata
    ) external pure {
        revert("settle reached");
    }
}
