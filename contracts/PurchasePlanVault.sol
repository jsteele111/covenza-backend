// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "./PlanAssetSettings.sol";
import "./InsurancePool.sol";
import "./interfaces/IERC20.sol";
import "./interfaces/IPriceRouter.sol";
import "./interfaces/ISwapExecutor.sol";
import "./libraries/SafeTransfer.sol";

/// @dev What the vault reads from the identity registry. isEligible is the
///      adapter interface; isVerified is KYCRegistry's "admitted and not
///      revoked" flag, which ignores expiry, so a lapsed attestation is not
///      treated as a revocation.
interface IPlanIdentity {
    function isEligible(address wallet, uint256 requiredClaims) external view returns (bool);
    function isVerified(address wallet) external view returns (bool);
}

/// @dev The notices the vault sends its factory (PurchasePlanFactory).
interface IPlanFactoryNotices {
    function onPrincipalRepaid(uint256 amount) external;
    function onClosed() external;
}

/// @dev What the vault reads from the shared AssetRegistry: the entry limit
///      for the day-0 purchase, and the sale tolerance after a default.
interface IEntryLimit {
    function maxEntryImpactBps() external view returns (uint256);
    function twapToleranceBps() external view returns (uint256);
}

/**
 * @title PurchasePlanVault  (NOT AUDITED — Purchase Plan build steps 2 to 5)
 * @notice One buyer's Purchase Plan: buys the asset on day 0 with the down
 *         payment and the loan together, holds it while the buyer pays weekly
 *         instalments, and delivers it when the plan is paid off.
 *
 *         Design: "Covenza Purchase Plan Design Sheet v1" and "Product Note
 *         v2". Decisions of 30 November 2026 for this step:
 *           1. Only the buyer may pay (identity and AML: payments come from
 *              the verified wallet).
 *           2. Each instalment is a fixed amount: one share of the loan plus
 *              a full period's interest on the balance, whenever it is paid.
 *              Only paying off the whole plan early saves interest.
 *           3. Paying within the grace period adds the flat late fee, and no
 *              extra interest.
 *           4. A payment a token refuses (a blocked lender, a cbBTC address
 *              blocked by its issuer) is held for its owner to claim; it never
 *              stops the plan.
 *
 *         STEP 3 (decisions of 30 November 2026): default and sale.
 *           1. Once an instalment is unpaid at the end of the grace period,
 *              anyone may call sell(): the plan defaults and the asset is sold
 *              in the same transaction. Interest stops at the end of the
 *              grace period; no late fee is charged on a default.
 *           2. The buyer or the lender may sell through an aggregator route
 *              of their choice, but it must pay at least what the approved
 *              pool would (simulated). Anyone else sells through the approved
 *              pool and earns the keeper bounty. Every sale must reach the
 *              reference price less the registry's tolerance; while the price
 *              cannot be read, the sale waits.
 *           3. Payment order: lender (balance and interest), keeper bounty,
 *              protocol fee, buyer. The bounty comes only from what is left
 *              after the lender.
 *           4. The reserve covers lost PRINCIPAL only, never interest, up to
 *              the asset's reserve limit (10% of the purchase price).
 *           5. Any surplus goes to the buyer (held for them if a token refuses
 *              it). The buyer never owes more: no recourse.
 *
 *         STEP 4 (decisions of 1 December 2026): the hard cases.
 *           1. CATCH-UP. After the grace period the buyer may still pay the
 *              overdue instalment (with the late fee), or pay off, until the
 *              asset is actually sold. A default is final only at the sale.
 *              While the price cannot be read (a stale feed, or the recovery
 *              period after a chain outage) nobody can sell, so the buyer is
 *              never put in default while the plan cannot be checked
 *              (scenario 11).
 *           2. PAYMENT IN THE ASSET. If no sale has happened by the plan's
 *              in-kind wait (7 days) after the grace period, the LENDER alone
 *              may take the asset it is owed instead of cash, valued at the
 *              reference price and rounded up in its favour; the buyer gets
 *              the rest. With no readable price, all of it goes to the lender
 *              while anything is owed. No reserve draw (scenario 10).
 *           3. REVOKED IDENTITY, by the partner's policy fixed at deployment:
 *              run to the end; or the lender alone may sell once the buyer's
 *              identity is REVOKED (not merely expired), with no bounty and
 *              interest to the day of sale; and under the holding policy the
 *              buyer's surplus is held until the buyer passes the identity
 *              check again. Nobody holds a power to release it (scenario 14).
 *           4. DELISTING leaves an open plan's terms untouched (scenario 16).
 *
 *         STEP 5: the vault tells its factory when loan principal is repaid
 *         (so a re-lending offer regains room) and when the plan closes (so
 *         the asset's cap is freed). A notice that fails is ignored: it can
 *         never block a buyer's payment, and a missed notice only leaves the
 *         factory's limits tighter than they need be, never looser.
 *
 *         THE BUYER CANNOT TRADE THE ASSET. There is no swap function during
 *         the plan. The asset leaves the vault only by delivery to the buyer,
 *         or by the sale after a default.
 *
 *         Each plan is a minimal-proxy clone of one template. The price
 *         module, swap module and registry are fixed into the template's
 *         code, so no clone can be repointed.
 */
contract PurchasePlanVault {

    // ------------------------------------------------------------------
    // Fixed into the template (shared by every clone)
    // ------------------------------------------------------------------

    IPriceRouter  public immutable PRICE_ROUTER;
    ISwapExecutor public immutable SWAP_EXECUTOR;
    IEntryLimit   public immutable REGISTRY;
    /// @notice The Purchase Plan's own protection reserve.
    InsurancePool public immutable RESERVE;
    /// @notice The shared identity registry: eligibility, and revocation.
    IPlanIdentity public immutable IDENTITY;

    uint256 private constant YEAR = 365 days;
    uint256 private constant BPS  = 10000;

    // ------------------------------------------------------------------
    // The plan
    // ------------------------------------------------------------------

    enum State { None, Active, PaidOff, Sold, PaidInKind }

    /// @notice Who and what, set by the factory at the start.
    struct Parties {
        address buyer;
        address lender;
        address asset;          // the asset bought (cbBTC, WETH)
        address treasury;       // receives the protocol fee, if any
        uint256 purchasePrice;  // down payment + loan, in the loan currency
        uint256 downPayment;
        uint256 aprBps;         // annual interest rate on the balance
        uint256 buyerClaims;    // identity claims the buyer was admitted with
    }

    address public factory;
    State   public state;

    address public buyer;
    address public lender;
    address public loanAsset;
    address public asset;
    address public treasury;

    uint256 public purchasePrice;
    uint256 public downPayment;
    uint256 public loan;
    uint256 public aprBps;
    uint256 public startedAt;
    uint256 public buyerClaims;

    /// @notice A buyer's surplus held under the holding policy until the
    ///         buyer passes the identity check again.
    uint256 public heldForIdentity;

    /// @notice Terms copied from PlanAssetSettings on day 0, never re-read.
    PlanAssetSettings.Snapshot internal _terms;

    /// @notice How much of the asset the vault bought, measured by balance
    ///         change. Only this amount is ever delivered or sold.
    uint256 public assetHeld;

    /// @notice Loan still owed.
    uint256 public balance;
    /// @notice Instalments paid so far.
    uint8   public instalmentsPaid;

    // Running totals, for the lens and the record.
    uint256 public interestPaid;
    uint256 public lateFeesPaid;
    uint256 public protocolFeesPaid;

    /// @notice The outcome of a sale after default, for the lens and the record.
    struct SaleOutcome {
        uint256 soldFor;          // what the asset fetched, in the loan currency
        uint256 owedToLender;     // balance plus interest to the end of the grace period
        uint256 lenderFromSale;   // paid to the lender from the sale itself
        uint256 reserveDrawn;     // paid by the reserve (including any it holds for the lender)
        uint256 bounty;           // paid to the keeper
        uint256 protocolFee;      // share of the interest received, to the treasury
        uint256 buyerReceived;    // surplus to the buyer
        address soldBy;
        address via;              // route target; zero is the approved pool
    }
    SaleOutcome public sale;

    /// @notice Payments a token refused, held for their owner: token => owner => amount.
    mapping(address => mapping(address => uint256)) public owed;

    uint256 private _locked;

    // ------------------------------------------------------------------
    // Events
    // ------------------------------------------------------------------

    event PlanStarted(address indexed buyer, address indexed lender, address indexed asset,
        uint256 purchasePrice, uint256 downPayment, uint256 loan, uint256 assetBought, uint256 aprBps);
    event RouteUsed(address indexed via);
    event InstalmentPaid(uint8 indexed number, uint256 principalPart, uint256 interest, uint256 lateFee, uint256 protocolFee);
    event PaidOffEarly(uint256 principalPart, uint256 interest, uint256 lateFee, uint256 protocolFee);
    event Delivered(address indexed buyer, uint256 amount);
    event PaymentDeferred(address indexed token, address indexed to, uint256 amount);
    event Claimed(address indexed token, address indexed to, uint256 amount);
    event Defaulted(uint8 indexed instalment, uint256 graceEnded);
    event SoldAfterDefault(address indexed soldBy, address indexed via, uint256 soldFor, uint256 toLender,
        uint256 reserveDrawn, uint256 bounty, uint256 protocolFee, uint256 toBuyer);
    event SoldOnRevocation(address indexed buyer);
    event PaidInKind(uint256 owedToLender, uint256 assetToLender, uint256 assetToBuyer, bool priced);
    event SurplusHeldForIdentity(uint256 amount);
    event HeldSurplusReleased(uint256 amount);

    /// @dev Carries a simulated sale's output out of a call that always reverts.
    error ExitQuote(uint256 amountOut);

    // ------------------------------------------------------------------
    // Template
    // ------------------------------------------------------------------

    /// @dev A clone's storage starts at zero (its constructor never runs), so
    ///      zero counts as unlocked, as 1 does after the first call.
    modifier nonReentrant() {
        require(_locked != 2, "Re-entry");
        _locked = 2;
        _;
        _locked = 1;
    }

    modifier onlyBuyer() {
        require(msg.sender == buyer, "Only the buyer");
        _;
    }

    /// @dev Locks the template: it gets a non-zero factory, so it can never
    ///      be initialised. Clones start with factory == address(0).
    constructor(address _priceRouter, address _swapExecutor, address _registry, address _reserve, address _identity) {
        require(_priceRouter != address(0) && _priceRouter.code.length > 0,   "Invalid price router");
        require(_swapExecutor != address(0) && _swapExecutor.code.length > 0, "Invalid swap executor");
        require(_registry != address(0) && _registry.code.length > 0,         "Invalid registry");
        require(_reserve != address(0) && _reserve.code.length > 0,           "Invalid reserve");
        RESERVE       = InsurancePool(_reserve);
        require(_identity != address(0) && _identity.code.length > 0,         "Invalid identity registry");
        IDENTITY      = IPlanIdentity(_identity);
        PRICE_ROUTER  = IPriceRouter(_priceRouter);
        SWAP_EXECUTOR = ISwapExecutor(_swapExecutor);
        REGISTRY      = IEntryLimit(_registry);
        factory = address(this);
    }

    // ------------------------------------------------------------------
    // Day 0
    // ------------------------------------------------------------------

    /**
     * @notice Starts the plan and buys the asset. Callable once, by the
     *         factory, in the same transaction as the clone.
     * @dev    The factory sends the down payment and the loan here first. The
     *         whole purchase price is spent on the asset; if the route
     *         delivers less than the buyer's minimum, or falls too far below
     *         the reference price, the whole start is undone.
     * @param p        The parties and amounts.
     * @param t        The terms, from PlanAssetSettings.termsFor(asset).
     * @param _loanAsset The loan currency (PlanAssetSettings.loanAsset()).
     * @param route    The purchase route: target zero for the approved pool,
     *                 or an approved aggregator.
     * @param minAssetOut The least the buyer will accept, in the asset.
     */
    function initialize(
        Parties calldata p,
        PlanAssetSettings.Snapshot calldata t,
        address _loanAsset,
        Route calldata route,
        uint256 minAssetOut
    ) external nonReentrant {
        require(factory == address(0), "Already initialised");
        require(p.buyer != address(0) && p.lender != address(0), "Invalid parties");
        require(p.buyer != p.lender, "Buyer cannot be the lender");
        require(p.asset != address(0) && _loanAsset != address(0) && p.asset != _loanAsset, "Invalid assets");
        require(p.aprBps > 0, "Interest rate must be set");
        require(t.instalmentCount > 0 && t.instalmentInterval > 0, "Invalid schedule");
        require(t.asset.listed, "Asset is not listed");
        require(p.downPayment < p.purchasePrice, "Down payment must leave a loan");
        // Defence in depth: the factory works the down payment out; check it.
        require(
            p.downPayment * BPS >= p.purchasePrice * t.asset.downPaymentBps,
            "Down payment below the asset's minimum"
        );
        require(t.plan.protocolFeeBps == 0 || p.treasury != address(0), "Protocol fee needs a treasury");
        require(minAssetOut > 0, "Minimum must be greater than zero");

        factory       = msg.sender;
        buyer         = p.buyer;
        lender        = p.lender;
        asset         = p.asset;
        loanAsset     = _loanAsset;
        treasury      = p.treasury;
        purchasePrice = p.purchasePrice;
        downPayment   = p.downPayment;
        loan          = p.purchasePrice - p.downPayment;
        balance       = loan;
        aprBps        = p.aprBps;
        buyerClaims   = p.buyerClaims;
        _terms        = t;
        startedAt     = block.timestamp;
        state         = State.Active;

        uint256 bought = _purchase(route, minAssetOut);
        emit PlanStarted(p.buyer, p.lender, p.asset, p.purchasePrice, p.downPayment, loan, bought, p.aprBps);
    }

    // ------------------------------------------------------------------
    // Paying
    // ------------------------------------------------------------------

    /**
     * @notice Pays the next instalment. The buyer approves exactly the amount
     *         nextInstalment() shows. Paying before the due date costs the
     *         same; paying after the due date adds the late fee. After the
     *         grace period the plan is in default, but the buyer may still
     *         catch up this way until the asset is sold.
     */
    function payInstalment() external onlyBuyer nonReentrant {
        require(state == State.Active, "Plan is not active");
        (uint8 number, uint256 principalPart, uint256 interest, uint256 lateFee, , ) = nextInstalment();

        instalmentsPaid = number;
        balance -= principalPart;

        uint256 fee = _collectAndPay(principalPart, interest, lateFee);
        emit InstalmentPaid(number, principalPart, interest, lateFee, fee);

        if (balance == 0) { _deliver(); }
    }

    /**
     * @notice Pays off the whole plan now: the balance, plus interest from
     *         the end of the last period paid to today, plus the late fee if
     *         an instalment is overdue. Then the asset is delivered. Open
     *         until the asset is sold, even after the grace period.
     */
    function payOff() external onlyBuyer nonReentrant {
        require(state == State.Active, "Plan is not active");
        (uint256 principalPart, uint256 interest, uint256 lateFee) = payOffAmount();

        instalmentsPaid = _terms.instalmentCount;
        balance = 0;

        uint256 fee = _collectAndPay(principalPart, interest, lateFee);
        emit PaidOffEarly(principalPart, interest, lateFee, fee);
        _deliver();
    }

    // ------------------------------------------------------------------
    // Default and sale
    // ------------------------------------------------------------------

    /**
     * @notice Sells the asset after a default and pays everyone in order.
     *         Callable by anyone once an instalment is unpaid at the end of
     *         the grace period; the plan defaults in the same transaction.
     * @param route   Zero target for the approved pool. Only the buyer or the
     *                lender may name an aggregator, and it must pay at least
     *                what the approved pool would.
     * @param minOut  The least the caller accepts. The reference price less
     *                the registry's tolerance applies whatever is asked.
     */
    function sell(Route calldata route, uint256 minOut) external nonReentrant {
        require(state == State.Active, "Plan is not active");
        uint8 missed = instalmentsPaid + 1;
        uint256 graceEnd = dueDate(missed) + _terms.plan.gracePeriod;
        require(block.timestamp > graceEnd, "Not in default");

        bool party = msg.sender == buyer || msg.sender == lender;
        require(party || route.target == address(0), "Only the buyer or lender may choose a route");

        emit Defaulted(missed, graceEnd);
        uint256 soldFor = _sellAsset(route, minOut);

        // Interest runs to the end of the grace period, never beyond.
        uint256 owedTotal = balance + _interest(balance, graceEnd - dueDate(instalmentsPaid));
        _settle(soldFor, owedTotal, party ? 0 : _bounty(graceEnd), route.target, false);
    }

    /**
     * @notice Sells the asset because the buyer's identity has been revoked,
     *         where the partner's policy says so. The lender alone may call
     *         it; no bounty; interest runs to today (or to the end of an
     *         overdue grace period, if earlier). Under the holding policy the
     *         buyer's surplus is held until the buyer passes the check again.
     */
    function sellOnRevocation(Route calldata route, uint256 minOut) external nonReentrant {
        require(state == State.Active, "Plan is not active");
        require(_terms.revokedPolicy != PlanAssetSettings.RevokedPolicy.RunToEnd, "Policy is to run to the end");
        require(msg.sender == lender, "Only the lender");
        require(isRevoked(), "Buyer's identity is not revoked");

        emit SoldOnRevocation(buyer);
        uint256 soldFor = _sellAsset(route, minOut);

        uint256 paidThrough = dueDate(instalmentsPaid);
        uint256 until = block.timestamp;
        uint256 graceEnd = dueDate(instalmentsPaid + 1) + _terms.plan.gracePeriod;
        if (until > graceEnd) { until = graceEnd; }
        uint256 owedTotal = balance + (until > paidThrough ? _interest(balance, until - paidThrough) : 0);
        _settle(soldFor, owedTotal, 0, route.target,
            _terms.revokedPolicy == PlanAssetSettings.RevokedPolicy.DefaultHoldSurplus);
    }

    /// @notice Releases a surplus held under the holding policy, to the buyer,
    ///         once the buyer passes the identity check again.
    function claimHeldSurplus() external onlyBuyer nonReentrant {
        uint256 amount = heldForIdentity;
        require(amount > 0, "Nothing held");
        require(IDENTITY.isEligible(buyer, buyerClaims), "Buyer must pass the identity check again");
        heldForIdentity = 0;
        SafeTransfer.safeTransfer(loanAsset, buyer, amount);
        emit HeldSurplusReleased(amount);
    }

    /**
     * @notice Pays the lender in the asset when no sale has happened by the
     *         in-kind wait after the grace period. The lender alone may call
     *         it. The lender takes what it is owed, valued at the reference
     *         price and rounded up; the buyer gets the rest. With no readable
     *         price, all of it goes to the lender. No reserve draw.
     */
    function takeInKind() external nonReentrant {
        require(state == State.Active, "Plan is not active");
        require(msg.sender == lender, "Only the lender");
        uint256 graceEnd = dueDate(instalmentsPaid + 1) + _terms.plan.gracePeriod;
        require(block.timestamp >= graceEnd + _terms.plan.inKindWait, "Payment in the asset is not open yet");

        uint256 owedTotal = balance + _interest(balance, graceEnd - dueDate(instalmentsPaid));
        uint256 held = assetHeld;
        uint256 toLender = held;
        (bool priced, uint256 value) = PRICE_ROUTER.quote(asset, loanAsset, held);
        if (priced && value > owedTotal) {
            toLender = (owedTotal * held + value - 1) / value;   // rounded up, in the lender's favour
        }
        uint256 toBuyer = held - toLender;

        uint256 principalClosed = balance;
        assetHeld = 0;
        balance = 0;
        state = State.PaidInKind;
        emit PaidInKind(owedTotal, toLender, toBuyer, priced);
        _notifyRepaid(principalClosed);
        _notifyClosed();
        _pay(asset, lender, toLender);
        _pay(asset, buyer, toBuyer);
    }

    /// @notice Internal use only: sells through `route` and reverts with the
    ///         output, so nothing persists. External only because try/catch
    ///         needs an external call.
    function simulateSale(uint256 amount, Route calldata route) external {
        require(msg.sender == address(this), "Only the vault itself");
        // An outside contract runs inside this call. Its revert data must never
        // reach _simulateSale, or it could forge a quote: every failure becomes
        // ExitQuote(0), and only the vault's own measurement reports a result.
        uint256 before = IERC20(loanAsset).balanceOf(address(this));
        uint256 heldBefore = IERC20(asset).balanceOf(address(this));
        SafeTransfer.safeTransfer(asset, address(SWAP_EXECUTOR), amount);
        try SWAP_EXECUTOR.execute(asset, loanAsset, amount, route) {} catch { revert ExitQuote(0); }
        if (heldBefore - IERC20(asset).balanceOf(address(this)) != amount) { revert ExitQuote(0); }
        revert ExitQuote(IERC20(loanAsset).balanceOf(address(this)) - before);
    }

    /// @notice The keeper bounty if a keeper sold now (zero before default).
    function bountyNow() external view returns (uint256) {
        if (state != State.Active) { return 0; }
        uint256 graceEnd = dueDate(instalmentsPaid + 1) + _terms.plan.gracePeriod;
        return block.timestamp > graceEnd ? _bounty(graceEnd) : 0;
    }

    /// @notice Collects a payment that a token refused to deliver earlier.
    function claim(address token) external nonReentrant {
        uint256 amount = owed[token][msg.sender];
        require(amount > 0, "Nothing owed");
        owed[token][msg.sender] = 0;
        SafeTransfer.safeTransfer(token, msg.sender, amount);
        emit Claimed(token, msg.sender, amount);
    }

    // ------------------------------------------------------------------
    // Views
    // ------------------------------------------------------------------

    /// @notice Due date of instalment `number` (1-based).
    function dueDate(uint8 number) public view returns (uint256) {
        return startedAt + uint256(number) * _terms.instalmentInterval;
    }

    /**
     * @notice The next instalment and what it costs if paid now.
     * @return number        Which instalment (1-based).
     * @return principalPart Share of the loan repaid.
     * @return interest      A full period's interest on the balance.
     * @return lateFee       The late fee, if paid now after the due date.
     * @return total         What the buyer pays now.
     * @return due           Its due date.
     */
    function nextInstalment() public view returns (
        uint8 number, uint256 principalPart, uint256 interest, uint256 lateFee, uint256 total, uint256 due
    ) {
        require(state == State.Active, "Plan is not active");
        number = instalmentsPaid + 1;
        due = dueDate(number);

        principalPart = number == _terms.instalmentCount ? balance : loan / _terms.instalmentCount;
        interest = _interest(balance, _terms.instalmentInterval);
        lateFee = block.timestamp > due ? _terms.plan.lateFee : 0;
        total = principalPart + interest + lateFee;
    }

    /// @notice What paying off the whole plan costs now.
    function payOffAmount() public view returns (uint256 principalPart, uint256 interest, uint256 lateFee) {
        require(state == State.Active, "Plan is not active");
        uint256 due = dueDate(instalmentsPaid + 1);

        principalPart = balance;
        uint256 paidThrough = dueDate(instalmentsPaid); // start of the current period
        interest = block.timestamp > paidThrough ? _interest(balance, block.timestamp - paidThrough) : 0;
        lateFee = block.timestamp > due ? _terms.plan.lateFee : 0;
    }

    /// @notice Whether the buyer's identity has been revoked (not merely
    ///         expired). Reverts if the registry cannot say, so a revocation
    ///         sale is never made on a registry that cannot tell the two apart.
    function isRevoked() public view returns (bool) {
        return !IDENTITY.isVerified(buyer);
    }

    /// @notice When the lender may first take payment in the asset, if the
    ///         next instalment stays unpaid.
    function inKindOpensAt() external view returns (uint256) {
        return dueDate(instalmentsPaid + 1) + _terms.plan.gracePeriod + _terms.plan.inKindWait;
    }

    /// @notice The terms this plan copied on day 0.
    function terms() external view returns (PlanAssetSettings.Snapshot memory) { return _terms; }

    // ------------------------------------------------------------------
    // Internal
    // ------------------------------------------------------------------

    /// @dev Spends the whole purchase price on the asset through `route`,
    ///      measuring what arrives. Refuses an unreadable price, a token with
    ///      no approved pool, a short fill, less than the buyer's minimum, or
    ///      execution beyond the registry's entry limit.
    function _purchase(Route calldata route, uint256 minAssetOut) internal returns (uint256 bought) {
        address cash = loanAsset;
        address held = asset;
        uint256 price = purchasePrice;

        require(IERC20(cash).balanceOf(address(this)) >= price, "Purchase price not received");
        require(SWAP_EXECUTOR.hasFallback(held, cash), "No approved pool for this asset");

        // Reference amount at the price module's price; refuses if unreadable.
        (bool ok, uint256 refOut) = PRICE_ROUTER.quote(cash, held, price);
        require(ok && refOut > 0, "Price unavailable");

        uint256 assetBefore = IERC20(held).balanceOf(address(this));
        uint256 cashBefore  = IERC20(cash).balanceOf(address(this));
        SafeTransfer.safeTransfer(cash, address(SWAP_EXECUTOR), price);
        SWAP_EXECUTOR.execute(cash, held, price, route);
        emit RouteUsed(route.target);

        bought = IERC20(held).balanceOf(address(this)) - assetBefore;
        require(cashBefore - IERC20(cash).balanceOf(address(this)) == price, "Purchase did not spend the full price");
        require(bought >= minAssetOut, "Received less than minimum");
        uint256 maxImpactBps = REGISTRY.maxEntryImpactBps();
        require(bought >= (refOut * (BPS - maxImpactBps)) / BPS, "Execution too far below the reference price");

        assetHeld = bought;
    }

    /// @dev Sells all the asset held. Refuses an unreadable price, a sale
    ///      below the reference price less tolerance, a partial fill, and a
    ///      party's route that pays less than the approved pool would.
    function _sellAsset(Route calldata route, uint256 minOut) internal returns (uint256 soldFor) {
        uint256 amount = assetHeld;
        (bool ok, uint256 ref) = PRICE_ROUTER.quote(asset, loanAsset, amount);
        require(ok && ref > 0, "Price unavailable");
        uint256 floor = (ref * (BPS - REGISTRY.twapToleranceBps())) / BPS;
        if (minOut > floor) { floor = minOut; }
        if (route.target != address(0)) {
            uint256 viaPool = _simulateSale(amount, Route(address(0), ""));
            if (viaPool > floor) { floor = viaPool; }
        }

        uint256 cashBefore = IERC20(loanAsset).balanceOf(address(this));
        uint256 heldBefore = IERC20(asset).balanceOf(address(this));
        SafeTransfer.safeTransfer(asset, address(SWAP_EXECUTOR), amount);
        SWAP_EXECUTOR.execute(asset, loanAsset, amount, route);
        emit RouteUsed(route.target);

        require(heldBefore - IERC20(asset).balanceOf(address(this)) == amount, "Sale did not sell the whole holding");
        soldFor = IERC20(loanAsset).balanceOf(address(this)) - cashBefore;
        require(soldFor >= floor, "Sale below the minimum price");
        assetHeld = 0;
    }

    function _simulateSale(uint256 amount, Route memory route) internal returns (uint256 out) {
        try this.simulateSale(amount, route) {
            revert("Sale simulation did not revert");
        } catch (bytes memory reason) {
            if (reason.length == 36 && bytes4(reason) == ExitQuote.selector) {
                assembly { out := mload(add(reason, 36)) }
            }
        }
    }

    /// @dev Pays out a sale: lender, keeper bounty, protocol fee, buyer.
    ///      Proceeds repay principal first, then interest; the reserve covers
    ///      a principal shortfall up to the asset's limit, never interest.
    function _settle(uint256 soldFor, uint256 owedTotal, uint256 bountyDue, address via, bool holdSurplus) internal {
        uint256 principalOwed = balance;
        uint256 fromSale = soldFor < owedTotal ? soldFor : owedTotal;
        uint256 rest = soldFor - fromSale;

        uint256 drawn;
        uint256 drawnPaid;
        if (soldFor < principalOwed) {
            uint256 shortfall = principalOwed - soldFor;
            uint256 limit = (purchasePrice * _terms.asset.reserveLimitBps) / BPS;
            if (shortfall > limit) { shortfall = limit; }
            uint256 deferred;
            (drawnPaid, deferred) = RESERVE.draw(loanAsset, shortfall, purchasePrice, lender);
            drawn = drawnPaid + deferred;   // a deferred draw is held by the reserve for the lender
        }

        uint256 bounty = bountyDue < rest ? bountyDue : rest;
        rest -= bounty;

        // The protocol fee is its share of the interest the lender receives
        // from the sale, as on every instalment.
        uint256 interestReceived = fromSale > principalOwed ? fromSale - principalOwed : 0;
        uint256 fee = (interestReceived * _terms.plan.protocolFeeBps) / BPS;

        balance = 0;
        state = State.Sold;
        _notifyRepaid(principalOwed);
        _notifyClosed();
        interestPaid += interestReceived;
        protocolFeesPaid += fee;
        sale = SaleOutcome(soldFor, owedTotal, fromSale, drawn, bounty, fee, rest, msg.sender, via);

        _pay(loanAsset, lender, fromSale + drawnPaid - fee);
        _pay(loanAsset, treasury, fee);
        _pay(loanAsset, msg.sender, bounty);
        if (holdSurplus) {
            heldForIdentity = rest;
            if (rest > 0) { emit SurplusHeldForIdentity(rest); }
        } else {
            _pay(loanAsset, buyer, rest);
        }
        emit SoldAfterDefault(msg.sender, via, soldFor, fromSale + drawn - fee, drawn, bounty, fee, rest);
    }

    /// @dev Grows from the end of the grace period at the plan's hourly rate,
    ///      up to its cap, as a share of the purchase price.
    function _bounty(uint256 graceEnd) internal view returns (uint256) {
        uint256 bps = ((block.timestamp - graceEnd) * _terms.plan.bountyRatePerHourBps) / 1 hours;
        if (bps > _terms.plan.bountyCapBps) { bps = _terms.plan.bountyCapBps; }
        return (purchasePrice * bps) / BPS;
    }

    function _interest(uint256 onBalance, uint256 seconds_) internal view returns (uint256) {
        return (onBalance * aprBps * seconds_) / (BPS * YEAR);
    }

    /// @dev Takes the payment from the buyer into the vault, then pays the
    ///      lender (and the treasury its share of interest, if any). A refused
    ///      payment is held for its owner, so the buyer is never blocked.
    function _collectAndPay(uint256 principalPart, uint256 interest, uint256 lateFee)
        internal returns (uint256 fee)
    {
        uint256 total = principalPart + interest + lateFee;
        uint256 before = IERC20(loanAsset).balanceOf(address(this));
        SafeTransfer.safeTransferFrom(loanAsset, buyer, address(this), total);
        require(IERC20(loanAsset).balanceOf(address(this)) - before == total, "Payment short");

        fee = (interest * _terms.plan.protocolFeeBps) / BPS;
        interestPaid     += interest;
        lateFeesPaid     += lateFee;
        protocolFeesPaid += fee;
        _notifyRepaid(principalPart);

        _pay(loanAsset, lender, total - fee);
        _pay(loanAsset, treasury, fee);
    }

    function _deliver() internal {
        state = State.PaidOff;
        _notifyClosed();
        uint256 amount = assetHeld;
        assetHeld = 0;
        _pay(asset, buyer, amount);
        emit Delivered(buyer, amount);
    }

    /// @dev Notices to the factory. A failure is ignored (see STEP 5 above).
    function _notifyRepaid(uint256 amount) internal {
        if (amount == 0) { return; }
        try IPlanFactoryNotices(factory).onPrincipalRepaid(amount) {} catch {}
    }

    function _notifyClosed() internal {
        try IPlanFactoryNotices(factory).onClosed() {} catch {}
    }

    function _pay(address token, address to, uint256 amount) internal {
        if (amount == 0) { return; }
        if (!SafeTransfer.trySafeTransfer(token, to, amount)) {
            owed[token][to] += amount;
            emit PaymentDeferred(token, to, amount);
        }
    }
}
