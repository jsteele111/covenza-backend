const { expect } = require("chai");
const { ethers } = require("hardhat");
const { loadFixture, time } = require("@nomicfoundation/hardhat-toolbox/network-helpers");

/**
 * Purchase Plan build step 5: PurchasePlanFactory — lender offers and
 * starting a plan, with the real settings, reserve and vault template.
 *
 * Decisions of 1 December 2026: one asset per offer; offers cannot be edited,
 * only cancelled; re-lending is the lender's choice, off by default; offers
 * last at most 30 days; a 20% maximum rate (lowering instant, raising waits);
 * buyers need the full identity check and lenders sanctions screening; the
 * reserve must cover the reserve limit on every plan started in the last 7
 * whole days, across all assets.
 */
describe("PurchasePlanFactory (Purchase Plan step 5)", function () {
  const DAY = 24n * 60n * 60n;
  const WEEK = 7n * DAY;
  const USDC = (n) => BigInt(Math.round(n * 100)) * 10_000n;
  const POOL = { target: ethers.ZeroAddress, data: "0x" };
  const ALL = 7n;           // KYC passed, sanctions clear, jurisdiction eligible
  const SANCTIONS = 2n;

  const PLAN = { gracePeriod: 2n * DAY, lateFee: USDC(10), inKindWait: 7n * DAY,
    bountyRatePerHourBps: 5n, bountyCapBps: 100n, protocolFeeBps: 0n };
  const BTC_TERMS = { listed: true, downPaymentBps: 1500n, protectionFeeBps: 50n, reserveLimitBps: 1000n,
    maxPlanValue: USDC(50_000), openPlanCap: USDC(100_000) };

  async function deployWith(delay) {
    const [operator, buyer, lender, treasury, other, buyer2] = await ethers.getSigners();
    const Mock = await ethers.getContractFactory("MockERC20");
    const usdc = await Mock.deploy("Test USDC", "tUSDC", 6);
    const cbbtc = await Mock.deploy("Test cbBTC", "tcbBTC", 6);
    const registry = await (await ethers.getContractFactory("MockPlanRegistry")).deploy();
    const prices = await (await ethers.getContractFactory("MockPriceRouter")).deploy();
    const exec = await (await ethers.getContractFactory("MockSwapExecutor")).deploy();
    const identity = await (await ethers.getContractFactory("MockPlanIdentity")).deploy();
    const reserve = await (await ethers.getContractFactory("InsurancePool")).deploy(operator.address, 2000, 0);

    await registry.setPool(cbbtc, usdc, 500);
    await prices.setRate(cbbtc, usdc, 60_000n * 1_000_000n, 1_000_000n);
    await exec.setFallback(usdc, cbbtc, 999n, 60_000n * 1000n);
    await cbbtc.mint(exec, 1_000n * 1_000_000n);
    await usdc.mint(exec, USDC(1_000_000));

    const settings = await (await ethers.getContractFactory("PlanAssetSettings")).deploy(
      operator.address, 0, usdc, 3, WEEK, 1, registry, prices, PLAN);
    await settings.setAssetTerms(cbbtc, BTC_TERMS);

    const template = await (await ethers.getContractFactory("PurchasePlanVault")).deploy(prices, exec, registry, reserve, identity);
    const factory = await (await ethers.getContractFactory("PurchasePlanFactory")).deploy(
      operator.address, delay, settings, template, reserve, identity, treasury.address, 2000, ALL, SANCTIONS);

    await reserve.queueSetVaultFactory(factory);
    await reserve.setVaultFactory(factory);
    await reserve.setMaxDrawShareBps(10000);
    await usdc.mint(operator, USDC(1_000_000));
    await usdc.approve(reserve, ethers.MaxUint256);
    await reserve.fund(usdc, USDC(50_000));

    for (const b of [buyer, buyer2]) {
      await identity.admit(b, ALL);
      await usdc.mint(b, USDC(100_000));
      await usdc.connect(b).approve(factory, ethers.MaxUint256);
    }
    await identity.admit(lender, SANCTIONS);
    await usdc.mint(lender, USDC(100_000));
    await usdc.connect(lender).approve(factory, USDC(17_000));   // approval = the offer's total

    async function post({ apr = 1200n, min = USDC(1_000), max = USDC(8_500), total = USDC(17_000),
                          validFor = 30n * DAY, relend = false, from = lender } = {}) {
      const tx = await factory.connect(from).postOffer(cbbtc, apr, min, max, total, validFor, relend);
      const rc = await tx.wait();
      return factory.interface.parseLog(rc.logs.find((l) => l.address === factory.target)).args.id;
    }
    async function start(id, price = USDC(10_000), from = buyer) {
      const tx = await factory.connect(from).startPlan(id, price, POOL, 1n);
      const rc = await tx.wait();
      const ev = rc.logs.map((l) => { try { return factory.interface.parseLog(l); } catch { return null; } })
        .find((e) => e && e.name === "PlanCreated");
      const v = await ethers.getContractAt("PurchasePlanVault", ev.args.vault);
      await usdc.connect(from).approve(v, ethers.MaxUint256);
      return v;
    }
    return { operator, buyer, buyer2, lender, treasury, other, usdc, cbbtc, registry, prices, exec, identity,
      reserve, settings, template, factory, post, start };
  }
  const deploy = () => deployWith(0);
  const deployDelayed = () => deployWith(2n * DAY);

  // ------------------------------------------------------------------
  describe("Posting offers", function () {
    it("records an offer: one asset, the lender's rate, loan sizes, total, expiry and re-lending choice", async function () {
      const f = await loadFixture(deploy);
      const id = await f.post({ relend: true });
      const o = await f.factory.offer(id);
      expect(o.lender).to.equal(f.lender.address);
      expect(o.asset).to.equal(await f.cbbtc.getAddress());
      expect(o.aprBps).to.equal(1200n);
      expect(o.relend).to.equal(true);
      expect(await f.factory.isOfferLive(id)).to.equal(true);
      expect(await f.factory.offerRoom(id)).to.equal(USDC(17_000));
    });

    it("re-lending is off unless chosen", async function () {
      const f = await loadFixture(deploy);
      expect((await f.factory.offer(await f.post())).relend).to.equal(false);
    });

    it("refuses bad offers", async function () {
      const f = await loadFixture(deploy);
      const bad = (o, msg) => expect(f.post(o)).to.be.revertedWith(msg);
      await bad({ apr: 0n }, "Rate must be set");
      await bad({ apr: 2001n }, "Rate above the maximum");
      await bad({ min: 0n }, "Smallest loan must be set");
      await bad({ min: USDC(9_000) }, "Largest loan below the smallest");
      await bad({ total: USDC(8_000) }, "Total below the largest loan");
      await bad({ validFor: 30n * DAY + 1n }, "An offer lasts at most 30 days");
      await bad({ validFor: 0n }, "An offer lasts at most 30 days");
      await expect(f.factory.connect(f.lender).postOffer(f.usdc, 1200n, 1n, 1n, 1n, DAY, false))
        .to.be.revertedWith("Invalid asset");
    });

    it("cancelling: one offer by its lender only, or all of a lender's offers at once", async function () {
      const f = await loadFixture(deploy);
      const a = await f.post();
      const b = await f.post();
      await expect(f.factory.connect(f.other).cancelOffer(a)).to.be.revertedWith("Only the lender");
      await f.factory.connect(f.lender).cancelOffer(a);
      expect(await f.factory.isOfferLive(a)).to.equal(false);
      expect(await f.factory.isOfferLive(b)).to.equal(true);
      await f.factory.connect(f.lender).cancelAllOffers();
      expect(await f.factory.isOfferLive(b)).to.equal(false);
      expect(await f.factory.offerRoom(b)).to.equal(0n);
      await expect(f.factory.connect(f.buyer).startPlan(b, USDC(10_000), POOL, 1n)).to.be.revertedWith("Offer is not live");
    });

    it("expires", async function () {
      const f = await loadFixture(deploy);
      const id = await f.post({ validFor: DAY });
      await time.increase(DAY + 1n);
      expect(await f.factory.isOfferLive(id)).to.equal(false);
    });
  });

  // ------------------------------------------------------------------
  describe("Starting a plan", function () {
    it("quotes the buyer's cost: $1,500 down, $50 fee, $8,500 loan on $10,000", async function () {
      const f = await loadFixture(deploy);
      const q = await f.factory.quoteStart(f.cbbtc, USDC(10_000));
      expect(q.downPayment).to.equal(USDC(1_500));
      expect(q.protectionFee).to.equal(USDC(50));
      expect(q.loan).to.equal(USDC(8_500));
    });

    it("in one transaction: takes the down payment and fee from the buyer, the loan from the lender, funds the reserve, buys the asset", async function () {
      const f = await loadFixture(deploy);
      const id = await f.post();
      const b0 = await f.usdc.balanceOf(f.buyer);
      const l0 = await f.usdc.balanceOf(f.lender);
      const r0 = await f.reserve.reserveOf(f.usdc);
      const v = await f.start(id);

      expect(b0 - (await f.usdc.balanceOf(f.buyer))).to.equal(USDC(1_550));
      expect(l0 - (await f.usdc.balanceOf(f.lender))).to.equal(USDC(8_500));
      expect((await f.reserve.reserveOf(f.usdc)) - r0).to.equal(USDC(50));
      expect(await f.cbbtc.balanceOf(v)).to.equal(166_500n);
      expect(await f.usdc.balanceOf(f.factory)).to.equal(0n);           // the factory keeps nothing

      expect(await v.factory()).to.equal(await f.factory.getAddress());
      expect(await v.buyer()).to.equal(f.buyer.address);
      expect(await v.lender()).to.equal(f.lender.address);
      expect(await v.aprBps()).to.equal(1200n);
      expect(await v.treasury()).to.equal(f.treasury.address);
      expect(await v.buyerClaims()).to.equal(ALL);
      expect((await v.terms()).asset.downPaymentBps).to.equal(1500);
      expect(await f.reserve.isRegisteredVault(v)).to.equal(true);

      expect(await f.factory.offerRoom(id)).to.equal(USDC(8_500));
      expect(await f.factory.openValue(f.cbbtc)).to.equal(USDC(10_000));
      expect(await f.factory.plansByBuyer(f.buyer)).to.deep.equal([await v.getAddress()]);
      expect(await f.factory.plansByLender(f.lender)).to.deep.equal([await v.getAddress()]);
      expect(await f.factory.reserveRequired()).to.equal(USDC(1_000));
    });

    it("the plan then runs as in steps 2 to 4: paid in full at the offer's 12%", async function () {
      const f = await loadFixture(deploy);
      const v = await f.start(await f.post());
      for (let i = 1; i <= 3; i++) {
        await time.increaseTo(await v.dueDate(i));
        await v.connect(f.buyer).payInstalment();
      }
      expect(await f.cbbtc.balanceOf(f.buyer)).to.equal(166_500n);
      expect(await v.interestPaid()).to.be.closeTo(USDC(39.12), 10_000n);     // 12% instead of the note's 10%
    });

    it("refuses an unchecked buyer, an unscreened lender, and a buyer lending to themself", async function () {
      const f = await loadFixture(deploy);
      const id = await f.post();
      await expect(f.factory.connect(f.other).startPlan(id, USDC(10_000), POOL, 1n))
        .to.be.revertedWith("Buyer has not passed the identity check");
      await f.identity.expire(f.buyer);
      await expect(f.factory.connect(f.buyer).startPlan(id, USDC(10_000), POOL, 1n))
        .to.be.revertedWith("Buyer has not passed the identity check");
      await f.identity.admit(f.buyer, ALL);
      await f.identity.revoke(f.lender);
      await expect(f.factory.connect(f.buyer).startPlan(id, USDC(10_000), POOL, 1n))
        .to.be.revertedWith("Lender has not passed the identity check");
      await f.identity.admit(f.lender, ALL);
      await expect(f.factory.connect(f.lender).startPlan(id, USDC(10_000), POOL, 1n))
        .to.be.revertedWith("Buyer cannot be the lender");
    });

    it("refuses a loan outside the offer, or beyond its room", async function () {
      const f = await loadFixture(deploy);
      const id = await f.post();
      await expect(f.factory.connect(f.buyer).startPlan(id, USDC(1_000), POOL, 1n)).to.be.revertedWith("Loan outside the offer");
      await expect(f.factory.connect(f.buyer).startPlan(id, USDC(10_001), POOL, 1n)).to.be.revertedWith("Loan outside the offer");
      await f.start(id);
      await f.start(id, USDC(10_000), f.buyer2);
      await expect(f.factory.connect(f.buyer).startPlan(id, USDC(2_000), POOL, 1n)).to.be.revertedWith("Offer has too little room");
    });

    it("refuses a delisted asset, a plan above the largest plan, and one past the asset's cap", async function () {
      const f = await loadFixture(deploy);
      const big = await f.post({ max: USDC(60_000), total: USDC(200_000) });
      await f.usdc.mint(f.lender, USDC(200_000));
      await f.usdc.connect(f.lender).approve(f.factory, ethers.MaxUint256);
      await expect(f.factory.connect(f.buyer).startPlan(big, USDC(50_001), POOL, 1n)).to.be.revertedWith("Above the largest plan");

      await f.settings.setAssetTerms(f.cbbtc, { ...BTC_TERMS, openPlanCap: USDC(55_000) });   // a tightening: instant
      await f.start(big, USDC(50_000));
      await expect(f.factory.connect(f.buyer2).startPlan(big, USDC(10_000), POOL, 1n)).to.be.revertedWith("Asset's cap reached");

      await f.settings.delist(f.cbbtc);
      await expect(f.factory.connect(f.buyer2).startPlan(big, USDC(1_200), POOL, 1n)).to.be.revertedWith("Asset is not listed");
    });

    it("leaves nothing behind when the lender's approval has gone", async function () {
      const f = await loadFixture(deploy);
      const id = await f.post();
      await f.usdc.connect(f.lender).approve(f.factory, 0);
      const b0 = await f.usdc.balanceOf(f.buyer);
      const r0 = await f.reserve.reserveOf(f.usdc);
      await expect(f.factory.connect(f.buyer).startPlan(id, USDC(10_000), POOL, 1n)).to.be.reverted;
      expect(await f.usdc.balanceOf(f.buyer)).to.equal(b0);
      expect(await f.reserve.reserveOf(f.usdc)).to.equal(r0);
      expect(await f.factory.offerRoom(id)).to.equal(USDC(17_000));
      expect(await f.factory.totalPlans()).to.equal(0n);
    });
  });

  // ------------------------------------------------------------------
  describe("Re-lending (the lender's choice)", function () {
    it("off: repaid instalments go to the lender's wallet and the offer's room is not restored", async function () {
      const f = await loadFixture(deploy);
      const id = await f.post({ relend: false });
      const v = await f.start(id);
      await v.connect(f.buyer).payOff();
      expect(await f.factory.offerRoom(id)).to.equal(USDC(8_500));
    });

    it("on: each repaid instalment frees its principal, so the same offer funds the next plan", async function () {
      const f = await loadFixture(deploy);
      const id = await f.post({ relend: true, total: USDC(8_500) });
      const v = await f.start(id);
      expect(await f.factory.offerRoom(id)).to.equal(0n);
      await time.increaseTo(await v.dueDate(1));
      await expect(v.connect(f.buyer).payInstalment()).to.emit(f.factory, "OfferRoomRestored").withArgs(id, 2_833_333_333n);
      expect(await f.factory.offerRoom(id)).to.equal(2_833_333_333n);
      await v.connect(f.buyer).payOff();
      expect(await f.factory.offerRoom(id)).to.equal(USDC(8_500));
      await f.start(id, USDC(10_000), f.buyer2);                         // funded again from the lender's wallet
      expect(await f.factory.offerRoom(id)).to.equal(0n);
    });

    it("on: a plan closed by a sale frees the principal that was still out", async function () {
      const f = await loadFixture(deploy);
      const id = await f.post({ relend: true, total: USDC(8_500) });
      const v = await f.start(id);
      await time.increaseTo((await v.startedAt()) + 9n * DAY + 1n);
      await v.connect(f.lender).sell(POOL, 0);
      expect(await f.factory.offerRoom(id)).to.equal(USDC(8_500));
    });

    it("only plans this factory created can send notices", async function () {
      const f = await loadFixture(deploy);
      await expect(f.factory.connect(f.other).onPrincipalRepaid(1n)).to.be.revertedWith("Only plans this factory created");
      await expect(f.factory.connect(f.other).onClosed()).to.be.revertedWith("Only plans this factory created");
    });
  });

  // ------------------------------------------------------------------
  describe("The asset's cap is freed when a plan closes", function () {
    it("on payoff, on a sale, and on payment in the asset", async function () {
      const f = await loadFixture(deploy);
      await f.usdc.connect(f.lender).approve(f.factory, ethers.MaxUint256);
      const id = await f.post({ total: USDC(50_000) });
      const a = await f.start(id);
      const b = await f.start(id, USDC(10_000), f.buyer2);
      expect(await f.factory.openValue(f.cbbtc)).to.equal(USDC(20_000));
      await a.connect(f.buyer).payOff();
      expect(await f.factory.openValue(f.cbbtc)).to.equal(USDC(10_000));
      await time.increaseTo((await b.startedAt()) + 9n * DAY + 1n);
      await b.connect(f.lender).sell(POOL, 0);
      expect(await f.factory.openValue(f.cbbtc)).to.equal(0n);

      const c = await f.start(id);
      await f.prices.setUnreadable(f.cbbtc, true);
      await time.increaseTo(await c.inKindOpensAt());
      await c.connect(f.lender).takeInKind();
      expect(await f.factory.openValue(f.cbbtc)).to.equal(0n);
    });
  });

  // ------------------------------------------------------------------
  describe("The reserve check, across all assets", function () {
    async function smallReserve() {
      const f = await deploy();
      await f.reserve.queueAdminWithdraw(f.usdc, f.operator.address, USDC(48_000));
      await f.reserve.adminWithdraw(f.usdc, f.operator.address, USDC(48_000));      // $2,000 left
      await f.usdc.connect(f.lender).approve(f.factory, ethers.MaxUint256);
      return f;
    }

    it("refuses a plan the reserve could not cover, counting the plan's own fee", async function () {
      const f = await loadFixture(smallReserve);
      const id = await f.post({ total: USDC(50_000) });
      await f.start(id);                                  // needs $1,000; holds $2,050
      await f.start(id, USDC(10_000), f.buyer2);          // needs $2,000; holds $2,100
      await expect(f.factory.connect(f.buyer).startPlan(id, USDC(10_000), POOL, 1n))
        .to.be.revertedWith("Reserve too small for new plans");      // needs $3,000; would hold $2,150
      expect(await f.factory.reserveRequired()).to.equal(USDC(2_000));
    });

    it("plans older than the window stop counting, so new plans can start again", async function () {
      const f = await loadFixture(smallReserve);
      const id = await f.post({ total: USDC(50_000) });
      await f.start(id);
      await f.start(id, USDC(10_000), f.buyer2);
      await time.increase(8n * DAY);
      expect(await f.factory.reserveRequired()).to.equal(0n);
      await f.factory.connect(f.lender).postOffer(f.cbbtc, 1200n, USDC(1_000), USDC(8_500), USDC(8_500), DAY, false);
      await f.start(1n);
    });

    it("topping up the reserve lets plans start again at once", async function () {
      const f = await loadFixture(smallReserve);
      const id = await f.post({ total: USDC(50_000) });
      await f.start(id);
      await f.start(id, USDC(10_000), f.buyer2);
      await f.reserve.fund(f.usdc, USDC(1_000));
      await f.start(id);
    });
  });

  // ------------------------------------------------------------------
  describe("Operator settings", function () {
    it("the maximum rate: lowering is instant and stops offers above it; raising waits", async function () {
      const f = await loadFixture(deployDelayed);
      const id = await f.post({ apr: 1800n });
      await expect(f.factory.setMaxAprBps(1500n)).to.emit(f.factory, "MaxAprSet");
      await expect(f.factory.connect(f.buyer).startPlan(id, USDC(10_000), POOL, 1n))
        .to.be.revertedWith("Offer's rate is above the maximum");
      await expect(f.factory.setMaxAprBps(2000n)).to.be.revertedWith("Action was not queued");
      await f.factory.queueAction(ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(["string", "uint256"], ["setMaxAprBps", 2000n])));
      await time.increase(2n * DAY);
      await f.factory.setMaxAprBps(2000n);
      expect(await f.factory.maxAprBps()).to.equal(2000n);
      await expect(f.factory.setMaxAprBps(5001n)).to.be.revertedWith("Maximum rate must be 0.01% to 50%");
    });

    it("identity requirements: asking for more is instant; asking for less waits; buyers are always checked", async function () {
      const f = await loadFixture(deployDelayed);
      await f.factory.setRequiredClaims(ALL, ALL);
      expect(await f.factory.requiredLenderClaims()).to.equal(ALL);
      await expect(f.factory.setRequiredClaims(ALL, SANCTIONS)).to.be.revertedWith("Action was not queued");
      await expect(f.factory.setRequiredClaims(0n, 0n)).to.be.revertedWith("Buyers must be checked");
    });

    it("the treasury: always waits, and reaches new plans only", async function () {
      const f = await loadFixture(deployDelayed);
      await expect(f.factory.setTreasury(f.other.address)).to.be.revertedWith("Action was not queued");
    });

    it("only the operator", async function () {
      const f = await loadFixture(deploy);
      await expect(f.factory.connect(f.other).setMaxAprBps(1000n)).to.be.revertedWith("Caller is not the operator");
      await expect(f.factory.connect(f.other).setRequiredClaims(ALL, ALL)).to.be.revertedWith("Caller is not the operator");
      await expect(f.factory.connect(f.other).setTreasury(f.other.address)).to.be.revertedWith("Caller is not the operator");
      await expect(f.factory.connect(f.other).queueAction(ethers.ZeroHash)).to.be.revertedWith("Caller is not the operator");
    });

    it("refuses a vault template wired to a different reserve", async function () {
      const f = await loadFixture(deploy);
      const other = await (await ethers.getContractFactory("InsurancePool")).deploy(f.operator.address, 2000, 0);
      const F = await ethers.getContractFactory("PurchasePlanFactory");
      await expect(F.deploy(f.operator.address, 0, f.settings, f.template, other, f.identity, f.treasury.address, 2000, ALL, SANCTIONS))
        .to.be.revertedWith("Template uses another reserve");
    });

    it("has no function that moves anyone's money", async function () {
      const f = await loadFixture(deploy);
      const writes = f.factory.interface.fragments
        .filter((x) => x.type === "function" && !["view", "pure"].includes(x.stateMutability))
        .map((x) => x.name).sort();
      expect(writes).to.deep.equal(["acceptOperator", "cancelAction", "cancelAllOffers", "cancelOffer",
        "cancelOperatorTransfer", "onClosed", "onPrincipalRepaid", "postOffer", "queueAction",
        "setMaxAprBps", "setRequiredClaims", "setTreasury", "startPlan", "transferOperator"]);
    });
  });
});
