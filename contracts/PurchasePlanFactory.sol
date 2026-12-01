// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "@openzeppelin/contracts/proxy/Clones.sol";
import "./OperatorControlled.sol";
import "./Timelocked.sol";
import "./PlanAssetSettings.sol";
import "./PurchasePlanVault.sol";
import "./InsurancePool.sol";
import "./interfaces/IERC20.sol";
import "./libraries/SafeTransfer.sol";

/**
 * @title PurchasePlanFactory  (NOT AUDITED — Purchase Plan build step 5)
 *
 *         Every timelocked change is approved by the hash of the exact call
 *         (keccak256 of the calldata), as on every other Covenza contract.
 * @notice Lender offers, and starting a plan against one.
 *
 *         Design: "Covenza Purchase Plan Design Sheet v1" and the decisions of
 *         1 December 2026:
 *           1. ONE ASSET PER OFFER, with the lender's own rate, smallest and
 *              largest loan, and total. Offers cannot be edited, only
 *              cancelled (one call cancels all), so the rate a buyer sees is
 *              the rate they get.
 *           2. RE-LENDING IS THE LENDER'S CHOICE, fixed when the offer is
 *              posted, off by default. Off: the total is the most the offer
 *              will ever lend. On: the total is the most it has lent out at
 *              once, and repaid principal frees room for the next plan. The
 *              lender's money stays in the lender's own wallet until a plan
 *              starts, under the approval the lender gave this factory.
 *           3. OFFERS LAST AT MOST 30 DAYS.
 *           4. A MAXIMUM RATE (20% a year at launch). Lowering it is
 *              instant; raising it waits on the timelock. An offer above the
 *              guard as it stands cannot be used.
 *           5. IDENTITY: buyers need the full check; lenders need sanctions
 *              screening. Tightening either is instant; loosening waits.
 *           6. THE RESERVE CHECK, across all assets: the reserve must hold the
 *              reserve limit on every plan started in the last 7 days
 *              (counted in whole days, so 7 to 8 days), including the new
 *              one. With the per-asset caps in PlanAssetSettings, this is the
 *              design sheet's two-layer protection.
 *
 *         Starting a plan is one transaction: checks, the buyer's down
 *         payment and protection fee, the lender's loan, the vault clone, its
 *         registration with the reserve, and the purchase. If any part
 *         fails, nothing happens.
 *
 *         THE FACTORY HOLDS NO MONEY between transactions, and no function
 *         lets the operator move anyone's money.
 */
contract PurchasePlanFactory is OperatorControlled, Timelocked {

    uint256 private constant BPS = 10000;

    /// @notice Longest an offer may stay open.
    uint256 public constant MAX_OFFER_LIFETIME = 30 days;
    /// @notice Highest the maximum-rate guard may ever be set: 50% a year.
    uint256 public constant MAX_APR_CEILING_BPS = 5000;
    /// @notice The reserve check looks back this many whole days.
    uint256 public constant RESERVE_WINDOW_DAYS = 7;

    PlanAssetSettings public immutable settings;
    address           public immutable vaultTemplate;
    InsurancePool     public immutable reserve;
    IPlanIdentity     public immutable identity;
    address           public immutable loanAsset;

    /// @notice Receives the protocol fee, if any. Changing it waits on the timelock.
    address public treasury;
    /// @notice The highest rate an offer may charge, a year.
    uint256 public maxAprBps;
    /// @notice Identity claims a buyer must hold to start a plan.
    uint256 public requiredBuyerClaims;
    /// @notice Identity claims a lender must hold when a plan starts.
    uint256 public requiredLenderClaims;

    // ------------------------------------------------------------------
    // Offers
    // ------------------------------------------------------------------

    struct Offer {
        address lender;
        address asset;
        uint256 aprBps;
        uint256 minLoan;
        uint256 maxLoan;
        uint256 total;       // see `relend`
        uint256 used;        // lent so far (re-lending off) or lent out now (on)
        uint256 expiry;
        uint256 nonce;       // the lender's nonce when posted; cancelAllOffers moves it
        bool    relend;
        bool    cancelled;
    }

    Offer[] internal _offers;
    mapping(address => uint256) public lenderNonce;

    // ------------------------------------------------------------------
    // Plans
    // ------------------------------------------------------------------

    struct PlanRecord {
        uint256 offerId;
        address asset;
        uint256 purchasePrice;
        bool    isPlan;
        bool    closed;
    }

    mapping(address => PlanRecord) public planOf;
    mapping(address => address[]) internal _plansByBuyer;
    mapping(address => address[]) internal _plansByLender;
    address[] internal _allPlans;

    /// @notice Purchase value of open plans, per asset (checked against the asset's cap).
    mapping(address => uint256) public openValue;

    /// @dev Reserve limits of plans started each day, in a ring of 8 days.
    struct DayBucket { uint256 day; uint256 amount; }
    DayBucket[8] internal _buckets;

    uint256 private _locked = 1;

    /// @dev An outside aggregator runs inside startPlan (the purchase), so
    ///      startPlan is locked against re-entry.
    modifier nonReentrant() {
        require(_locked == 1, "Re-entry");
        _locked = 2;
        _;
        _locked = 1;
    }

    // ------------------------------------------------------------------
    // Events
    // ------------------------------------------------------------------

    event OfferPosted(uint256 indexed id, address indexed lender, address indexed asset, uint256 aprBps,
        uint256 minLoan, uint256 maxLoan, uint256 total, uint256 expiry, bool relend);
    event OfferCancelled(uint256 indexed id, address indexed lender);
    event AllOffersCancelled(address indexed lender, uint256 newNonce);
    event PlanCreated(address indexed vault, uint256 indexed offerId, address indexed buyer, address lender,
        address asset, uint256 purchasePrice, uint256 downPayment, uint256 loan, uint256 protectionFee, uint256 aprBps);
    event OfferRoomRestored(uint256 indexed offerId, uint256 amount);
    event PlanClosed(address indexed vault);
    event MaxAprSet(uint256 previous, uint256 current, bool timelocked);
    event RequiredClaimsSet(uint256 buyerClaims, uint256 lenderClaims, bool timelocked);
    event TreasurySet(address previous, address current);

    // ------------------------------------------------------------------
    // Set-up
    // ------------------------------------------------------------------

    constructor(
        address _operator,
        uint256 _timelockDelay,
        address _settings,
        address _vaultTemplate,
        address _reserve,
        address _identity,
        address _treasury,
        uint256 _maxAprBps,
        uint256 _buyerClaims,
        uint256 _lenderClaims
    ) OperatorControlled(_operator) Timelocked(_timelockDelay) {
        require(_settings.code.length > 0, "Invalid settings");
        require(_vaultTemplate.code.length > 0, "Invalid vault template");
        require(_reserve.code.length > 0, "Invalid reserve");
        require(_identity.code.length > 0, "Invalid identity registry");
        require(_treasury != address(0), "Invalid treasury");
        require(_maxAprBps > 0 && _maxAprBps <= MAX_APR_CEILING_BPS, "Maximum rate must be 0.01% to 50%");
        require(_buyerClaims != 0, "Buyers must be checked");

        // The template must be wired to the same reserve and identity registry.
        require(address(PurchasePlanVault(_vaultTemplate).RESERVE()) == _reserve, "Template uses another reserve");
        require(address(PurchasePlanVault(_vaultTemplate).IDENTITY()) == _identity, "Template uses another identity registry");

        settings      = PlanAssetSettings(_settings);
        vaultTemplate = _vaultTemplate;
        reserve       = InsurancePool(_reserve);
        identity      = IPlanIdentity(_identity);
        loanAsset     = PlanAssetSettings(_settings).loanAsset();
        treasury      = _treasury;
        maxAprBps     = _maxAprBps;
        requiredBuyerClaims  = _buyerClaims;
        requiredLenderClaims = _lenderClaims;
    }

    // ------------------------------------------------------------------
    // Lenders
    // ------------------------------------------------------------------

    /**
     * @notice Posts an offer. The lender then approves this factory to draw
     *         up to `total` of the loan currency from their wallet.
     */
    function postOffer(
        address asset,
        uint256 aprBps,
        uint256 minLoan,
        uint256 maxLoan,
        uint256 total,
        uint256 validFor,
        bool relend
    ) external returns (uint256 id) {
        require(asset != address(0) && asset != loanAsset, "Invalid asset");
        require(aprBps > 0, "Rate must be set");
        require(aprBps <= maxAprBps, "Rate above the maximum");
        require(minLoan > 0, "Smallest loan must be set");
        require(maxLoan >= minLoan, "Largest loan below the smallest");
        require(total >= maxLoan, "Total below the largest loan");
        require(validFor > 0 && validFor <= MAX_OFFER_LIFETIME, "An offer lasts at most 30 days");

        id = _offers.length;
        _offers.push(Offer({
            lender: msg.sender, asset: asset, aprBps: aprBps, minLoan: minLoan, maxLoan: maxLoan,
            total: total, used: 0, expiry: block.timestamp + validFor, nonce: lenderNonce[msg.sender],
            relend: relend, cancelled: false
        }));
        emit OfferPosted(id, msg.sender, asset, aprBps, minLoan, maxLoan, total, block.timestamp + validFor, relend);
    }

    function cancelOffer(uint256 id) external {
        Offer storage o = _offers[id];
        require(o.lender == msg.sender, "Only the lender");
        o.cancelled = true;
        emit OfferCancelled(id, msg.sender);
    }

    /// @notice Cancels every offer the caller has posted, in one call.
    function cancelAllOffers() external {
        lenderNonce[msg.sender] += 1;
        emit AllOffersCancelled(msg.sender, lenderNonce[msg.sender]);
    }

    // ------------------------------------------------------------------
    // Buyers
    // ------------------------------------------------------------------

    /**
     * @notice Starts a Purchase Plan against an offer. The buyer approves this
     *         factory for the down payment plus the protection fee
     *         (quoteStart shows both).
     * @param offerId       The offer.
     * @param purchasePrice What the buyer is buying, in the loan currency.
     * @param route         The purchase route (target zero: the approved pool).
     * @param minAssetOut   The least of the asset the buyer accepts.
     */
    function startPlan(uint256 offerId, uint256 purchasePrice, Route calldata route, uint256 minAssetOut)
        external nonReentrant returns (address vault)
    {
        Offer storage o = _offers[offerId];
        require(isOfferLive(offerId), "Offer is not live");
        require(o.aprBps <= maxAprBps, "Offer's rate is above the maximum");
        require(msg.sender != o.lender, "Buyer cannot be the lender");
        require(identity.isEligible(msg.sender, requiredBuyerClaims), "Buyer has not passed the identity check");
        require(requiredLenderClaims == 0 || identity.isEligible(o.lender, requiredLenderClaims),
            "Lender has not passed the identity check");

        PlanAssetSettings.Snapshot memory t = settings.termsFor(o.asset);   // refuses a delisted asset
        (uint256 down, uint256 fee, uint256 loan) = _split(purchasePrice, t.asset);

        require(loan >= o.minLoan && loan <= o.maxLoan, "Loan outside the offer");
        require(loan <= o.total - o.used, "Offer has too little room");
        require(purchasePrice <= t.asset.maxPlanValue, "Above the largest plan");
        require(openValue[o.asset] + purchasePrice <= t.asset.openPlanCap, "Asset's cap reached");

        o.used += loan;
        openValue[o.asset] += purchasePrice;

        // The protection fee goes into the reserve before the reserve check,
        // so a plan's own fee counts towards its cover.
        SafeTransfer.safeTransferFrom(loanAsset, msg.sender, address(this), fee);
        SafeTransfer.safeApprove(loanAsset, address(reserve), fee);
        reserve.fund(loanAsset, fee);
        _recordAndCheckReserve((purchasePrice * t.asset.reserveLimitBps) / BPS);

        vault = Clones.clone(vaultTemplate);
        reserve.registerVault(vault);
        planOf[vault] = PlanRecord(offerId, o.asset, purchasePrice, true, false);
        _plansByBuyer[msg.sender].push(vault);
        _plansByLender[o.lender].push(vault);
        _allPlans.push(vault);

        SafeTransfer.safeTransferFrom(loanAsset, msg.sender, vault, down);
        SafeTransfer.safeTransferFrom(loanAsset, o.lender, vault, loan);

        PurchasePlanVault(vault).initialize(
            PurchasePlanVault.Parties({
                buyer: msg.sender, lender: o.lender, asset: o.asset, treasury: treasury,
                purchasePrice: purchasePrice, downPayment: down, aprBps: o.aprBps,
                buyerClaims: requiredBuyerClaims
            }),
            t, loanAsset, route, minAssetOut
        );
        emit PlanCreated(vault, offerId, msg.sender, o.lender, o.asset, purchasePrice, down, loan, fee, o.aprBps);
    }

    // ------------------------------------------------------------------
    // Notices from plans this factory created
    // ------------------------------------------------------------------

    /// @notice A plan repaid loan principal. Frees room on a re-lending offer.
    function onPrincipalRepaid(uint256 amount) external {
        PlanRecord storage p = planOf[msg.sender];
        require(p.isPlan, "Only plans this factory created");
        Offer storage o = _offers[p.offerId];
        if (!o.relend) { return; }
        uint256 freed = amount < o.used ? amount : o.used;
        o.used -= freed;
        emit OfferRoomRestored(p.offerId, freed);
    }

    /// @notice A plan closed. Frees its value from the asset's cap.
    function onClosed() external {
        PlanRecord storage p = planOf[msg.sender];
        require(p.isPlan, "Only plans this factory created");
        if (p.closed) { return; }
        p.closed = true;
        openValue[p.asset] -= p.purchasePrice;
        emit PlanClosed(msg.sender);
    }

    // ------------------------------------------------------------------
    // Operator settings
    // ------------------------------------------------------------------

    function queueAction(bytes32 _id) external onlyOperator { _queue(_id); }
    function cancelAction(bytes32 _id) external onlyOperator { _cancel(_id); }

    /// @notice Lowering the maximum rate is instant; raising it waits.
    function setMaxAprBps(uint256 newBps) external onlyOperator {
        require(newBps > 0 && newBps <= MAX_APR_CEILING_BPS, "Maximum rate must be 0.01% to 50%");
        bool raising = newBps > maxAprBps;
        if (raising) { _consumeIfDelayed(keccak256(msg.data)); }
        emit MaxAprSet(maxAprBps, newBps, raising);
        maxAprBps = newBps;
    }

    /// @notice Asking for more claims is instant; asking for fewer waits.
    function setRequiredClaims(uint256 buyerClaims, uint256 lenderClaims) external onlyOperator {
        require(buyerClaims != 0, "Buyers must be checked");
        bool tightening =
            (buyerClaims & requiredBuyerClaims) == requiredBuyerClaims &&
            (lenderClaims & requiredLenderClaims) == requiredLenderClaims;
        if (!tightening) { _consumeIfDelayed(keccak256(msg.data)); }
        requiredBuyerClaims  = buyerClaims;
        requiredLenderClaims = lenderClaims;
        emit RequiredClaimsSet(buyerClaims, lenderClaims, !tightening);
    }

    /// @notice A new treasury, for new plans only. Always waits.
    function setTreasury(address newTreasury) external onlyOperator {
        require(newTreasury != address(0), "Invalid treasury");
        _consumeIfDelayed(keccak256(msg.data));
        emit TreasurySet(treasury, newTreasury);
        treasury = newTreasury;
    }

    // ------------------------------------------------------------------
    // Views
    // ------------------------------------------------------------------

    function offer(uint256 id) external view returns (Offer memory) { return _offers[id]; }
    function totalOffers() external view returns (uint256) { return _offers.length; }
    function totalPlans() external view returns (uint256) { return _allPlans.length; }
    function plansByBuyer(address b) external view returns (address[] memory) { return _plansByBuyer[b]; }
    function plansByLender(address l) external view returns (address[] memory) { return _plansByLender[l]; }

    function isOfferLive(uint256 id) public view returns (bool) {
        Offer storage o = _offers[id];
        return !o.cancelled && o.nonce == lenderNonce[o.lender] && block.timestamp <= o.expiry;
    }

    /// @notice What the offer can still lend now (zero once it is not live).
    function offerRoom(uint256 id) external view returns (uint256) {
        Offer storage o = _offers[id];
        return isOfferLive(id) ? o.total - o.used : 0;
    }

    /// @notice What a buyer would pay to start a plan of this size in this asset.
    function quoteStart(address asset, uint256 purchasePrice)
        external view returns (uint256 downPayment, uint256 protectionFee, uint256 loan)
    {
        PlanAssetSettings.Snapshot memory t = settings.termsFor(asset);
        return _split(purchasePrice, t.asset);
    }

    /// @notice The reserve the check requires now: the reserve limits of
    ///         plans started in the last 7 whole days.
    function reserveRequired() public view returns (uint256 sum) {
        uint256 today = block.timestamp / 1 days;
        for (uint256 i = 0; i < _buckets.length; i++) {
            DayBucket storage b = _buckets[i];
            if (b.amount > 0 && b.day + RESERVE_WINDOW_DAYS >= today) { sum += b.amount; }
        }
    }

    // ------------------------------------------------------------------
    // Internal
    // ------------------------------------------------------------------

    /// @dev Down payment and fee are rounded up, so the buyer never pays
    ///      less than the asset's terms.
    function _split(uint256 price, PlanAssetSettings.AssetTerms memory a)
        internal pure returns (uint256 down, uint256 fee, uint256 loan)
    {
        require(price > 0, "Purchase price must be set");
        down = (price * a.downPaymentBps + BPS - 1) / BPS;
        fee  = (price * a.protectionFeeBps + BPS - 1) / BPS;
        loan = price - down;
    }

    /// @dev Adds the new plan's reserve limit to today's bucket, then checks
    ///      the reserve covers every plan started in the window.
    function _recordAndCheckReserve(uint256 limit) internal {
        uint256 today = block.timestamp / 1 days;
        DayBucket storage b = _buckets[today % _buckets.length];
        if (b.day != today) { b.day = today; b.amount = 0; }
        b.amount += limit;
        require(reserve.reserveOf(loanAsset) >= reserveRequired(), "Reserve too small for new plans");
    }
}
