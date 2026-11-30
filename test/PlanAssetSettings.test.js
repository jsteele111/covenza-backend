const { expect } = require("chai");
const { ethers } = require("hardhat");
const { loadFixture, time } = require("@nomicfoundation/hardhat-toolbox/network-helpers");

/**
 * Purchase Plan build step 1: PlanAssetSettings.
 *
 * Checks the rule from the design sheet (section 2): changes that make the
 * product safer apply at once; changes that loosen wait on the timelock, and
 * the queued approval binds the exact new terms. Also checks the listing
 * limits from the product note (section 6) and that a plan copies its terms.
 */
describe("PlanAssetSettings (Purchase Plan step 1)", function () {
  const DAY = 24n * 60n * 60n;
  const DELAY = 2n * DAY;
  const USDC = (n) => BigInt(n) * 1_000_000n;

  // Launch plan-wide terms (decisions of 29 November 2026).
  const PLAN = {
    gracePeriod: 2n * DAY,
    lateFee: USDC(10),
    inKindWait: 7n * DAY,
    bountyRatePerHourBps: 5n,
    bountyCapBps: 100n,
    protocolFeeBps: 0n,
  };

  // Bitcoin launch terms from the product note: 15% down, 0.5% fee, 10% limit.
  const BTC = {
    listed: true,
    downPaymentBps: 1500n,
    protectionFeeBps: 50n,
    reserveLimitBps: 1000n,
    maxPlanValue: USDC(50_000),
    openPlanCap: USDC(2_000_000),
  };

  async function deploy(delay) {
    const [operator, other] = await ethers.getSigners();
    const Mock = await ethers.getContractFactory("MockERC20");
    const usdc = await Mock.deploy("Test USDC", "tUSDC", 6);
    const cbbtc = await Mock.deploy("Test cbBTC", "tcbBTC", 8);
    const weth = await Mock.deploy("Test WETH", "tWETH", 18);
    const registry = await (await ethers.getContractFactory("MockRegistryForSwaps")).deploy(operator.address);
    const prices = await (await ethers.getContractFactory("MockPriceRouter")).deploy();

    await registry.setPool(cbbtc, usdc, 500);
    await registry.setPool(weth, usdc, 500);
    // 1 cbBTC = $60,000; 1 WETH = $3,000.
    await prices.setRate(cbbtc, usdc, 60_000n * 1_000_000n, 100_000_000n);
    await prices.setRate(weth, usdc, 3_000n * 1_000_000n, 10n ** 18n);

    const settings = await (await ethers.getContractFactory("PlanAssetSettings")).deploy(
      operator.address, delay, await usdc.getAddress(), 3, 7n * DAY, 1,
      await registry.getAddress(), await prices.getAddress(), PLAN
    );
    return { settings, operator, other, usdc, cbbtc, weth, registry, prices };
  }

  const withDelay = () => deploy(DELAY);
  const noDelay = () => deploy(0n);

  async function list(settings, asset, terms) {
    const id = await settings.assetTermsId(asset, terms);
    await settings.queueAction(id);
    await time.increase(DELAY);
    await settings.setAssetTerms(asset, terms);
  }

  // ------------------------------------------------------------------
  describe("Deployment", function () {
    it("fixes the loan currency, the schedule and the revoked-identity policy", async function () {
      const { settings, usdc } = await loadFixture(withDelay);
      expect(await settings.loanAsset()).to.equal(await usdc.getAddress());
      expect(await settings.instalmentCount()).to.equal(3);
      expect(await settings.instalmentInterval()).to.equal(7n * DAY);
      expect(await settings.revokedPolicy()).to.equal(1);
      expect(await settings.timelockDelay()).to.equal(DELAY);
    });

    it("starts with the launch plan-wide terms, protocol fee at zero", async function () {
      const { settings } = await loadFixture(withDelay);
      const p = await settings.planTerms();
      expect(p.gracePeriod).to.equal(2n * DAY);
      expect(p.lateFee).to.equal(USDC(10));
      expect(p.inKindWait).to.equal(7n * DAY);
      expect(p.protocolFeeBps).to.equal(0);
    });

    it("refuses an invalid schedule or a late fee above $100", async function () {
      const { operator, usdc, registry, prices } = await loadFixture(withDelay);
      const F = await ethers.getContractFactory("PlanAssetSettings");
      const args = (count, interval, plan) => [operator.address, DELAY, usdc, count, interval, 0, registry, prices, plan];
      await expect(F.deploy(...args(0, 7n * DAY, PLAN))).to.be.revertedWith("Instalments must be 1 to 12");
      await expect(F.deploy(...args(3, 3600, PLAN))).to.be.revertedWith("Interval must be 1 to 31 days");
      await expect(F.deploy(...args(3, 7n * DAY, { ...PLAN, lateFee: USDC(101) }))).to.be.revertedWith("Late fee above $100");
      await expect(F.deploy(...args(3, 7n * DAY, { ...PLAN, gracePeriod: 3600n }))).to.be.revertedWith("Grace period must be 1 to 7 days");
    });
  });

  // ------------------------------------------------------------------
  describe("Listing an asset", function () {
    it("waits on the timelock", async function () {
      const { settings, cbbtc } = await loadFixture(withDelay);
      await expect(settings.setAssetTerms(cbbtc, BTC)).to.be.revertedWith("Action was not queued");

      await settings.queueAction(await settings.assetTermsId(cbbtc, BTC));
      await expect(settings.setAssetTerms(cbbtc, BTC)).to.be.revertedWith("Timelock has not elapsed");

      await time.increase(DELAY);
      await expect(settings.setAssetTerms(cbbtc, BTC)).to.emit(settings, "AssetTermsSet");
      expect(await settings.isListed(cbbtc)).to.equal(true);
    });

    it("binds the exact terms queued", async function () {
      const { settings, cbbtc } = await loadFixture(withDelay);
      await settings.queueAction(await settings.assetTermsId(cbbtc, BTC));
      await time.increase(DELAY);
      const lower = { ...BTC, downPaymentBps: 1600n }; // anything different
      await expect(settings.setAssetTerms(cbbtc, lower)).to.be.revertedWith("Action was not queued");
      // and an approval cannot be used twice
      await settings.setAssetTerms(cbbtc, BTC);
      await settings.delist(cbbtc);
      await expect(settings.setAssetTerms(cbbtc, BTC)).to.be.revertedWith("Action was not queued");
    });

    it("lapses 14 days after it matures", async function () {
      const { settings, cbbtc } = await loadFixture(withDelay);
      await settings.queueAction(await settings.assetTermsId(cbbtc, BTC));
      await time.increase(DELAY + 15n * DAY);
      await expect(settings.setAssetTerms(cbbtc, BTC)).to.be.revertedWith("Timelock approval expired");
    });

    it("enforces the listing limits", async function () {
      const { settings, cbbtc, usdc } = await loadFixture(noDelay);
      const bad = async (t, msg) => expect(settings.setAssetTerms(cbbtc, { ...BTC, ...t })).to.be.revertedWith(msg);
      await bad({ downPaymentBps: 1499n }, "Down payment below 15%");
      await bad({ downPaymentBps: 9001n }, "Down payment above 90%");
      await bad({ protectionFeeBps: 0n }, "Protection fee must be set");
      await bad({ protectionFeeBps: 501n }, "Protection fee above 5%");
      await bad({ reserveLimitBps: 0n }, "Reserve limit must be set");
      await bad({ reserveLimitBps: 2001n }, "Reserve limit above 20%");
      await bad({ maxPlanValue: 0n }, "Largest plan must be set");
      await bad({ openPlanCap: USDC(49_999) }, "Cap below the largest plan");
      await bad({ listed: false }, "Use delist() to delist");
      await expect(settings.setAssetTerms(usdc, BTC)).to.be.revertedWith("Asset cannot be the loan currency");
    });

    it("refuses an asset with no approved pool or no readable price", async function () {
      const { settings, cbbtc, weth, registry, prices, usdc } = await loadFixture(noDelay);
      await registry.setPool(weth, usdc, 0);
      await expect(settings.setAssetTerms(weth, BTC)).to.be.revertedWith("No approved pool against the loan currency");
      await prices.setUnreadable(cbbtc, true);
      await expect(settings.setAssetTerms(cbbtc, BTC)).to.be.revertedWith("Asset price cannot be read");
    });

    it("refuses anyone but the operator", async function () {
      const { settings, other, cbbtc } = await loadFixture(withDelay);
      await expect(settings.connect(other).setAssetTerms(cbbtc, BTC)).to.be.revertedWith("Caller is not the operator");
      await expect(settings.connect(other).queueAction(ethers.ZeroHash)).to.be.revertedWith("Caller is not the operator");
      await expect(settings.connect(other).delist(cbbtc)).to.be.revertedWith("Caller is not the operator");
      await expect(settings.connect(other).setPlanTerms(PLAN)).to.be.revertedWith("Caller is not the operator");
    });
  });

  // ------------------------------------------------------------------
  describe("Changing a listed asset's terms", function () {
    async function listed() {
      const f = await withDelay();
      await list(f.settings, f.cbbtc, BTC);
      return f;
    }

    it("applies tightenings at once", async function () {
      const { settings, cbbtc } = await loadFixture(listed);
      const tighter = { ...BTC, downPaymentBps: 2000n, protectionFeeBps: 60n, maxPlanValue: USDC(25_000), openPlanCap: USDC(1_000_000) };
      await expect(settings.setAssetTerms(cbbtc, tighter))
        .to.emit(settings, "AssetTermsSet");
      const t = await settings.assetTerms(cbbtc);
      expect(t.downPaymentBps).to.equal(2000);
      expect(t.openPlanCap).to.equal(USDC(1_000_000));
    });

    for (const [name, change] of [
      ["lowering the down payment", { downPaymentBps: 1500n, _from: { downPaymentBps: 2000n } }],
      ["lowering the protection fee", { protectionFeeBps: 40n }],
      ["raising the largest plan", { maxPlanValue: USDC(60_000) }],
      ["raising the cap", { openPlanCap: USDC(3_000_000) }],
      ["raising the reserve limit", { reserveLimitBps: 1100n }],
      ["lowering the reserve limit", { reserveLimitBps: 900n }],
    ]) {
      it(`waits on the timelock for ${name}`, async function () {
        const { settings, cbbtc } = await loadFixture(listed);
        if (change._from) { await settings.setAssetTerms(cbbtc, { ...BTC, ...change._from }); }
        const { _from, ...rest } = change;
        const next = { ...BTC, ...(change._from || {}), ...rest };
        await expect(settings.setAssetTerms(cbbtc, next)).to.be.revertedWith("Action was not queued");
        await settings.queueAction(await settings.assetTermsId(cbbtc, next));
        await time.increase(DELAY);
        await settings.setAssetTerms(cbbtc, next);
        const t = await settings.assetTerms(cbbtc);
        expect(t.downPaymentBps).to.equal(next.downPaymentBps);
        expect(t.reserveLimitBps).to.equal(next.reserveLimitBps);
        expect(t.openPlanCap).to.equal(next.openPlanCap);
      });
    }

    it("treats a mix of tightening and loosening as loosening", async function () {
      const { settings, cbbtc } = await loadFixture(listed);
      const mixed = { ...BTC, downPaymentBps: 2500n, openPlanCap: USDC(5_000_000) };
      await expect(settings.setAssetTerms(cbbtc, mixed)).to.be.revertedWith("Action was not queued");
    });

    it("delists at once, refuses new plans, and needs the timelock to relist", async function () {
      const { settings, cbbtc } = await loadFixture(listed);
      expect((await settings.termsFor(cbbtc)).asset.downPaymentBps).to.equal(1500);
      await expect(settings.delist(cbbtc)).to.emit(settings, "AssetDelisted");
      await expect(settings.termsFor(cbbtc)).to.be.revertedWith("Asset is not listed");
      await expect(settings.delist(cbbtc)).to.be.revertedWith("Asset is not listed");
      await expect(settings.setAssetTerms(cbbtc, BTC)).to.be.revertedWith("Action was not queued");
      await list(settings, cbbtc, BTC);
      expect(await settings.isListed(cbbtc)).to.equal(true);
      expect(await settings.assetsEverListed()).to.deep.equal([await cbbtc.getAddress()]);
    });
  });

  // ------------------------------------------------------------------
  describe("Plan-wide terms", function () {
    async function feeAtOnePercent() {
      const f = await withDelay();
      const t = { ...PLAN, protocolFeeBps: 1000n };
      await f.settings.queueAction(await f.settings.planTermsId(t));
      await time.increase(DELAY);
      await f.settings.setPlanTerms(t);
      return f;
    }

    it("waits on the timelock to raise the protocol fee", async function () {
      const { settings } = await loadFixture(withDelay);
      await expect(settings.setPlanTerms({ ...PLAN, protocolFeeBps: 1000n })).to.be.revertedWith("Action was not queued");
    });

    it("lowers the protocol fee at once", async function () {
      const { settings } = await loadFixture(feeAtOnePercent);
      await settings.setPlanTerms({ ...PLAN, protocolFeeBps: 500n });
      expect((await settings.planTerms()).protocolFeeBps).to.equal(500);
    });

    for (const [name, change] of [
      ["a longer grace period", { gracePeriod: 3n * DAY }],
      ["a shorter grace period", { gracePeriod: 1n * DAY }],
      ["a higher late fee", { lateFee: USDC(20) }],
      ["a lower late fee", { lateFee: USDC(5) }],
      ["a different in-kind wait", { inKindWait: 10n * DAY }],
      ["a different keeper bounty", { bountyCapBps: 150n }],
    ]) {
      it(`waits on the timelock for ${name}`, async function () {
        const { settings } = await loadFixture(withDelay);
        const next = { ...PLAN, ...change };
        await expect(settings.setPlanTerms(next)).to.be.revertedWith("Action was not queued");
        await settings.queueAction(await settings.planTermsId(next));
        await time.increase(DELAY);
        await expect(settings.setPlanTerms(next)).to.emit(settings, "PlanTermsSet");
      });
    }

    it("enforces the plan-wide limits", async function () {
      const { settings } = await loadFixture(noDelay);
      const bad = async (t, msg) => expect(settings.setPlanTerms({ ...PLAN, ...t })).to.be.revertedWith(msg);
      await bad({ gracePeriod: 8n * DAY }, "Grace period must be 1 to 7 days");
      await bad({ lateFee: USDC(101) }, "Late fee above $100");
      await bad({ inKindWait: 31n * DAY }, "In-kind wait must be 1 to 30 days");
      await bad({ bountyCapBps: 201n }, "Bounty cap above 2%");
      await bad({ bountyRatePerHourBps: 101n }, "Bounty rate above its cap");
      await bad({ protocolFeeBps: 5001n }, "Protocol fee above half the interest");
    });
  });

  // ------------------------------------------------------------------
  describe("What a new plan copies", function () {
    it("returns the asset terms, plan-wide terms, schedule and policy together", async function () {
      const { settings, cbbtc } = await loadFixture(withDelay);
      await list(settings, cbbtc, BTC);
      const s = await settings.termsFor(cbbtc);
      expect(s.asset.downPaymentBps).to.equal(1500);
      expect(s.asset.protectionFeeBps).to.equal(50);
      expect(s.asset.reserveLimitBps).to.equal(1000);
      expect(s.plan.lateFee).to.equal(USDC(10));
      expect(s.plan.gracePeriod).to.equal(2n * DAY);
      expect(s.instalmentCount).to.equal(3);
      expect(s.instalmentInterval).to.equal(7n * DAY);
      expect(s.revokedPolicy).to.equal(1);
    });

    it("refuses an asset that was never listed", async function () {
      const { settings, weth } = await loadFixture(withDelay);
      await expect(settings.termsFor(weth)).to.be.revertedWith("Asset is not listed");
    });
  });

  // ------------------------------------------------------------------
  describe("Local tests and testnet (zero delay)", function () {
    it("skips the queue, as the other contracts do", async function () {
      const { settings, cbbtc } = await loadFixture(noDelay);
      await settings.setAssetTerms(cbbtc, BTC);
      await settings.setAssetTerms(cbbtc, { ...BTC, openPlanCap: USDC(9_000_000) });
      expect((await settings.assetTerms(cbbtc)).openPlanCap).to.equal(USDC(9_000_000));
    });
  });
});
