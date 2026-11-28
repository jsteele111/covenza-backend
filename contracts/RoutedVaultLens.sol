// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "./interfaces/IERC20.sol";
import "./interfaces/IPriceRouter.sol";

/// @dev The parts of a RoutedVault the lens reads. All public views.
interface IRoutedVaultView {
    function asset() external view returns (address);
    function lender() external view returns (address);
    function borrower() external view returns (address);
    function principal() external view returns (uint256);
    function deposit() external view returns (uint256);
    function requiredDeposit() external view returns (uint256);
    function depositPaid() external view returns (bool);
    function originatedAt() external view returns (uint256);
    function deadline() external view returns (uint256);
    function insuredUntil() external view returns (uint256);
    function isSettled() external view returns (bool);
    function maxTier() external view returns (uint8);
    function heldAssetCount() external view returns (uint256);
    function heldAssets(uint256 i) external view returns (address);
    function heldAmount(address token) external view returns (uint256);
    function registry() external view returns (address);
    function PRICE_ROUTER() external view returns (address);
    function effectiveGracePeriod() external view returns (uint256);
    function inKindFrom() external view returns (uint256);
}

/// @dev The parts of the audited AssetRegistry the lens reads. All views.
interface IRegistryView {
    function uniswapFactory() external view returns (address);
    function twapToleranceBps() external view returns (uint256);
    function maxEntryImpactBps() external view returns (uint256);
    function maxExposureBpsSince(address asset, uint256 since) external view returns (uint256);
    function highestTierSince(address asset, uint256 since) external view returns (uint8);
    function isWhitelisted(address asset) external view returns (bool);
    function poolFeeTier(address a, address b) external view returns (uint24);
    function settlementWindow(uint256 deadline, uint256 graceEnd) external view returns (uint256 graceEnd_, uint256 keeperFrom);
    function insuredCoverEnd(uint256 deadline, uint256 insuredUntil) external view returns (uint256);
    function bountyRatePerHourBps() external view returns (uint256);
    function bountyCapBps() external view returns (uint256);
    function outageCount() external view returns (uint256);
    function outageAt(uint256 i) external view returns (uint256 start, uint256 end);
    function recoveryPeriod() external view returns (uint256);
}

interface IPriceRouterSources {
    struct Feed { address feed; uint32 maxAge; int192 minAnswer; int192 maxAnswer; }
    struct PairSource { Feed check; address rate; bytes4 rateSelector; uint16 gapBps; }
    function pairSource(address base, address quote_) external view returns (bool set, PairSource memory s);
}

interface IFeedView {
    function latestRoundData() external view returns (uint80, int256, uint256, uint256, uint80);
}

interface IUniswapV3FactoryView {
    function getPool(address a, address b, uint24 fee) external view returns (address);
}

interface IUniswapV3PoolSwap {
    function token0() external view returns (address);
    function swap(address recipient, bool zeroForOne, int256 amountSpecified, uint160 sqrtPriceLimitX96, bytes calldata data)
        external returns (int256 amount0, int256 amount1);
}

/**
 * @title RoutedVaultLens  (NOT AUDITED — aggregator build step 4b)
 * @notice Read-only answers about a RoutedVault, for the website. Holds no
 *         money, has no settings and no owner, and nothing in the protocol
 *         calls it. A fault here can only show a wrong number on screen; it
 *         cannot move funds or change what any vault allows.
 *
 * Every figure is computed by the same rule the vault applies (the tests
 * check each against the vault itself):
 *   - holdings()   each holding, its value at the reference price, its exit
 *                  floor, and if its price cannot be read, a reason;
 *   - budgets()    the exposure budget (M-07) and the loss budget (M-04) as
 *                  the vault measures them after a purchase;
 *   - maxBuy()     the largest purchase every check would allow at the
 *                  reference price, less a safety margin the website chooses
 *                  (a route that pays better than the reference makes the
 *                  holding worth more than was spent, and can tip it over);
 *   - quoteSell() / quoteBuy()  what a trade through the FALLBACK POOL would
 *                  return right now, by performing it inside the pool and
 *                  undoing it (Uniswap's own quoter method). Not views: call
 *                  them with eth_call. Nothing they do persists;
 *   - settleStatus()  who may settle now, and from when.
 */
contract RoutedVaultLens {

    // Uniswap V3 TickMath bounds.
    uint160 private constant MIN_SQRT_RATIO = 4295128739;
    uint160 private constant MAX_SQRT_RATIO = 1461446703485210708203385299507948290431251993;

    /// @dev Why a price cannot be read.
    uint8 public constant PRICE_OK = 0;
    uint8 public constant PRICE_OUTAGE_RECOVERY = 1;   // chain recovering from a recorded outage
    uint8 public constant PRICE_FEED_STALE = 2;        // the pair's market feed is older than its limit, or unreadable
    uint8 public constant PRICE_CHECK_FAILED = 3;      // the pool and the market feed disagree, or the pool fails its history/depth checks

    /// @dev Why maxBuy() is zero.
    uint8 public constant BUY_OK = 0;
    uint8 public constant BUY_LOAN_CLOSED = 1;         // settled, past the deadline, or deposit not paid
    uint8 public constant BUY_NOT_ALLOWED = 2;         // not listed, no fallback pool, or above the loan's risk ceiling
    uint8 public constant BUY_PRICE_UNREADABLE = 3;    // this token, or a holding, cannot be priced
    uint8 public constant BUY_NO_ROOM = 4;             // a budget or cap is already full

    struct Holding {
        address token;
        uint256 amount;       // what the vault bought and still holds (what settlement sells)
        bool    priced;
        uint8   priceReason;
        uint256 value;        // in the loan asset, at the reference price
        uint256 exitFloor;    // the least a sale of the whole holding must return
        uint256 sizeCap;      // the router's per-vault cap, in the loan asset (max = none)
        uint256 capBps;       // exposure cap, riskiest tier since origination
    }

    struct Budgets {
        bool    priced;            // every holding could be valued (if not, purchases are refused)
        uint256 cash;              // loan asset in the vault
        uint256 worth;             // cash + holdings at their exit floors
        uint256 lossRoom;          // worth - principal: further trading loss the deposit can take
        uint256 exposureUsed;      // M-07 budget used, in principal units
        uint256 exposureRoom;      // principal - exposureUsed
    }

    struct SettleStatus {
        bool    settled;
        bool    beforeDeadline;     // only the borrower may close early
        uint256 deadline;
        uint256 graceEnd;           // until then only the parties may settle (if anything is held)
        uint256 keeperFrom;         // from then anyone may (after graceEnd, outage recovery included)
        bool    keeperMayNow;
        uint256 bountyNow;          // what a keeper settling now would earn, in the loan asset
        uint256 inKindFrom;         // the last-resort in-kind settlement opens then (lender first)
        uint256 insuredUntil;       // insurance cover ends then, outage extension included
    }

    address private _quotingPool;   // set only for the length of a quote

    // ------------------------------------------------------------------
    // Holdings
    // ------------------------------------------------------------------

    function holdings(address vault) external view returns (Holding[] memory out) {
        IRoutedVaultView v = IRoutedVaultView(vault);
        IRegistryView reg = IRegistryView(v.registry());
        IPriceRouter router = IPriceRouter(v.PRICE_ROUTER());
        address loanAsset = v.asset();
        uint256 since = v.originatedAt();
        uint256 keep = 10000 - reg.twapToleranceBps();
        uint256 n = v.heldAssetCount();
        out = new Holding[](n);
        for (uint256 i = 0; i < n; i++) {
            address t = v.heldAssets(i);
            Holding memory h = out[i];
            h.token = t;
            h.amount = _sellable(v, t);
            (h.priced, h.value) = _value(router, t, loanAsset, h.amount);
            h.priceReason = h.priced ? PRICE_OK : _priceReason(v, reg, t, loanAsset);
            h.exitFloor = h.priced ? (h.value * keep) / 10000 : 0;
            h.sizeCap = router.maxPosition(t, loanAsset);
            h.capBps = reg.maxExposureBpsSince(t, since);
        }
    }

    /// @notice Why `token` cannot be priced against the vault's loan asset now (PRICE_OK if it can).
    function priceStatus(address vault, address token) external view returns (bool ok, uint8 reason) {
        IRoutedVaultView v = IRoutedVaultView(vault);
        address loanAsset = v.asset();
        IPriceRouter router = IPriceRouter(v.PRICE_ROUTER());
        (ok, ) = router.quote(token, loanAsset, _oneUnit(token));
        reason = ok ? PRICE_OK : _priceReason(v, IRegistryView(v.registry()), token, loanAsset);
    }

    // ------------------------------------------------------------------
    // Budgets — RoutedVault._enforceLossBudget(), line for line
    // ------------------------------------------------------------------

    function budgets(address vault) public view returns (Budgets memory b) {
        IRoutedVaultView v = IRoutedVaultView(vault);
        address loanAsset = v.asset();
        uint256 principal = v.principal();

        b.priced = true;
        b.cash = IERC20(loanAsset).balanceOf(vault);
        b.worth = b.cash;
        uint256 n = v.heldAssetCount();
        for (uint256 i = 0; i < n; i++) {
            (bool ok, uint256 used, uint256 atFloor) = _budgetEntry(v, v.heldAssets(i), loanAsset);
            if (!ok) { b.priced = false; continue; }
            b.exposureUsed += used;
            b.worth += atFloor;
        }
        b.lossRoom = b.worth > principal ? b.worth - principal : 0;
        b.exposureRoom = b.exposureUsed < principal ? principal - b.exposureUsed : 0;
    }

    /// @dev One holding's share of the exposure budget (rounded up, as the vault) and its value at the exit floor.
    function _budgetEntry(IRoutedVaultView v, address t, address loanAsset)
        private view returns (bool ok, uint256 used, uint256 atFloor)
    {
        IRegistryView reg = IRegistryView(v.registry());
        uint256 value;
        (ok, value) = _value(IPriceRouter(v.PRICE_ROUTER()), t, loanAsset, _sellable(v, t));
        uint256 capBps = reg.maxExposureBpsSince(t, v.originatedAt());
        if (!ok || (capBps == 0 && value > 0)) { return (false, 0, 0); }
        if (capBps > 0) { used = (value * 10000 + capBps - 1) / capBps; }
        atFloor = (value * (10000 - reg.twapToleranceBps())) / 10000;
    }

    // ------------------------------------------------------------------
    // The largest purchase every check allows
    // ------------------------------------------------------------------

    /**
     * @notice The largest amount of the loan asset the borrower could spend on
     *         `tokenOut` now, at the reference price, less `marginBps`.
     * @dev    Takes the least of: cash above the deposit; the size cap; the
     *         single-asset exposure cap; the shared exposure budget (M-07);
     *         and the loss budget (M-04: a purchase counted at its exit floor
     *         costs the tolerance). Assumes the purchase is worth what it
     *         cost at the reference price; a route that pays better makes it
     *         worth more, hence the margin. The entry-impact and full-exit
     *         checks depend on the route and the pool: use quoteBuy() and
     *         quoteSell() for those.
     */
    function maxBuy(address vault, address tokenOut, uint256 marginBps)
        external view returns (uint256 amount, uint8 reason)
    {
        require(marginBps < 10000, "Margin too large");
        reason = _buyGate(IRoutedVaultView(vault), tokenOut);
        if (reason != BUY_OK) { return (0, reason); }
        bool priced;
        (priced, amount) = _buyRoom(vault, tokenOut);
        if (!priced) { return (0, BUY_PRICE_UNREADABLE); }
        amount = (amount * (10000 - marginBps)) / 10000;
        reason = amount == 0 ? BUY_NO_ROOM : BUY_OK;
    }

    /// @dev The vault's own refusals that do not depend on the amount.
    function _buyGate(IRoutedVaultView v, address tokenOut) private view returns (uint8) {
        IRegistryView reg = IRegistryView(v.registry());
        address loanAsset = v.asset();
        if (v.isSettled() || !v.depositPaid() || block.timestamp > v.deadline()) { return BUY_LOAN_CLOSED; }
        if (tokenOut == loanAsset || !reg.isWhitelisted(tokenOut) || reg.poolFeeTier(tokenOut, loanAsset) == 0
            || reg.highestTierSince(tokenOut, v.originatedAt()) > v.maxTier()
            || reg.maxExposureBpsSince(tokenOut, v.originatedAt()) == 0) { return BUY_NOT_ALLOWED; }
        return BUY_OK;
    }

    /// @dev The least of every limit, in the loan asset, before the margin.
    function _buyRoom(address vault, address tokenOut) private view returns (bool priced, uint256 amount) {
        IRoutedVaultView v = IRoutedVaultView(vault);
        IPriceRouter router = IPriceRouter(v.PRICE_ROUTER());
        address loanAsset = v.asset();

        Budgets memory b = budgets(vault);
        (bool okIn, ) = router.quote(loanAsset, tokenOut, _oneUnit(loanAsset));
        uint256 heldValue;
        (priced, heldValue) = _value(router, tokenOut, loanAsset, _sellable(v, tokenOut));
        if (!b.priced || !okIn || !priced) { return (false, 0); }

        // Cash above the deposit.
        amount = _sub0(b.cash, v.deposit());

        // Size cap.
        uint256 sizeCap = router.maxPosition(tokenOut, loanAsset);
        if (sizeCap != type(uint256).max) { amount = _min(amount, _sub0(sizeCap, heldValue)); }

        // Single-asset cap and the shared budget (M-07), rounded as the vault rounds.
        amount = _min(amount, _exposureRoom(v, tokenOut, heldValue, b.exposureUsed));

        // Loss budget (M-04): each unit bought counts at its exit floor, costing the tolerance.
        uint256 tol = IRegistryView(v.registry()).twapToleranceBps();
        if (tol > 0) { amount = _min(amount, (b.lossRoom * 10000) / tol); }
    }

    function _exposureRoom(IRoutedVaultView v, address tokenOut, uint256 heldValue, uint256 usedAll)
        private view returns (uint256 room)
    {
        uint256 principal = v.principal();
        uint256 capBps = IRegistryView(v.registry()).maxExposureBpsSince(tokenOut, v.originatedAt());
        uint256 usedHere = (heldValue * 10000 + capBps - 1) / capBps;
        uint256 usedOthers = usedAll - usedHere;
        uint256 budgetValue = usedOthers >= principal ? 0 : ((principal - usedOthers) * capBps) / 10000;
        room = _sub0(budgetValue, heldValue);
        if (capBps < 10000) { room = _min(room, _sub0((principal * capBps) / 10000, heldValue)); }
    }

    // ------------------------------------------------------------------
    // What the fallback pool would pay now (call with eth_call)
    // ------------------------------------------------------------------

    /**
     * @notice What selling `amount` of `held` (0 = the whole holding) through
     *         the fallback pool would return now, and the vault's floor.
     * @return filled  false if the pool could not take the whole amount (the
     *                 vault would refuse such a sale: audit M-03)
     * @return out     loan asset received
     * @return floorOut the least the vault accepts (reference less tolerance); 0 if the price is unreadable
     */
    function quoteSell(address vault, address held, uint256 amount)
        external returns (bool filled, uint256 out, uint256 floorOut)
    {
        IRoutedVaultView v = IRoutedVaultView(vault);
        address loanAsset = v.asset();
        if (amount == 0) { amount = _sellable(v, held); }
        if (amount == 0) { return (true, 0, 0); }
        (filled, out) = _poolQuote(IRegistryView(v.registry()), held, loanAsset, amount);
        (bool ok, uint256 ref) = IPriceRouter(v.PRICE_ROUTER()).quote(held, loanAsset, amount);
        if (ok) { floorOut = (ref * (10000 - IRegistryView(v.registry()).twapToleranceBps())) / 10000; }
    }

    /**
     * @notice What buying `tokenOut` with `amountIn` of the loan asset through
     *         the fallback pool would return now, and the least the vault accepts
     *         (reference less the entry-impact limit). Any route must also beat
     *         that minimum.
     */
    function quoteBuy(address vault, address tokenOut, uint256 amountIn)
        external returns (bool filled, uint256 out, uint256 minimumOut)
    {
        IRoutedVaultView v = IRoutedVaultView(vault);
        address loanAsset = v.asset();
        if (amountIn == 0) { return (true, 0, 0); }
        IRegistryView reg = IRegistryView(v.registry());
        (filled, out) = _poolQuote(reg, loanAsset, tokenOut, amountIn);
        (bool ok, uint256 ref) = IPriceRouter(v.PRICE_ROUTER()).quote(loanAsset, tokenOut, amountIn);
        if (ok) { minimumOut = (ref * (10000 - reg.maxEntryImpactBps())) / 10000; }
    }

    /// @dev Performs the swap inside the pool and reverts from the callback with the result.
    function _poolQuote(IRegistryView reg, address tokenIn, address tokenOut, uint256 amountIn)
        private returns (bool filled, uint256 out)
    {
        uint24 fee = reg.poolFeeTier(tokenIn, tokenOut);
        if (fee == 0 || amountIn > uint256(type(int256).max)) { return (false, 0); }
        address pool = IUniswapV3FactoryView(reg.uniswapFactory()).getPool(tokenIn, tokenOut, fee);
        if (pool == address(0)) { return (false, 0); }
        bool zeroForOne = tokenIn == IUniswapV3PoolSwap(pool).token0();
        _quotingPool = pool;
        try IUniswapV3PoolSwap(pool).swap(address(this), zeroForOne, int256(amountIn),
                zeroForOne ? MIN_SQRT_RATIO + 1 : MAX_SQRT_RATIO - 1, abi.encode(zeroForOne)) {
            _quotingPool = address(0);
            return (false, 0);   // the callback always reverts; reaching here means it did not run
        } catch (bytes memory reason) {
            _quotingPool = address(0);
            if (reason.length != 64) { return (false, 0); }
            (uint256 spent, uint256 got) = abi.decode(reason, (uint256, uint256));
            return (spent == amountIn, got);
        }
    }

    /// @dev Called by the pool mid-quote. Reports what the swap would spend and pay, then undoes it.
    function uniswapV3SwapCallback(int256 amount0Delta, int256 amount1Delta, bytes calldata data) external view {
        require(msg.sender == _quotingPool && msg.sender != address(0), "Not quoting");
        bool zeroForOne = abi.decode(data, (bool));
        (int256 inDelta, int256 outDelta) = zeroForOne ? (amount0Delta, amount1Delta) : (amount1Delta, amount0Delta);
        uint256 spent = inDelta > 0 ? uint256(inDelta) : 0;
        uint256 got = outDelta < 0 ? uint256(-outDelta) : 0;
        assembly {
            let p := mload(0x40)
            mstore(p, spent)
            mstore(add(p, 32), got)
            revert(p, 64)
        }
    }

    // ------------------------------------------------------------------
    // Settlement — RoutedVault.settle()'s access rules
    // ------------------------------------------------------------------

    function settleStatus(address vault) external view returns (SettleStatus memory s) {
        IRoutedVaultView v = IRoutedVaultView(vault);
        IRegistryView reg = IRegistryView(v.registry());
        s.settled = v.isSettled();
        s.deadline = v.deadline();
        s.beforeDeadline = block.timestamp <= s.deadline;
        (s.graceEnd, s.keeperFrom) = reg.settlementWindow(s.deadline, s.deadline + v.effectiveGracePeriod());
        s.inKindFrom = v.inKindFrom();
        s.insuredUntil = reg.insuredCoverEnd(s.deadline, v.insuredUntil());
        if (s.settled || s.beforeDeadline || !v.depositPaid()) { return s; }
        if (v.heldAssetCount() == 0) {
            s.keeperMayNow = true;   // nothing held: anyone may settle after the deadline, no bounty
            return s;
        }
        if (block.timestamp > s.graceEnd && block.timestamp >= s.keeperFrom) {
            s.keeperMayNow = true;
            uint256 accruedBps = ((block.timestamp - s.keeperFrom) * reg.bountyRatePerHourBps()) / 1 hours;
            uint256 capBps = reg.bountyCapBps();
            if (accruedBps > capBps) { accruedBps = capBps; }
            s.bountyNow = (v.principal() * accruedBps) / 10000;
        }
    }

    // ------------------------------------------------------------------
    // Internals
    // ------------------------------------------------------------------

    function _sellable(IRoutedVaultView v, address t) private view returns (uint256 amount) {
        amount = v.heldAmount(t);
        uint256 bal = IERC20(t).balanceOf(address(v));
        if (bal < amount) { amount = bal; }
    }

    /// @dev As RoutedVault._priceHeld(): nothing held counts as priced at zero.
    function _value(IPriceRouter router, address t, address loanAsset, uint256 amount) private view returns (bool, uint256) {
        if (amount == 0) { return (true, 0); }
        return router.quote(t, loanAsset, amount);
    }

    function _priceReason(IRoutedVaultView v, IRegistryView reg, address t, address loanAsset) private view returns (uint8) {
        uint256 n = reg.outageCount();
        if (n > 0) {
            (, uint256 end) = reg.outageAt(n - 1);
            if (block.timestamp < end + reg.recoveryPeriod()) { return PRICE_OUTAGE_RECOVERY; }
        }
        address router = v.PRICE_ROUTER();
        (bool set, IPriceRouterSources.PairSource memory s) = IPriceRouterSources(router).pairSource(t, loanAsset);
        if (!set) { (set, s) = IPriceRouterSources(router).pairSource(loanAsset, t); }
        if (set) {
            try IFeedView(s.check.feed).latestRoundData() returns (uint80, int256 answer, uint256, uint256 updatedAt, uint80) {
                if (answer <= 0 || updatedAt > block.timestamp || block.timestamp - updatedAt > s.check.maxAge) { return PRICE_FEED_STALE; }
            } catch { return PRICE_FEED_STALE; }
        }
        return PRICE_CHECK_FAILED;
    }

    function _oneUnit(address token) private view returns (uint256) {
        (bool ok, bytes memory ret) = token.staticcall(abi.encodeWithSignature("decimals()"));
        uint8 d = ok && ret.length >= 32 ? abi.decode(ret, (uint8)) : 18;
        return 10 ** uint256(d);
    }

    function _min(uint256 a, uint256 b) private pure returns (uint256) { return a < b ? a : b; }
    function _sub0(uint256 a, uint256 b) private pure returns (uint256) { return a > b ? a - b : 0; }
}
