const { expect } = require("chai");
const { ethers } = require("hardhat");
const { loadFixture, time } = require("@nomicfoundation/hardhat-toolbox/network-helpers");

/**
 * Purchase Plan build step 2: the plan vault's happy path.
 *
 * Uses the product note's bitcoin example: a $10,000 purchase at $60,000,
 * $1,500 down (15%), an $8,500 loan at 10% a year, three weekly instalments.
 * The note's figures are the test: $32.60 interest in full (scenario 1) and
 * $20.96 when paid off on day 10 after the first instalment (scenario 4).
 *
 * Decisions of 30 November 2026: only the buyer pays; each instalment is a
 * fixed amount; the grace period adds the $10 late fee and no interest; a
 * payment a token refuses is held for its owner.
 */
describe("PurchasePlanVault (Purchase Plan step 2: happy path)", function () {
  const DAY = 24n * 60n * 60n;
  const WEEK = 7n * DAY;
  const USDC = (n) => BigInt(Math.round(n * 100)) * 10_000n;  // dollars, to the cent
  const BTC = (n) => BigInt(Math.round(n * 1e8));

  const PLAN = { gracePeriod: 2n * DAY, lateFee: USDC(10), inKindWait: 7n * DAY,
    bountyRatePerHourBps: 5n, bountyCapBps: 100n, protocolFeeBps: 0n };
  const BTC_TERMS = { listed: true, downPaymentBps: 1500n, protectionFeeBps: 50n, reserveLimitBps: 1000n,
    maxPlanValue: USDC(50_000), openPlanCap: USDC(2_000_000) };
  const snap = (plan = PLAN) => ({ asset: BTC_TERMS, plan, instalmentCount: 3, instalmentInterval: WEEK, revokedPolicy: 1 });

  // Interest the vault charges for one week on a balance, exactly as it computes it.
  const weekInterest = (bal) => (bal * 1000n * WEEK) / (10000n * 365n * DAY);

  async function deployWith(usdcFactory) {
    const [deployer, buyer, lender, treasury, other] = await ethers.getSigners();
    const Mock = await ethers.getContractFactory("MockERC20");
    const usdc = usdcFactory ? await usdcFactory() : await Mock.deploy("Test USDC", "tUSDC", 6);
    const cbbtc = await (await ethers.getContractFactory("MockBlacklistToken")).deploy(); // can block a delivery
    const registry = await (await ethers.getContractFactory("MockPlanRegistry")).deploy();
    const prices = await (await ethers.getContractFactory("MockPriceRouter")).deploy();
    const exec = await (await ethers.getContractFactory("MockSwapExecutor")).deploy();

    // Reference price: 1 cbBTC (here 6 decimals) = $60,000.
    await prices.setRate(cbbtc, usdc, 60_000n * 1_000_000n, 1_000_000n);
    // The approved pool fills at the reference price less 0.1% (costs).
    await exec.setFallback(usdc, cbbtc, 999n, 60_000n * 1000n);
    await cbbtc.mint(exec, 1_000n * 1_000_000n);
    await registry.setPool(cbbtc, usdc, 500);

    const template = await (await ethers.getContractFactory("PurchasePlanVault")).deploy(prices, exec, registry);
    const starter = await (await ethers.getContractFactory("MockPlanStarter")).deploy();

    await usdc.mint(deployer, USDC(1_000_000));
    await usdc.mint(buyer, USDC(100_000));
    await usdc.connect(deployer).approve(starter, ethers.MaxUint256);

    async function start({ plan = PLAN, minOut = 1n, route = { target: ethers.ZeroAddress, data: "0x" },
                           down = USDC(1_500), price = USDC(10_000), treasuryAddr = ethers.ZeroAddress } = {}) {
      const parties = { buyer: buyer.address, lender: lender.address, asset: await cbbtc.getAddress(),
        treasury: treasuryAddr, purchasePrice: price, downPayment: down, aprBps: 1000n };
      const tx = await starter.start(template, parties, snap(plan), usdc, route, minOut);
      const rc = await tx.wait();
      const ev = rc.logs.map((l) => { try { return starter.interface.parseLog(l); } catch { return null; } })
        .find((e) => e && e.name === "Started");
      const vault = await ethers.getContractAt("PurchasePlanVault", ev.args.vault);
      await usdc.connect(buyer).approve(vault, ethers.MaxUint256);
      return vault;
    }
    return { deployer, buyer, lender, treasury, other, usdc, cbbtc, registry, prices, exec, template, starter, start };
  }
  const deploy = () => deployWith();

  // ------------------------------------------------------------------
  describe("Day 0: the purchase", function () {
    it("buys the asset with the down payment and the loan together", async function () {
      const { start, cbbtc, usdc } = await loadFixture(deploy);
      const v = await start();
      // $10,000 at $60,000 less 0.1% = 0.1665 cbBTC, as in the note.
      expect(await v.assetHeld()).to.equal(166_500n);
      expect(await cbbtc.balanceOf(v)).to.equal(166_500n);
      expect(await usdc.balanceOf(v)).to.equal(0n);
      expect(await v.loan()).to.equal(USDC(8_500));
      expect(await v.balance()).to.equal(USDC(8_500));
      expect(await v.state()).to.equal(1); // Active
      const t = await v.terms();
      expect(t.asset.downPaymentBps).to.equal(1500);
      expect(t.plan.lateFee).to.equal(USDC(10));
    });

    it("refuses a purchase too far below the reference price, and undoes everything", async function () {
      const { start, exec, usdc, cbbtc, deployer } = await loadFixture(deploy);
      await exec.setFallback(usdc, cbbtc, 985n, 60_000n * 1000n); // 1.5% short; the limit is 1%
      const before = await usdc.balanceOf(deployer);
      await expect(start()).to.be.revertedWith("Execution too far below the reference price");
      expect(await usdc.balanceOf(deployer)).to.equal(before);
    });

    it("refuses when the buyer's own minimum is not met", async function () {
      const { start } = await loadFixture(deploy);
      await expect(start({ minOut: 166_501n })).to.be.revertedWith("Received less than minimum");
    });

    it("refuses when the price cannot be read, or there is no approved pool", async function () {
      const { start, prices, exec, cbbtc, usdc } = await loadFixture(deploy);
      await prices.setUnreadable(cbbtc, true);
      await expect(start()).to.be.revertedWith("Price unavailable");
      await prices.setUnreadable(cbbtc, false);
      await exec.clearFallback(usdc, cbbtc);
      await expect(start()).to.be.revertedWith("No approved pool for this asset");
    });

    it("refuses a down payment below the asset's minimum", async function () {
      const { start } = await loadFixture(deploy);
      await expect(start({ down: USDC(1_499.99) })).to.be.revertedWith("Down payment below the asset's minimum");
    });

    it("can be set up only once, and the template never", async function () {
      const { start, template, usdc } = await loadFixture(deploy);
      const v = await start();
      const p = { buyer: ethers.Wallet.createRandom().address, lender: ethers.Wallet.createRandom().address,
        asset: await usdc.getAddress(), treasury: ethers.ZeroAddress, purchasePrice: 1n, downPayment: 0n, aprBps: 1n };
      const r = { target: ethers.ZeroAddress, data: "0x" };
      await expect(v.initialize(p, snap(), usdc, r, 1n)).to.be.revertedWith("Already initialised");
      await expect(template.initialize(p, snap(), usdc, r, 1n)).to.be.revertedWith("Already initialised");
    });

    it("has no way to trade the asset during the plan", async function () {
      const { template } = await loadFixture(deploy);
      // Every function that can change anything, and nothing else: none moves the asset except delivery.
      const writes = template.interface.fragments
        .filter((f) => f.type === "function" && !["view", "pure"].includes(f.stateMutability))
        .map((f) => f.name).sort();
      expect(writes).to.deep.equal(["claim", "initialize", "payInstalment", "payOff"]);
    });
  });

  // ------------------------------------------------------------------
  describe("Scenario 1: paid in full", function () {
    it("three instalments on their due dates: the lender gets $8,500 plus $32.60, the buyer gets the asset", async function () {
      const { start, usdc, cbbtc, buyer, lender } = await loadFixture(deploy);
      const v = await start();
      const lender0 = await usdc.balanceOf(lender);
      const buyer0 = await usdc.balanceOf(buyer);

      const balances = [USDC(8_500), USDC(8_500) - 2_833_333_333n, USDC(8_500) - 2n * 2_833_333_333n];
      for (let i = 1; i <= 3; i++) {
        await time.increaseTo((await v.dueDate(i)) - 1n);
        const n = await v.nextInstalment();
        expect(n.number).to.equal(i);
        expect(n.interest).to.equal(weekInterest(balances[i - 1]));
        expect(n.lateFee).to.equal(0n);
        await expect(v.connect(buyer).payInstalment()).to.emit(v, "InstalmentPaid");
      }

      const interest = (await usdc.balanceOf(lender)) - lender0 - USDC(8_500);
      expect(interest).to.equal(await v.interestPaid());
      expect(interest).to.be.closeTo(USDC(32.60), 10_000n);           // $32.60, to the cent
      expect(buyer0 - (await usdc.balanceOf(buyer))).to.equal(USDC(8_500) + interest);

      expect(await v.state()).to.equal(2); // PaidOff
      expect(await cbbtc.balanceOf(buyer)).to.equal(166_500n);
      expect(await cbbtc.balanceOf(v)).to.equal(0n);
      expect(await usdc.balanceOf(v)).to.equal(0n);
    });

    it("paying an instalment early costs the same as on the due date", async function () {
      const { start, buyer, usdc, lender } = await loadFixture(deploy);
      const v = await start();
      const l0 = await usdc.balanceOf(lender);
      await v.connect(buyer).payInstalment(); // day 0
      expect((await usdc.balanceOf(lender)) - l0).to.equal(2_833_333_333n + weekInterest(USDC(8_500)));
    });

    it("refuses anyone but the buyer, and anything after the plan is paid off", async function () {
      const { start, buyer, other, lender } = await loadFixture(deploy);
      const v = await start();
      await expect(v.connect(other).payInstalment()).to.be.revertedWith("Only the buyer");
      await expect(v.connect(lender).payOff()).to.be.revertedWith("Only the buyer");
      await v.connect(buyer).payOff();
      await expect(v.connect(buyer).payInstalment()).to.be.revertedWith("Plan is not active");
      await expect(v.connect(buyer).payOff()).to.be.revertedWith("Plan is not active");
    });
  });

  // ------------------------------------------------------------------
  describe("Late payment", function () {
    it("within the 2-day grace period: the $10 late fee goes to the lender, and no extra interest", async function () {
      const { start, buyer, usdc, lender } = await loadFixture(deploy);
      const v = await start();
      await time.increaseTo((await v.dueDate(1)) + DAY);
      const n = await v.nextInstalment();
      expect(n.lateFee).to.equal(USDC(10));
      expect(n.interest).to.equal(weekInterest(USDC(8_500)));
      const l0 = await usdc.balanceOf(lender);
      await v.connect(buyer).payInstalment();
      expect((await usdc.balanceOf(lender)) - l0).to.equal(2_833_333_333n + weekInterest(USDC(8_500)) + USDC(10));
      expect(await v.lateFeesPaid()).to.equal(USDC(10));
    });

    it("after the grace period the instalment cannot be paid (default and sale are step 3)", async function () {
      const { start, buyer } = await loadFixture(deploy);
      const v = await start();
      await time.increaseTo((await v.dueDate(1)) + 2n * DAY + 1n);
      await expect(v.connect(buyer).payInstalment()).to.be.revertedWith("Past the grace period");
      await expect(v.connect(buyer).payOff()).to.be.revertedWith("Past the grace period");
    });
  });

  // ------------------------------------------------------------------
  describe("Scenario 4: early payoff", function () {
    it("on day 10 after the first instalment: $5,666.67 plus interest to date, $20.96 interest in all", async function () {
      const { start, buyer, usdc, lender, cbbtc } = await loadFixture(deploy);
      const v = await start();
      await time.increaseTo(await v.dueDate(1));
      await v.connect(buyer).payInstalment();

      const t0 = await v.startedAt();
      await time.setNextBlockTimestamp(t0 + 10n * DAY);
      const l0 = await usdc.balanceOf(lender);
      await expect(v.connect(buyer).payOff()).to.emit(v, "PaidOffEarly");
      const paid = (await usdc.balanceOf(lender)) - l0;

      const bal = USDC(8_500) - 2_833_333_333n;
      expect(paid).to.equal(bal + (bal * 1000n * 3n * DAY) / (10000n * 365n * DAY));
      expect(await v.interestPaid()).to.be.closeTo(USDC(20.96), 10_000n);
      expect(await cbbtc.balanceOf(buyer)).to.equal(166_500n);
    });

    it("before any instalment: interest only for the days that have passed", async function () {
      const { start, buyer } = await loadFixture(deploy);
      const v = await start();
      await time.setNextBlockTimestamp((await v.startedAt()) + 3n * DAY);
      await v.connect(buyer).payOff();
      expect(await v.interestPaid()).to.equal((USDC(8_500) * 1000n * 3n * DAY) / (10000n * 365n * DAY));
    });

    it("after paying the next instalment ahead of time: no further interest", async function () {
      const { start, buyer } = await loadFixture(deploy);
      const v = await start();
      await v.connect(buyer).payInstalment();     // week 1, paid on day 0
      await time.increase(2n * DAY);
      const p = await v.payOffAmount();
      expect(p.interest).to.equal(0n);
      expect(p.principalPart).to.equal(USDC(8_500) - 2_833_333_333n);
    });

    it("while an instalment is overdue within grace: the late fee applies too", async function () {
      const { start } = await loadFixture(deploy);
      const v = await start();
      await time.increaseTo((await v.dueDate(1)) + DAY);
      expect((await v.payOffAmount()).lateFee).to.equal(USDC(10));
    });
  });

  // ------------------------------------------------------------------
  describe("Protocol fee (configurable, zero at launch)", function () {
    it("at zero, the lender receives all the interest", async function () {
      const { start, buyer } = await loadFixture(deploy);
      const v = await start();
      await v.connect(buyer).payInstalment();
      expect(await v.protocolFeesPaid()).to.equal(0n);
    });

    it("if set, the treasury gets its share of the interest only, never of the loan or the late fee", async function () {
      const { start, buyer, usdc, lender, treasury } = await loadFixture(deploy);
      const v = await start({ plan: { ...PLAN, protocolFeeBps: 1000n }, treasuryAddr: treasury.address });
      await time.increaseTo((await v.dueDate(1)) + DAY);
      const l0 = await usdc.balanceOf(lender);
      await v.connect(buyer).payInstalment();
      const interest = weekInterest(USDC(8_500));
      expect(await usdc.balanceOf(treasury)).to.equal(interest / 10n);
      expect((await usdc.balanceOf(lender)) - l0).to.equal(2_833_333_333n + interest - interest / 10n + USDC(10));
    });

    it("refuses a protocol fee with no treasury to pay it to", async function () {
      const { start } = await loadFixture(deploy);
      await expect(start({ plan: { ...PLAN, protocolFeeBps: 1000n } })).to.be.revertedWith("Protocol fee needs a treasury");
    });
  });

  // ------------------------------------------------------------------
  describe("A token that refuses a payment never stops the plan", function () {
    async function blockable() {
      return deployWith(async () => (await ethers.getContractFactory("MockBlacklistToken")).deploy());
    }

    it("a blocked lender: the buyer still pays and the plan goes on; the lender claims later", async function () {
      const { start, buyer, usdc, lender } = await loadFixture(blockable);
      const v = await start();
      await usdc.setBlacklisted(lender, true);
      await expect(v.connect(buyer).payInstalment()).to.emit(v, "PaymentDeferred");
      const held = await v.owed(usdc, lender);
      expect(held).to.equal(2_833_333_333n + weekInterest(USDC(8_500)));
      expect(await v.instalmentsPaid()).to.equal(1);

      await expect(v.connect(lender).claim(usdc)).to.be.revertedWith("Token transfer failed");
      await usdc.setBlacklisted(lender, false);
      await expect(v.connect(lender).claim(usdc)).to.emit(v, "Claimed");
      expect(await v.owed(usdc, lender)).to.equal(0n);
      await expect(v.connect(lender).claim(usdc)).to.be.revertedWith("Nothing owed");
    });

    it("a blocked delivery (the issuer blocks the buyer's address): the plan closes and the asset is held for the buyer", async function () {
      const { start, buyer, cbbtc } = await loadFixture(deploy);
      const v = await start();
      await cbbtc.setBlacklisted(buyer, true);
      await expect(v.connect(buyer).payOff()).to.emit(v, "PaymentDeferred");
      expect(await v.state()).to.equal(2);
      expect(await v.owed(cbbtc, buyer)).to.equal(166_500n);
      await cbbtc.setBlacklisted(buyer, false);
      await v.connect(buyer).claim(cbbtc);
      expect(await cbbtc.balanceOf(buyer)).to.equal(166_500n);
    });

    it("nobody else can claim what is held for someone", async function () {
      const { start, buyer, usdc, lender, other } = await loadFixture(blockable);
      const v = await start();
      await usdc.setBlacklisted(lender, true);
      await v.connect(buyer).payInstalment();
      await expect(v.connect(other).claim(usdc)).to.be.revertedWith("Nothing owed");
    });
  });
});
