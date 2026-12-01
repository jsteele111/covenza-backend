const { expect } = require("chai");
const { ethers } = require("hardhat");
const { loadFixture, time } = require("@nomicfoundation/hardhat-toolbox/network-helpers");

/**
 * Purchase Plan build step 6a: PurchasePlanLens, and the size of every
 * Purchase Plan contract.
 *
 * The lens is read-only. Each test checks that what it shows is what the
 * contracts then do: the instalment it quotes is exactly what payInstalment
 * takes, the start it says passes does start, and the one it says fails is
 * refused.
 */
describe("PurchasePlanLens (Purchase Plan step 6a)", function () {
  const DAY = 24n * 60n * 60n;
  const WEEK = 7n * DAY;
  const USDC = (n) => BigInt(Math.round(n * 100)) * 10_000n;
  const POOL = { target: ethers.ZeroAddress, data: "0x" };
  const ALL = 7n;
  const SANCTIONS = 2n;
  const LIMIT = 24_576;

  const PLAN = { gracePeriod: 2n * DAY, lateFee: USDC(10), inKindWait: 7n * DAY,
    bountyRatePerHourBps: 5n, bountyCapBps: 100n, protocolFeeBps: 0n };
  const BTC_TERMS = { listed: true, downPaymentBps: 1500n, protectionFeeBps: 50n, reserveLimitBps: 1000n,
    maxPlanValue: USDC(50_000), openPlanCap: USDC(100_000) };

  async function deploy() {
    const [operator, buyer, lender, treasury, other] = await ethers.getSigners();
    const usdc = await (await ethers.getContractFactory("MockERC20")).deploy("Test USDC", "tUSDC", 6);
    const cbbtc = await (await ethers.getContractFactory("MockBlacklistToken")).deploy();   // 6 decimals, can block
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
      operator.address, 0, settings, template, reserve, identity, treasury.address, 2000, ALL, SANCTIONS);
    const lens = await (await ethers.getContractFactory("PurchasePlanLens")).deploy();

    await reserve.queueSetVaultFactory(factory);
    await reserve.setVaultFactory(factory);
    await reserve.setMaxDrawShareBps(10000);
    await usdc.mint(operator, USDC(1_000_000));
    await usdc.approve(reserve, ethers.MaxUint256);
    await reserve.fund(usdc, USDC(50_000));

    await identity.admit(buyer, ALL);
    await identity.admit(lender, SANCTIONS);
    await usdc.mint(buyer, USDC(100_000));
    await usdc.mint(lender, USDC(100_000));
    await usdc.connect(buyer).approve(factory, ethers.MaxUint256);
    await usdc.connect(lender).approve(factory, ethers.MaxUint256);

    await factory.connect(lender).postOffer(cbbtc, 1200n, USDC(1_000), USDC(8_500), USDC(17_000), 30n * DAY, false);

    async function start(price = USDC(10_000)) {
      const tx = await factory.connect(buyer).startPlan(0, price, POOL, 1n);
      const rc = await tx.wait();
      const ev = rc.logs.map((l) => { try { return factory.interface.parseLog(l); } catch { return null; } })
        .find((e) => e && e.name === "PlanCreated");
      return ethers.getContractAt("PurchasePlanVault", ev.args.vault);
    }
    return { operator, buyer, lender, treasury, other, usdc, cbbtc, prices, exec, registry, identity, reserve,
      settings, template, factory, lens, start };
  }

  // ------------------------------------------------------------------
  describe("Size and safety", function () {
    it("every Purchase Plan contract fits under the 24,576-byte limit", async function () {
      for (const name of ["PlanAssetSettings", "PurchasePlanVault", "PurchasePlanFactory", "PurchasePlanLens"]) {
        const art = await hre.artifacts.readArtifact(name);
        const bytes = (art.deployedBytecode.length - 2) / 2;
        console.log(`      [${name} ${bytes} bytes, ${LIMIT - bytes} to spare]`);
        expect(bytes).to.be.lessThan(LIMIT);
      }
    });

    it("the lens has no owner, no settings, and nothing that changes anything", async function () {
      const { lens } = await loadFixture(deploy);
      const writes = lens.interface.fragments.filter((f) => f.type === "function" && !["view", "pure"].includes(f.stateMutability));
      expect(writes).to.have.length(0);
    });
  });

  // ------------------------------------------------------------------
  describe("plan(): a plan's position in one call", function () {
    it("a fresh plan: the next instalment, the payoff, the holding's value and the sale floor", async function () {
      const f = await loadFixture(deploy);
      const v = await f.start();
      const p = await f.lens.plan(v);
      expect(p.state).to.equal(1);
      expect(p.buyer).to.equal(f.buyer.address);
      expect(p.loan).to.equal(USDC(8_500));
      expect(p.instalmentCount).to.equal(3);
      expect(p.nextNumber).to.equal(1);
      expect(p.nextDue).to.equal((await v.startedAt()) + WEEK);
      expect(p.nextGraceEnd).to.equal((await v.startedAt()) + 9n * DAY);
      expect(p.nextLateFee).to.equal(0n);
      const weekInterest = (USDC(8_500) * 1200n * WEEK) / (10000n * 365n * DAY);
      expect(p.nextTotal).to.equal(2_833_333_333n + weekInterest);
      expect(p.payOffTotal).to.equal(USDC(8_500));            // no time has passed
      expect(p.inDefault).to.equal(false);
      expect(p.assetHeld).to.equal(166_500n);
      expect(p.priced).to.equal(true);
      expect(p.holdingValue).to.equal(USDC(9_990));
      expect(p.saleFloor).to.equal(USDC(9_990) * 98n / 100n);
      expect(p.inKindOpensAt).to.equal((await v.startedAt()) + 16n * DAY);
    });

    it("the instalment it shows is exactly what payInstalment takes", async function () {
      const f = await loadFixture(deploy);
      const v = await f.start();
      await time.increaseTo((await v.dueDate(1)) + DAY);             // in the grace period
      const p = await f.lens.plan(v);
      expect(p.nextLateFee).to.equal(USDC(10));
      await f.usdc.connect(f.buyer).approve(v, p.nextTotal);         // exactly that, no more
      await v.connect(f.buyer).payInstalment();
      expect(await f.usdc.allowance(f.buyer, v)).to.equal(0n);
    });

    it("the payoff it shows is what payOff takes, plus interest for the seconds until the payment lands", async function () {
      const f = await loadFixture(deploy);
      const v = await f.start();
      await time.increase(3n * DAY);
      const p = await f.lens.plan(v);
      // Interest on a payoff runs by the second, so the frontend approves a
      // small margin (an hour's interest here); only the exact amount is taken.
      const hour = (USDC(8_500) * 1200n * 3600n) / (10000n * 365n * DAY);
      await f.usdc.connect(f.buyer).approve(v, p.payOffTotal + hour);
      const b0 = await f.usdc.balanceOf(f.buyer);
      await v.connect(f.buyer).payOff();
      const paid = b0 - (await f.usdc.balanceOf(f.buyer));
      expect(paid).to.be.gte(p.payOffTotal);
      expect(paid - p.payOffTotal).to.be.lessThan(hour / 60n);          // under a minute's interest more
    });

    it("in default: says so, shows the keeper bounty, and a sale at the floor it shows goes through", async function () {
      const f = await loadFixture(deploy);
      const v = await f.start();
      await time.increaseTo((await v.startedAt()) + 9n * DAY + 4n * 3600n);
      const p = await f.lens.plan(v);
      expect(p.inDefault).to.equal(true);
      expect(p.bountyNow).to.equal(USDC(20));                        // 4 hours x 0.05% of $10,000
      await v.connect(f.lender).sell(POOL, p.saleFloor);
    });

    it("when the price cannot be read: not priced, no value, no floor", async function () {
      const f = await loadFixture(deploy);
      const v = await f.start();
      await f.prices.setUnreadable(f.cbbtc, true);
      const p = await f.lens.plan(v);
      expect(p.priced).to.equal(false);
      expect(p.holdingValue).to.equal(0n);
      expect(p.saleFloor).to.equal(0n);
    });

    it("a closed plan: no next instalment and nothing held", async function () {
      const f = await loadFixture(deploy);
      const v = await f.start();
      await f.usdc.connect(f.buyer).approve(v, ethers.MaxUint256);
      await v.connect(f.buyer).payOff();
      const p = await f.lens.plan(v);
      expect(p.state).to.equal(2);
      expect(p.nextNumber).to.equal(0);
      expect(p.payOffTotal).to.equal(0n);
      expect(p.assetHeld).to.equal(0n);
      expect(p.priced).to.equal(false);
    });
  });

  // ------------------------------------------------------------------
  describe("claimable(): what someone can collect from a plan", function () {
    it("an asset delivery the issuer blocked shows as the buyer's to claim, and nobody else's", async function () {
      const f = await loadFixture(deploy);
      const v = await f.start();
      await f.cbbtc.setBlacklisted(f.buyer, true);
      await f.usdc.connect(f.buyer).approve(v, ethers.MaxUint256);
      await v.connect(f.buyer).payOff();
      const c = await f.lens.claimable(v, f.buyer);
      expect(c.inAsset).to.equal(166_500n);
      expect(c.inLoanCurrency).to.equal(0n);
      expect((await f.lens.claimable(v, f.lender)).inAsset).to.equal(0n);
    });
  });

  // ------------------------------------------------------------------
  describe("offers(): the offers, page by page", function () {
    it("shows each offer with whether it is live, its room, and whether its rate is allowed", async function () {
      const f = await loadFixture(deploy);
      await f.factory.connect(f.lender).postOffer(f.cbbtc, 1800n, USDC(1_000), USDC(8_500), USDC(8_500), DAY, true);
      await f.start();
      let page = await f.lens.offers(f.factory, 0, 10);
      expect(page).to.have.length(2);
      expect(page[0].room).to.equal(USDC(8_500));
      expect(page[0].live).to.equal(true);
      expect(page[1].offer.relend).to.equal(true);
      expect(page[1].rateAllowed).to.equal(true);

      await f.factory.setMaxAprBps(1500n);
      await time.increase(2n * DAY);
      page = await f.lens.offers(f.factory, 0, 10);
      expect(page[1].rateAllowed).to.equal(false);
      expect(page[1].live).to.equal(false);                           // expired after one day
      expect(await f.lens.offers(f.factory, 1, 10)).to.have.length(1);
      expect(await f.lens.offers(f.factory, 5, 10)).to.have.length(0);
    });
  });

  // ------------------------------------------------------------------
  describe("quoteStart(): the cost of starting, and whether each check would pass", function () {
    it("$10,000: $1,500 down and $50 fee to approve; every check passes; and it then starts", async function () {
      const f = await loadFixture(deploy);
      const q = await f.lens.quoteStart(f.factory, 0, USDC(10_000));
      expect(q.downPayment).to.equal(USDC(1_500));
      expect(q.protectionFee).to.equal(USDC(50));
      expect(q.loan).to.equal(USDC(8_500));
      expect(q.buyerPays).to.equal(USDC(1_550));
      expect(q.listed && q.withinLargestPlan && q.withinAssetCap && q.reserveCovers && q.offerFits).to.equal(true);
      await f.start();
    });

    it("says which check would fail, and the factory refuses for the same reason", async function () {
      const f = await loadFixture(deploy);
      // Too big for the offer.
      let q = await f.lens.quoteStart(f.factory, 0, USDC(20_000));
      expect(q.offerFits).to.equal(false);
      await expect(f.factory.connect(f.buyer).startPlan(0, USDC(20_000), POOL, 1n)).to.be.revertedWith("Loan outside the offer");

      // The reserve too small.
      await f.reserve.queueAdminWithdraw(f.usdc, f.operator.address, USDC(49_500));
      await f.reserve.adminWithdraw(f.usdc, f.operator.address, USDC(49_500));
      q = await f.lens.quoteStart(f.factory, 0, USDC(10_000));
      expect(q.reserveCovers).to.equal(false);
      await expect(f.factory.connect(f.buyer).startPlan(0, USDC(10_000), POOL, 1n)).to.be.revertedWith("Reserve too small for new plans");

      // Delisted.
      await f.settings.delist(f.cbbtc);
      q = await f.lens.quoteStart(f.factory, 0, USDC(10_000));
      expect(q.listed).to.equal(false);
    });
  });

  // ------------------------------------------------------------------
  describe("reserveStatus(): balance, requirement and headroom", function () {
    it("moves as plans start and as the 7-day window passes", async function () {
      const f = await loadFixture(deploy);
      let r = await f.lens.reserveStatus(f.factory);
      expect(r.balance).to.equal(USDC(50_000));
      expect(r.required).to.equal(0n);
      await f.start();
      r = await f.lens.reserveStatus(f.factory);
      expect(r.balance).to.equal(USDC(50_050));
      expect(r.required).to.equal(USDC(1_000));
      expect(r.headroom).to.equal(USDC(49_050));
      await time.increase(8n * DAY);
      expect((await f.lens.reserveStatus(f.factory)).required).to.equal(0n);
    });
  });
});
