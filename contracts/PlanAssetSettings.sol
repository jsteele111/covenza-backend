// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "./OperatorControlled.sol";
import "./Timelocked.sol";
import "./interfaces/IPriceRouter.sol";

/// @dev What the settings read from the shared AssetRegistry: whether the
///      asset has an approved fallback pool against the loan currency.
interface IPoolApprovals {
    function poolFeeTier(address tokenA, address tokenB) external view returns (uint24);
}

/// @dev Minimal ERC20 read, for the loan currency's decimals.
interface IDecimals {
    function decimals() external view returns (uint8);
}

/**
 * @title PlanAssetSettings  (NOT AUDITED — Purchase Plan build step 1)
 * @notice The settings for the Covenza Purchase Plan: one set of terms per
 *         listed asset, and one set of plan-wide terms.
 *
 *         Design: "Covenza Purchase Plan Design Sheet v1" (29 November 2026)
 *         and "Covenza Purchase Plan Product Note v2", sections 5 and 6.
 *
 * WHAT IS FIXED AT DEPLOYMENT (immutable; a change means a new deployment):
 *   - the loan currency (USDC on Ethereum, USDG on Robinhood Chain);
 *   - the schedule: number of instalments and the days between them
 *     (3 instalments, 7 days apart, decided 29 November 2026);
 *   - the policy when a buyer's identity is revoked mid-plan, chosen once by
 *     the partner;
 *   - the shared AssetRegistry and price module the listing checks read.
 *
 * THE RULE FOR CHANGES (design sheet, section 2):
 *   Changes that make the product safer apply at once. Changes that loosen
 *   wait on the timelock, and the queued approval binds the exact new terms.
 *   - Per asset, instant: raising the down payment or protection fee;
 *     lowering the largest plan or the cap on open plans; delisting.
 *   - Per asset, timelocked: listing; lowering the down payment or
 *     protection fee; raising the largest plan or the cap; any change to the
 *     reserve limit (either direction moves risk between lender and reserve).
 *   - Plan-wide, instant: lowering the protocol fee.
 *   - Plan-wide, timelocked: everything else (grace period, late fee, wait
 *     before in-kind payment, keeper bounty, raising the protocol fee). These
 *     are terms buyers agree to, so both directions wait.
 *
 *   OPEN PLANS ARE NEVER CHANGED. Each plan's vault copies its terms on day 0
 *   (termsFor); nothing here reaches a plan already started.
 *
 * SETTINGS ARE HELD by the operator (a 2-of-3 Safe in production). The
 * operator has no power over money: this contract holds none.
 */
contract PlanAssetSettings is OperatorControlled, Timelocked {

    // ------------------------------------------------------------------
    // Limits that no setting may cross (listing standard, note section 6)
    // ------------------------------------------------------------------

    /// @notice Lowest down payment any asset may have: 15% (criterion 9).
    uint16 public constant MIN_DOWN_PAYMENT_BPS = 1500;
    /// @notice Highest down payment: above this the plan is hardly a loan.
    uint16 public constant MAX_DOWN_PAYMENT_BPS = 9000;
    /// @notice Highest protection fee: 5% of the purchase price.
    uint16 public constant MAX_PROTECTION_FEE_BPS = 500;
    /// @notice Highest reserve limit: 20% of the purchase price.
    uint16 public constant MAX_RESERVE_LIMIT_BPS = 2000;
    /// @notice Highest protocol fee: half of the interest.
    uint16 public constant MAX_PROTOCOL_FEE_BPS = 5000;
    /// @notice Highest keeper bounty cap: 2% of the purchase price.
    uint16 public constant MAX_BOUNTY_CAP_BPS = 200;
    /// @notice Grace period bounds.
    uint32 public constant MIN_GRACE = 1 days;
    uint32 public constant MAX_GRACE = 7 days;
    /// @notice Bounds on the wait before a stuck sale may be paid in the asset.
    uint32 public constant MIN_IN_KIND_WAIT = 1 days;
    uint32 public constant MAX_IN_KIND_WAIT = 30 days;
    /// @notice Highest late fee, in whole units of the loan currency ($100).
    uint256 public constant MAX_LATE_FEE_UNITS = 100;

    // ------------------------------------------------------------------
    // Fixed at deployment
    // ------------------------------------------------------------------

    /// @notice What happens when a buyer's identity check is revoked mid-plan.
    enum RevokedPolicy {
        RunToEnd,            // nothing happens; the plan runs to its end
        DefaultPaySurplus,   // the plan defaults and sells; any surplus goes to the buyer
        DefaultHoldSurplus   // as above, but the surplus is held for the buyer (where the law requires)
    }

    address public immutable loanAsset;
    uint8   public immutable instalmentCount;
    uint32  public immutable instalmentInterval;
    RevokedPolicy public immutable revokedPolicy;
    IPoolApprovals public immutable assetRegistry;
    IPriceRouter   public immutable priceRouter;

    // ------------------------------------------------------------------
    // Terms
    // ------------------------------------------------------------------

    /// @notice Terms for one asset. Amounts are in the loan currency's units.
    struct AssetTerms {
        bool    listed;
        uint16  downPaymentBps;     // share of the purchase price the buyer pays on day 0
        uint16  protectionFeeBps;   // of the purchase price, paid on day 0 into the reserve
        uint16  reserveLimitBps;    // most the reserve pays on one plan, of the purchase price
        uint256 maxPlanValue;       // largest purchase price for one plan
        uint256 openPlanCap;        // most purchase value open at once in this asset
    }

    /// @notice Terms that apply to every plan.
    struct PlanTerms {
        uint32  gracePeriod;            // after a missed due date, before default
        uint256 lateFee;                // flat fee for paying within the grace period
        uint32  inKindWait;             // how long a sale may be stuck before the lender may take the asset
        uint16  bountyRatePerHourBps;   // keeper bounty growth, of the purchase price, per hour after grace
        uint16  bountyCapBps;           // keeper bounty cap, of the purchase price
        uint16  protocolFeeBps;         // share of interest paid to Covenza (zero at launch)
    }

    /// @notice Everything a new plan's vault copies on day 0.
    struct Snapshot {
        AssetTerms asset;
        PlanTerms  plan;
        uint8      instalmentCount;
        uint32     instalmentInterval;
        RevokedPolicy revokedPolicy;
    }

    mapping(address => AssetTerms) internal _terms;
    address[] internal _everListed;
    mapping(address => bool) internal _known;

    PlanTerms internal _plan;

    event AssetTermsSet(address indexed asset, AssetTerms terms, bool timelocked);
    event AssetDelisted(address indexed asset);
    event PlanTermsSet(PlanTerms terms, bool timelocked);

    constructor(
        address _operator,
        uint256 _timelockDelay,
        address _loanAsset,
        uint8   _instalmentCount,
        uint32  _instalmentInterval,
        RevokedPolicy _revokedPolicy,
        address _assetRegistry,
        address _priceRouter,
        PlanTerms memory _initialPlan
    ) OperatorControlled(_operator) Timelocked(_timelockDelay) {
        require(_loanAsset != address(0) && _loanAsset.code.length > 0, "Invalid loan asset");
        require(_instalmentCount >= 1 && _instalmentCount <= 12, "Instalments must be 1 to 12");
        require(_instalmentInterval >= 1 days && _instalmentInterval <= 31 days, "Interval must be 1 to 31 days");
        require(_assetRegistry != address(0) && _assetRegistry.code.length > 0, "Invalid asset registry");
        require(_priceRouter != address(0) && _priceRouter.code.length > 0, "Invalid price router");

        loanAsset          = _loanAsset;
        instalmentCount    = _instalmentCount;
        instalmentInterval = _instalmentInterval;
        revokedPolicy      = _revokedPolicy;
        assetRegistry      = IPoolApprovals(_assetRegistry);
        priceRouter        = IPriceRouter(_priceRouter);

        _checkPlanTerms(_initialPlan);
        _plan = _initialPlan;
        emit PlanTermsSet(_initialPlan, false);
    }

    // ------------------------------------------------------------------
    // Timelock queue (operator)
    // ------------------------------------------------------------------

    function queueAction(bytes32 _id) external onlyOperator { _queue(_id); }
    function cancelAction(bytes32 _id) external onlyOperator { _cancel(_id); }

    /// @notice The queue id that approves exactly these terms for this asset:
    ///         the hash of the exact call, as on every other Covenza contract,
    ///         so the scripts and the watcher can announce and decode it.
    function assetTermsId(address asset, AssetTerms calldata t) public view returns (bytes32) {
        return keccak256(abi.encodeCall(this.setAssetTerms, (asset, t)));
    }

    /// @notice The queue id that approves exactly these plan-wide terms.
    function planTermsId(PlanTerms calldata t) public view returns (bytes32) {
        return keccak256(abi.encodeCall(this.setPlanTerms, (t)));
    }

    // ------------------------------------------------------------------
    // Per-asset terms
    // ------------------------------------------------------------------

    /**
     * @notice Lists an asset, or changes a listed asset's terms.
     * @dev    Instant when every change is a tightening of a listed asset's
     *         terms; otherwise the exact terms must have been queued and the
     *         timelock must have passed. Delisting uses delist(), not this.
     */
    function setAssetTerms(address asset, AssetTerms calldata t) external onlyOperator {
        require(t.listed, "Use delist() to delist");
        _checkAssetTerms(asset, t);

        AssetTerms storage old = _terms[asset];
        bool tightening =
            old.listed &&
            t.downPaymentBps   >= old.downPaymentBps &&
            t.protectionFeeBps >= old.protectionFeeBps &&
            t.reserveLimitBps  == old.reserveLimitBps &&
            t.maxPlanValue     <= old.maxPlanValue &&
            t.openPlanCap      <= old.openPlanCap;

        if (!tightening) {
            _consumeIfDelayed(keccak256(msg.data));
        }

        _terms[asset] = t;
        if (!_known[asset]) { _known[asset] = true; _everListed.push(asset); }
        emit AssetTermsSet(asset, t, !tightening);
    }

    /// @notice Stops new plans in an asset at once. Open plans keep their
    ///         terms and run to their end (scenario 16).
    function delist(address asset) external onlyOperator {
        require(_terms[asset].listed, "Asset is not listed");
        _terms[asset].listed = false;
        emit AssetDelisted(asset);
    }

    // ------------------------------------------------------------------
    // Plan-wide terms
    // ------------------------------------------------------------------

    /**
     * @notice Changes the plan-wide terms.
     * @dev    Instant only when the protocol fee is lowered and nothing else
     *         changes; anything else must have been queued.
     */
    function setPlanTerms(PlanTerms calldata t) external onlyOperator {
        _checkPlanTerms(t);
        PlanTerms storage old = _plan;
        bool tightening =
            t.gracePeriod          == old.gracePeriod &&
            t.lateFee              == old.lateFee &&
            t.inKindWait           == old.inKindWait &&
            t.bountyRatePerHourBps == old.bountyRatePerHourBps &&
            t.bountyCapBps         == old.bountyCapBps &&
            t.protocolFeeBps       <= old.protocolFeeBps;

        if (!tightening) {
            _consumeIfDelayed(keccak256(msg.data));
        }
        _plan = t;
        emit PlanTermsSet(t, !tightening);
    }

    // ------------------------------------------------------------------
    // Views
    // ------------------------------------------------------------------

    function assetTerms(address asset) external view returns (AssetTerms memory) { return _terms[asset]; }
    function planTerms() external view returns (PlanTerms memory) { return _plan; }
    function isListed(address asset) external view returns (bool) { return _terms[asset].listed; }

    /// @notice Every asset ever listed, including any since delisted.
    function assetsEverListed() external view returns (address[] memory) { return _everListed; }

    /// @notice What a new plan in `asset` copies on day 0. Reverts unless
    ///         the asset is listed, so a plan can never start on a delisted asset.
    function termsFor(address asset) external view returns (Snapshot memory s) {
        require(_terms[asset].listed, "Asset is not listed");
        s.asset              = _terms[asset];
        s.plan               = _plan;
        s.instalmentCount    = instalmentCount;
        s.instalmentInterval = instalmentInterval;
        s.revokedPolicy      = revokedPolicy;
    }

    // ------------------------------------------------------------------
    // Checks
    // ------------------------------------------------------------------

    function _checkAssetTerms(address asset, AssetTerms calldata t) internal view {
        require(asset != address(0) && asset.code.length > 0, "Invalid asset");
        require(asset != loanAsset, "Asset cannot be the loan currency");
        require(t.downPaymentBps >= MIN_DOWN_PAYMENT_BPS, "Down payment below 15%");
        require(t.downPaymentBps <= MAX_DOWN_PAYMENT_BPS, "Down payment above 90%");
        require(t.protectionFeeBps > 0, "Protection fee must be set");
        require(t.protectionFeeBps <= MAX_PROTECTION_FEE_BPS, "Protection fee above 5%");
        require(t.reserveLimitBps > 0, "Reserve limit must be set");
        require(t.reserveLimitBps <= MAX_RESERVE_LIMIT_BPS, "Reserve limit above 20%");
        require(t.maxPlanValue > 0, "Largest plan must be set");
        require(t.openPlanCap >= t.maxPlanValue, "Cap below the largest plan");

        // The asset must be sellable and priceable today: an approved
        // fallback pool against the loan currency (criterion 4), and a price
        // the price module can read (criterion 3).
        require(assetRegistry.poolFeeTier(asset, loanAsset) != 0, "No approved pool against the loan currency");
        (bool ok, uint256 value) = priceRouter.quote(asset, loanAsset, 10 ** IDecimals(asset).decimals());
        require(ok && value > 0, "Asset price cannot be read");
    }

    function _checkPlanTerms(PlanTerms memory t) internal view {
        require(t.gracePeriod >= MIN_GRACE && t.gracePeriod <= MAX_GRACE, "Grace period must be 1 to 7 days");
        require(t.lateFee <= MAX_LATE_FEE_UNITS * 10 ** IDecimals(loanAsset).decimals(), "Late fee above $100");
        require(t.inKindWait >= MIN_IN_KIND_WAIT && t.inKindWait <= MAX_IN_KIND_WAIT, "In-kind wait must be 1 to 30 days");
        require(t.bountyCapBps <= MAX_BOUNTY_CAP_BPS, "Bounty cap above 2%");
        require(t.bountyRatePerHourBps <= t.bountyCapBps, "Bounty rate above its cap");
        require(t.protocolFeeBps <= MAX_PROTOCOL_FEE_BPS, "Protocol fee above half the interest");
    }
}
