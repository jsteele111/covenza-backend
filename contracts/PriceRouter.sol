// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "@openzeppelin/contracts/utils/math/Math.sol";
import "./OperatorControlled.sol";
import "./Timelocked.sol";
import "./interfaces/IPriceRouter.sol";
import "./libraries/UniswapTwap.sol";

/// @dev Chainlink AggregatorV3 (proxy) reads.
interface IChainlinkFeed {
    function decimals() external view returns (uint8);
    function latestRoundData()
        external view returns (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound);
}

/// @dev What the router reads from the audited AssetRegistry. All views.
interface IRegistryForPrices {
    function uniswapFactory() external view returns (address);
    function twapWindow() external view returns (uint32);
    function poolFeeTier(address tokenA, address tokenB) external view returns (uint24);
    function minPoolLiquidity(address tokenA, address tokenB) external view returns (uint128);
    function outageCount() external view returns (uint256);
    function outageAt(uint256 i) external view returns (uint256 start, uint256 end);
    function recoveryPeriod() external view returns (uint256);
}

interface IERC20Decimals {
    function decimals() external view returns (uint8);
}

/// @dev Robinhood Stock Token reads (ERC-8056 scaled UI, plus the issuer's oracle pause flag).
interface IStockToken {
    function oraclePaused() external view returns (bool);
    function effectiveAt() external view returns (uint256);
}

/**
 * @title PriceRouter  (NOT AUDITED — aggregator build step 2)
 * @notice The reference price RoutedVault checks every trade, valuation and
 *         settlement against. When it cannot vouch for a price it answers
 *         ok = false, and the vault behaves as the audited Vault does with a
 *         pool it cannot quote: no new purchases, no sale that needs a
 *         minimum, in-kind settlement after the existing delay.
 *
 * TWO WAYS TO PRICE (design decisions, 28 Nov 2026):
 *
 *   1. MATCHED PAIRS, priced directly as a pair. The main price is the
 *      Uniswap 30-minute average of the pool the AssetRegistry approved for
 *      the pair, read through the audited UniswapTwap library unchanged,
 *      with the audited KRAIT-004 (history) and M-01 (depth) checks. It is
 *      cross-checked against a Chainlink MARKET feed for the pair (e.g.
 *      stETH/ETH), optionally multiplied by an on-chain rate (e.g. wstETH's
 *      stEthPerToken), and refused if they differ by more than the pair's gap
 *      (0.5% to start). Two dollar feeds divided would carry both feeds' lag
 *      (up to about 1% even in a calm market), too coarse against a 1% entry
 *      limit. A protocol exchange-rate feed must NOT be used as the check:
 *      it ignores a depeg, so the check would block cash settlement exactly
 *      when the deposit and the reserve are meant to absorb one.
 *
 *   2. EVERYTHING ELSE, through dollar prices: each token's Chainlink USD
 *      feed, optionally cross-checked against the market (the token's
 *      approved Uniswap pool against a second token with its own feed,
 *      3% gap to start). A loan asset with no feed (USDG) counts as exactly
 *      $1 only while that market check agrees (2% gap to start).
 *
 * CHAINLINK CHECKS (security review): answer above zero; updated within the
 * feed's maximum age; round complete; decimals applied; an answer at or
 * beyond the bounds the operator recorded for the feed (its minAnswer /
 * maxAnswer) refused, since a feed stuck at a bound reports the bound, not
 * the price. A feed that reverts is treated as unreadable, never bubbled.
 *
 * OUTAGES: every price is unreadable until the registry's outage recovery
 * period has passed after the last recorded outage.
 *
 * ROUNDING (audit L-7): zero in gives (true, 0); a non-zero amount whose
 * result rounds to zero gives ok = false.
 *
 * SETTINGS, held by the operator (a 2-of-3 Safe in production): the first
 * setting for a token or pair takes effect at once; every later change waits
 * on the timelock in both directions, because a looser check harms lenders
 * and a tighter one can block a borrower's fair exit. A size cap may be
 * lowered (or first set) at once, and waits to be raised or removed. To stop
 * new purchases of a token, remove it from the AssetRegistry (immediate); the
 * router has no pause, because an unreadable price also blocks settlement.
 *
 * ROBINHOOD STOCK TOKENS (step 2b, decisions of 28 Nov 2026). A token
 * marked as a Stock Token is priced from its own Chainlink feed, which
 * already includes the corporate-action multiplier (never applied again), and
 * is also unreadable:
 *   - while the issuer's oraclePaused() flag is set (advisory per Robinhood,
 *     so the feed's age limit stays the main guard);
 *   - from 1 hour before a scheduled multiplier change (effectiveAt) until
 *     the feed has published a price after it, so price and multiplier can
 *     never be out of step;
 *   - once its feed is older than its age limit. Stock feeds stop updating
 *     while the market is closed, so an 8-hour limit (set per token; measured
 *     on mainnet: ordinary weekday gaps up to 6 h, a holiday 1 day, a weekend
 *     2 days) is how "market closed" is detected, with no calendar to keep.
 */
contract PriceRouter is IPriceRouter, OperatorControlled, Timelocked {

    struct Feed {
        address feed;        // Chainlink proxy
        uint32  maxAge;      // seconds
        int192  minAnswer;   // refused at or below; 0 = feed has no lower bound recorded
        int192  maxAnswer;   // refused at or above; 0 = no upper bound recorded
    }

    struct TokenSource {
        bool    fixedOne;    // counts as exactly $1, only while the market check agrees
        Feed    usd;         // the token's USD feed (unused when fixedOne)
        address checkToken;  // market check against this token's approved pool; 0 = none
        uint16  checkGapBps; // largest allowed gap for the market check
        bool    stockToken;  // a Robinhood Stock Token: honour its oracle pause and multiplier schedule
    }

    struct PairSource {
        Feed    check;        // Chainlink market feed: price of `base` (or its underlying) in `quote`
        address rate;         // optional multiplier contract (e.g. wstETH); 0 = none
        bytes4  rateSelector; // e.g. stEthPerToken(); returns a 1e18-scaled rate
        uint16  gapBps;       // largest allowed gap between the pool average and the check
    }

    uint16 public constant MAX_GAP_BPS = 1000;     // 10%: a wider "check" checks nothing
    uint32 public constant MAX_FEED_AGE = 2 days;
    /// @notice A Stock Token is unreadable from this long before a scheduled multiplier change.
    uint256 public constant MULTIPLIER_GUARD = 1 hours;

    IRegistryForPrices public immutable registry;

    mapping(address => TokenSource) private _token;
    mapping(address => bool)        public  hasTokenSource;
    mapping(address => uint8)       private _decimals;
    mapping(address => uint8)       private _feedDecimals;

    // keyed by keccak256(base, quote) as configured
    mapping(bytes32 => PairSource)  private _pair;
    mapping(bytes32 => bool)        private _hasPair;

    /// @notice USD (1e18) size cap per token; 0 = no cap.
    mapping(address => uint256) public maxPositionUsd;

    event TokenSourceSet(address indexed token, bool fixedOne, address feed, address checkToken, uint16 checkGapBps, bool stockToken);
    event PairSourceSet(address indexed base, address indexed quote, address checkFeed, address rate, uint16 gapBps);
    event MaxPositionSet(address indexed token, uint256 previousUsd, uint256 newUsd);

    constructor(address _operator, address _registry, uint256 _timelockDelay)
        OperatorControlled(_operator)
        Timelocked(_timelockDelay)
    {
        require(_registry != address(0) && _registry.code.length > 0, "Registry has no code");
        registry = IRegistryForPrices(_registry);
    }

    // ------------------------------------------------------------------
    // Settings
    // ------------------------------------------------------------------

    function queueAction(bytes32 _id) external onlyOperator { _queue(_id); }
    function cancelAction(bytes32 _id) external onlyOperator { _cancel(_id); }

    /// @notice Sets how `token` is priced in dollars. First setting immediate; later changes timelocked.
    function setTokenSource(address token, TokenSource calldata s) external onlyOperator {
        require(token != address(0) && token.code.length > 0, "Token has no code");
        require(s.checkGapBps <= MAX_GAP_BPS, "Gap too wide");
        if (s.fixedOne) {
            require(s.checkToken != address(0) && s.checkToken != token, "A $1 token needs a market check");
            require(s.checkGapBps > 0, "A $1 token needs a gap");
        } else {
            _validateFeed(s.usd);
        }
        if (s.stockToken) {
            require(!s.fixedOne, "A Stock Token needs its feed");
            try IStockToken(token).oraclePaused() returns (bool) {} catch { revert("Not a Stock Token"); }
            try IStockToken(token).effectiveAt() returns (uint256) {} catch { revert("Not a Stock Token"); }
        }
        if (s.checkToken != address(0)) {
            require(s.checkGapBps > 0, "A market check needs a gap");
            require(s.checkToken.code.length > 0, "Check token has no code");
        }
        if (hasTokenSource[token]) { _consumeIfDelayed(keccak256(msg.data)); }

        _token[token] = s;
        hasTokenSource[token] = true;
        _decimals[token] = IERC20Decimals(token).decimals();
        if (!s.fixedOne) { _feedDecimals[s.usd.feed] = IChainlinkFeed(s.usd.feed).decimals(); }
        if (s.checkToken != address(0)) { _decimals[s.checkToken] = IERC20Decimals(s.checkToken).decimals(); }
        emit TokenSourceSet(token, s.fixedOne, s.usd.feed, s.checkToken, s.checkGapBps, s.stockToken);
    }

    /// @notice Prices the matched pair (base, quote) directly. First setting immediate; later changes timelocked.
    function setPairSource(address base, address quote_, PairSource calldata s) external onlyOperator {
        require(base != quote_ && base.code.length > 0 && quote_.code.length > 0, "Invalid pair");
        require(!_hasPair[_key(quote_, base)], "Pair is set the other way round");
        require(s.gapBps > 0 && s.gapBps <= MAX_GAP_BPS, "Gap out of range");
        _validateFeed(s.check);
        if (s.rate != address(0)) {
            require(s.rate.code.length > 0 && s.rateSelector != bytes4(0), "Invalid rate source");
            (bool okRate, uint256 r) = _readRate(s.rate, s.rateSelector);
            require(okRate && r > 0, "Rate source unreadable");
        }
        bytes32 k = _key(base, quote_);
        if (_hasPair[k]) { _consumeIfDelayed(keccak256(msg.data)); }

        _pair[k] = s;
        _hasPair[k] = true;
        _decimals[base] = IERC20Decimals(base).decimals();
        _decimals[quote_] = IERC20Decimals(quote_).decimals();
        _feedDecimals[s.check.feed] = IChainlinkFeed(s.check.feed).decimals();
        emit PairSourceSet(base, quote_, s.check.feed, s.rate, s.gapBps);
    }

    /// @notice Sets the USD size cap for one vault's position in `token`; 0 = no cap.
    ///         Setting a first cap or lowering one is immediate; raising or removing it waits.
    function setMaxPositionUsd(address token, uint256 capUsd) external onlyOperator {
        uint256 previous = maxPositionUsd[token];
        bool tightening = capUsd != 0 && (previous == 0 || capUsd < previous);
        if (!tightening && capUsd != previous) { _consumeIfDelayed(keccak256(msg.data)); }
        maxPositionUsd[token] = capUsd;
        emit MaxPositionSet(token, previous, capUsd);
    }

    function tokenSource(address token) external view returns (TokenSource memory) { return _token[token]; }

    function pairSource(address base, address quote_) external view returns (bool set, PairSource memory s) {
        bytes32 k = _key(base, quote_);
        return (_hasPair[k], _pair[k]);
    }

    // ------------------------------------------------------------------
    // Prices
    // ------------------------------------------------------------------

    /// @inheritdoc IPriceRouter
    function quote(address tokenIn, address tokenOut, uint256 amount)
        external view override returns (bool ok, uint256 amountOut)
    {
        if (amount == 0) { return (true, 0); }
        if (tokenIn == tokenOut) { return (true, amount); }
        if (_recovering()) { return (false, 0); }

        if (_hasPair[_key(tokenIn, tokenOut)]) {
            (ok, amountOut) = _pairQuote(tokenIn, tokenOut, amount, false);
        } else if (_hasPair[_key(tokenOut, tokenIn)]) {
            (ok, amountOut) = _pairQuote(tokenOut, tokenIn, amount, true);
        } else {
            (ok, amountOut) = _usdQuote(tokenIn, tokenOut, amount);
        }
        if (ok && amountOut == 0) { return (false, 0); }   // audit L-7
    }

    /// @inheritdoc IPriceRouter
    function maxPosition(address token, address loanAsset) external view override returns (uint256) {
        uint256 cap = maxPositionUsd[token];
        if (cap == 0) { return type(uint256).max; }
        if (_recovering()) { return 0; }
        (bool ok, uint256 p) = _usdPrice(loanAsset);
        if (!ok || p == 0) { return 0; }   // cannot value the cap: allow nothing
        return Math.mulDiv(cap, 10 ** _decimals[loanAsset], p);
    }

    /// @notice A token's dollar price (1e18), and whether it can be trusted now.
    function usdPrice(address token) external view returns (bool ok, uint256 price) {
        if (_recovering()) { return (false, 0); }
        return _usdPrice(token);
    }

    // ------------------------------------------------------------------
    // Internals
    // ------------------------------------------------------------------

    function _key(address a, address b) private pure returns (bytes32) { return keccak256(abi.encode(a, b)); }

    function _recovering() private view returns (bool) {
        uint256 n = registry.outageCount();
        if (n == 0) { return false; }
        (, uint256 end) = registry.outageAt(n - 1);
        return block.timestamp < end + registry.recoveryPeriod();
    }

    function _validateFeed(Feed calldata f) private view {
        require(f.feed != address(0) && f.feed.code.length > 0, "Feed has no code");
        require(f.maxAge > 0 && f.maxAge <= MAX_FEED_AGE, "Feed age limit out of range");
        require(f.maxAnswer == 0 || f.maxAnswer > f.minAnswer, "Feed bounds inverted");
        require(f.minAnswer >= 0, "Negative lower bound");
    }

    /// @dev A Chainlink answer scaled to 1e18, or ok = false if any check fails.
    function _readFeed(Feed memory f) private view returns (bool ok, uint256 price) {
        (ok, price, ) = _readFeedAt(f);
    }

    /// @dev As _readFeed, also returning when the answer was published.
    function _readFeedAt(Feed memory f) private view returns (bool ok, uint256 price, uint256 at) {
        try IChainlinkFeed(f.feed).latestRoundData() returns (uint80 roundId, int256 answer, uint256, uint256 updatedAt, uint80 answeredInRound) {
            if (answer <= 0 || updatedAt == 0 || answeredInRound < roundId) { return (false, 0, 0); }
            if (updatedAt > block.timestamp || block.timestamp - updatedAt > f.maxAge) { return (false, 0, 0); }
            if (answer <= int256(f.minAnswer)) { return (false, 0, 0); }
            if (f.maxAnswer != 0 && answer >= int256(f.maxAnswer)) { return (false, 0, 0); }
            uint8 d = _feedDecimals[f.feed];
            uint256 a = uint256(answer);
            price = d <= 18 ? a * 10 ** (18 - d) : a / 10 ** (d - 18);
            return (price > 0, price, updatedAt);
        } catch {
            return (false, 0, 0);
        }
    }

    function _readRate(address rate, bytes4 selector) private view returns (bool ok, uint256 r) {
        (bool success, bytes memory ret) = rate.staticcall(abi.encodeWithSelector(selector));
        if (!success || ret.length < 32) { return (false, 0); }
        r = abi.decode(ret, (uint256));
        return (r > 0, r);
    }

    /// @dev The approved pool's 30-minute average, with the audited history and depth checks.
    function _twap(address tokenIn, address tokenOut, uint256 amount) private view returns (bool ok, uint256 out) {
        if (amount > type(uint128).max) { return (false, 0); }
        uint24 fee = registry.poolFeeTier(tokenIn, tokenOut);
        if (fee == 0) { return (false, 0); }
        address factory = registry.uniswapFactory();
        uint32 window = registry.twapWindow();
        if (!UniswapTwap.canQuote(factory, tokenIn, tokenOut, fee, window)) { return (false, 0); }
        if (!UniswapTwap.cannotBeStarved(factory, tokenIn, tokenOut, fee, window)) { return (false, 0); }   // KRAIT-004
        uint128 minLiq = registry.minPoolLiquidity(tokenIn, tokenOut);
        if (minLiq == 0 || UniswapTwap.meanLiquidity(factory, tokenIn, tokenOut, fee, window) < minLiq) { return (false, 0); }   // M-01
        return (true, UniswapTwap.quote(factory, tokenIn, tokenOut, fee, amount, window));
    }

    function _within(uint256 a, uint256 b, uint16 gapBps) private pure returns (bool) {
        uint256 diff = a > b ? a - b : b - a;
        return diff * 10_000 <= uint256(gapBps) * b;
    }

    /// @dev The Stock Token's own state: not paused, and no multiplier change near or since the price.
    function _stockTokenReadable(address token, uint256 priceAt) private view returns (bool) {
        try IStockToken(token).oraclePaused() returns (bool paused) {
            if (paused) { return false; }
        } catch { return false; }
        try IStockToken(token).effectiveAt() returns (uint256 eff) {
            // Unreadable from MULTIPLIER_GUARD before a scheduled change until the feed
            // has published a price after it. A past change the feed has caught up with passes.
            if (eff != 0 && block.timestamp + MULTIPLIER_GUARD >= eff && priceAt <= eff) { return false; }
        } catch { return false; }
        return true;
    }

    /// @dev Matched pair: pool average, cross-checked against the market feed (times the rate).
    function _pairQuote(address base, address quote_, uint256 amount, bool reversed)
        private view returns (bool ok, uint256 out)
    {
        (ok, out) = reversed ? _twap(quote_, base, amount) : _twap(base, quote_, amount);
        if (!ok) { return (false, 0); }
        (bool okC, uint256 checkOut) = _pairCheck(base, quote_, amount, reversed);
        if (!okC || checkOut == 0 || !_within(out, checkOut, _pair[_key(base, quote_)].gapBps)) { return (false, 0); }
    }

    /// @dev What `amount` is worth by the pair's market feed (times its rate, if any).
    function _pairCheck(address base, address quote_, uint256 amount, bool reversed)
        private view returns (bool ok, uint256 checkOut)
    {
        PairSource memory s = _pair[_key(base, quote_)];
        uint256 px;                                              // base in quote, 1e18
        (ok, px) = _readFeed(s.check);
        if (!ok) { return (false, 0); }
        if (s.rate != address(0)) {
            (bool okR, uint256 r) = _readRate(s.rate, s.rateSelector);
            if (!okR) { return (false, 0); }
            px = Math.mulDiv(px, r, 1e18);
            if (px == 0) { return (false, 0); }
        }
        uint256 unitBase = 10 ** _decimals[base];
        uint256 unitQuote = 10 ** _decimals[quote_];
        checkOut = reversed
            ? Math.mulDiv(Math.mulDiv(amount, 1e18, px), unitBase, unitQuote)
            : Math.mulDiv(Math.mulDiv(amount, px, 1e18), unitQuote, unitBase);
        return (true, checkOut);
    }

    /// @dev Dollar route: amount x price(in) / price(out), decimals applied.
    function _usdQuote(address tokenIn, address tokenOut, uint256 amount) private view returns (bool ok, uint256 out) {
        (bool okIn, uint256 pIn) = _usdPrice(tokenIn);
        (bool okOut, uint256 pOut) = _usdPrice(tokenOut);
        if (!okIn || !okOut || pOut == 0) { return (false, 0); }
        out = Math.mulDiv(Math.mulDiv(amount, pIn, pOut), 10 ** _decimals[tokenOut], 10 ** _decimals[tokenIn]);
        return (true, out);
    }

    /// @dev A token's dollar price (1e18) with its market check, if it has one.
    function _usdPrice(address token) private view returns (bool ok, uint256 p) {
        if (!hasTokenSource[token]) { return (false, 0); }
        TokenSource memory s = _token[token];
        if (s.fixedOne) {
            p = 1e18;
        } else {
            uint256 at;
            (ok, p, at) = _readFeedAt(s.usd);
            if (!ok) { return (false, 0); }
            if (s.stockToken && !_stockTokenReadable(token, at)) { return (false, 0); }
        }
        if (s.checkToken == address(0)) { return (true, p); }

        // Market check: one whole token through its approved pool into the check token,
        // valued at the check token's own feed (which must be a feed, not another $1 rule).
        TokenSource memory c = _token[s.checkToken];
        if (!hasTokenSource[s.checkToken] || c.fixedOne) { return (false, 0); }
        (bool okC, uint256 pc) = _readFeed(c.usd);
        if (!okC) { return (false, 0); }
        (bool okT, uint256 oneInCheck) = _twap(token, s.checkToken, 10 ** _decimals[token]);
        if (!okT) { return (false, 0); }
        uint256 marketUsd = Math.mulDiv(oneInCheck, pc, 10 ** _decimals[s.checkToken]);
        if (marketUsd == 0 || !_within(p, marketUsd, s.checkGapBps)) { return (false, 0); }
        return (true, p);
    }
}
