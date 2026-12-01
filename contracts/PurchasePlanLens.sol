// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "./PlanAssetSettings.sol";
import "./PurchasePlanVault.sol";
import "./PurchasePlanFactory.sol";
import "./InsurancePool.sol";

/**
 * @title PurchasePlanLens  (NOT AUDITED — Purchase Plan build step 6a)
 * @notice Read-only views for the frontend: a plan's position in one call,
 *         what a buyer or lender can claim, the live offers, the cost of
 *         starting a plan, and the reserve's headroom.
 *
 *         It has no owner, no settings, no state and nothing payable. Every
 *         figure is read from the contracts at the moment of the call, using
 *         the same rules they apply, so what it shows is what they will do.
 */
contract PurchasePlanLens {

    uint256 private constant BPS = 10000;

    // ------------------------------------------------------------------
    // A plan
    // ------------------------------------------------------------------

    struct PlanView {
        PurchasePlanVault.State state;
        address buyer;
        address lender;
        address asset;
        address loanAsset;
        uint256 purchasePrice;
        uint256 loan;
        uint256 balance;            // loan still owed
        uint256 aprBps;
        uint256 startedAt;
        uint8   instalmentsPaid;
        uint8   instalmentCount;
        // The next instalment (zero once the plan is closed)
        uint8   nextNumber;
        uint256 nextDue;
        uint256 nextGraceEnd;
        uint256 nextTotal;          // what the buyer pays now
        uint256 nextLateFee;
        uint256 payOffTotal;        // paying off the whole plan now
        bool    inDefault;          // past the grace period: the buyer may still catch up until a sale
        // The asset
        uint256 assetHeld;
        bool    priced;             // the reference price can be read now
        uint256 holdingValue;       // at the reference price, in the loan currency
        uint256 saleFloor;          // the least a sale may fetch now
        uint256 bountyNow;          // a keeper's bounty if it sold now
        uint256 inKindOpensAt;      // when the lender may take payment in the asset
        // Totals so far
        uint256 interestPaid;
        uint256 lateFeesPaid;
        uint256 heldForIdentity;    // a surplus held until the buyer re-verifies
    }

    /// @notice Everything about one plan, as it stands now.
    function plan(address vault) external view returns (PlanView memory v) {
        PurchasePlanVault p = PurchasePlanVault(vault);
        PlanAssetSettings.Snapshot memory t = p.terms();

        v.state           = p.state();
        v.buyer           = p.buyer();
        v.lender          = p.lender();
        v.asset           = p.asset();
        v.loanAsset       = p.loanAsset();
        v.purchasePrice   = p.purchasePrice();
        v.loan            = p.loan();
        v.balance         = p.balance();
        v.aprBps          = p.aprBps();
        v.startedAt       = p.startedAt();
        v.instalmentsPaid = p.instalmentsPaid();
        v.instalmentCount = t.instalmentCount;
        v.assetHeld       = p.assetHeld();
        v.interestPaid    = p.interestPaid();
        v.lateFeesPaid    = p.lateFeesPaid();
        v.heldForIdentity = p.heldForIdentity();

        if (v.state == PurchasePlanVault.State.Active) {
            uint256 total;
            (v.nextNumber, , , v.nextLateFee, total, v.nextDue) = p.nextInstalment();
            v.nextTotal    = total;
            v.nextGraceEnd = v.nextDue + t.plan.gracePeriod;
            v.inDefault    = block.timestamp > v.nextGraceEnd;
            (uint256 pp, uint256 pi, uint256 pl) = p.payOffAmount();
            v.payOffTotal  = pp + pi + pl;
            v.bountyNow    = p.bountyNow();
            v.inKindOpensAt = p.inKindOpensAt();
        }

        if (v.assetHeld > 0) {
            (bool ok, uint256 value) = p.PRICE_ROUTER().quote(v.asset, v.loanAsset, v.assetHeld);
            if (ok && value > 0) {
                v.priced = true;
                v.holdingValue = value;
                v.saleFloor = (value * (BPS - p.REGISTRY().twapToleranceBps())) / BPS;
            }
        }
    }

    /// @notice What `who` can claim from a plan now: payments a token refused
    ///         earlier, in the loan currency and in the asset, and (for the
    ///         buyer) a surplus held until they pass the identity check again.
    function claimable(address vault, address who)
        external view returns (uint256 inLoanCurrency, uint256 inAsset, uint256 heldUntilReverified)
    {
        PurchasePlanVault p = PurchasePlanVault(vault);
        inLoanCurrency = p.owed(p.loanAsset(), who);
        inAsset = p.owed(p.asset(), who);
        if (who == p.buyer()) { heldUntilReverified = p.heldForIdentity(); }
    }

    // ------------------------------------------------------------------
    // Offers
    // ------------------------------------------------------------------

    struct OfferView {
        uint256 id;
        PurchasePlanFactory.Offer offer;
        bool    live;
        uint256 room;           // what it can still lend now
        bool    rateAllowed;    // at or below the factory's maximum rate
    }

    /// @notice A page of offers, newest last. `start` and `count` page
    ///         through all offers ever posted; check `live` for usable ones.
    function offers(address factory, uint256 start, uint256 count) external view returns (OfferView[] memory out) {
        PurchasePlanFactory f = PurchasePlanFactory(factory);
        uint256 total = f.totalOffers();
        if (start >= total) { return new OfferView[](0); }
        uint256 end = start + count > total ? total : start + count;
        out = new OfferView[](end - start);
        uint256 maxApr = f.maxAprBps();
        for (uint256 i = start; i < end; i++) {
            PurchasePlanFactory.Offer memory o = f.offer(i);
            out[i - start] = OfferView(i, o, f.isOfferLive(i), f.offerRoom(i), o.aprBps <= maxApr);
        }
    }

    // ------------------------------------------------------------------
    // Starting a plan
    // ------------------------------------------------------------------

    struct StartQuote {
        uint256 downPayment;
        uint256 protectionFee;
        uint256 loan;
        uint256 buyerPays;          // down payment + fee, to approve to the factory
        bool    listed;
        bool    withinLargestPlan;
        bool    withinAssetCap;
        bool    reserveCovers;      // the 7-day reserve check would pass
        bool    offerFits;          // the offer is live, allows the rate, and has room for this loan
    }

    /// @notice What starting a plan of `purchasePrice` against `offerId`
    ///         would cost the buyer, and whether each check would pass now.
    ///         Identity is not checked here; the factory checks it at start.
    function quoteStart(address factory, uint256 offerId, uint256 purchasePrice)
        external view returns (StartQuote memory q)
    {
        PurchasePlanFactory f = PurchasePlanFactory(factory);
        PurchasePlanFactory.Offer memory o = f.offer(offerId);
        PlanAssetSettings s = f.settings();
        q.listed = s.isListed(o.asset);
        if (!q.listed || purchasePrice == 0) { return q; }

        (q.downPayment, q.protectionFee, q.loan) = f.quoteStart(o.asset, purchasePrice);
        q.buyerPays = q.downPayment + q.protectionFee;

        PlanAssetSettings.AssetTerms memory a = s.assetTerms(o.asset);
        q.withinLargestPlan = purchasePrice <= a.maxPlanValue;
        q.withinAssetCap = f.openValue(o.asset) + purchasePrice <= a.openPlanCap;

        uint256 needed = f.reserveRequired() + (purchasePrice * a.reserveLimitBps) / BPS;
        q.reserveCovers = f.reserve().reserveOf(f.loanAsset()) + q.protectionFee >= needed;

        q.offerFits = f.isOfferLive(offerId) && o.aprBps <= f.maxAprBps()
            && q.loan >= o.minLoan && q.loan <= o.maxLoan && q.loan <= f.offerRoom(offerId);
    }

    // ------------------------------------------------------------------
    // The reserve
    // ------------------------------------------------------------------

    /// @notice The reserve's balance, what the 7-day check requires now, and
    ///         the headroom: the reserve limit new plans could still take.
    function reserveStatus(address factory)
        external view returns (uint256 balance, uint256 required, uint256 headroom)
    {
        PurchasePlanFactory f = PurchasePlanFactory(factory);
        balance = f.reserve().reserveOf(f.loanAsset());
        required = f.reserveRequired();
        headroom = balance > required ? balance - required : 0;
    }
}
