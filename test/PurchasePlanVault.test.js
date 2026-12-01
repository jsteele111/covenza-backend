const { expect } = require("chai");
const { ethers } = require("hardhat");
const { loadFixture, time } = require("@nomicfoundation/hardhat-toolbox/network-helpers");

/**
 * Purchase Plan build steps 2 to 4: the plan vault's happy path; default,
 * sale, the payment order and the reserve draw; then the hard cases.
 *
 * Uses the product note's bitcoin example: a $10,000 purchase at $60,000,
 * $1,500 down (15%), an $8,500 loan at 10% a year, three weekly instalments.
 * The note's figures are the test: $32.60 interest in full (scenario 1) and
 * $20.96 when paid off on day 10 after the first instalment (scenario 4).
 *
 * Decisions of 30 November 2026: only the buyer pays; each instalment is a
 * fixed amount; the grace period adds the $10 late fee and no interest; a
 * payment a token refuses is held for its owner.
 *
 * Step 3 (same day): anyone may sell once the grace period ends; interest
 * stops then; the parties may choose a route that pays at least the approved
 * pool; order lender, bounty, protocol fee, buyer; the reserve covers lost
 * principal only, up to 10% of the purchase price; the buyer gets any
 * surplus and never owes more. Sales cost 0.3%, as in the note.
 *
 * Step 4 (1 December 2026): the buyer may catch up until the sale; the lender
 * alone may take payment in the asset 7 days after grace; a revoked (not
 * expired) identity lets the lender sell where the partner's policy says so,
 * holding the surplus under the holding policy; delisting changes nothing for
 * an open plan.
 */
describe("PurchasePlanVault (Purchase Plan steps 2 to 4)", function () {
  const DAY = 24n * 60n * 60n;
  const WEEK = 7n * DAY;
  const USDC = (n) => BigInt(Math.round(n * 100)) * 10_000n;  // dollars, to the cent
  const BTC = (n) => BigInt(Math.round(n * 1e8));

  const PLAN = { gracePeriod: 2n * DAY, lateFee: USDC(10), inKindWait: 7n * DAY,
    bountyRatePerHourBps: 5n, bountyCapBps: 100n, protocolFeeBps: 0n };
  const BTC_TERMS = { listed: true, downPaymentBps: 1500n, protectionFeeBps: 50n, reserveLimitBps: 1000n,
    maxPlanValue: USDC(50_000), openPlanCap: USDC(2_000_000) };
  const snap = (plan = PLAN, revokedPolicy = 1) => ({ asset: BTC_TERMS, plan, instalmentCount: 3, instalmentInterval: WEEK, revokedPolicy });
  const CLAIMS = 7n; // KYC passed, sanctions clear, jurisdiction eligible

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
    const starter = await (await ethers.getContractFactory("MockPlanStarter")).deploy();
    const identity = await (await ethers.getContractFactory("MockPlanIdentity")).deploy();
    await identity.admit(buyer, CLAIMS);

    // The Purchase Plan's own reserve: wired to the factory (here the starter),
    // a draw cap above every asset's limit (the vault applies the asset's own),
    // and draws paid in order until empty (design sheet decision 2).
    const reserve = await (await ethers.getContractFactory("InsurancePool")).deploy(deployer.address, 2000, 0);
    await reserve.queueSetVaultFactory(starter);
    await reserve.setVaultFactory(starter);
    await reserve.setMaxDrawShareBps(10000);

    // Reference price: 1 cbBTC (here 6 decimals) = $60,000.
    await prices.setRate(cbbtc, usdc, 60_000n * 1_000_000n, 1_000_000n);
    // The approved pool fills at the reference price less 0.1% (costs).
    await exec.setFallback(usdc, cbbtc, 999n, 60_000n * 1000n);
    await cbbtc.mint(exec, 1_000n * 1_000_000n);
    await registry.setPool(cbbtc, usdc, 500);

    const template = await (await ethers.getContractFactory("PurchasePlanVault")).deploy(prices, exec, registry, reserve, identity);

    await usdc.mint(deployer, USDC(1_000_000));
    await usdc.mint(exec, USDC(1_000_000));           // the pool's cash side, for sales
    await usdc.connect(deployer).approve(reserve, ethers.MaxUint256);
    await reserve.fund(usdc, USDC(50_000));
    await usdc.mint(buyer, USDC(100_000));
    await usdc.connect(deployer).approve(starter, ethers.MaxUint256);

    async function start({ plan = PLAN, minOut = 1n, route = { target: ethers.ZeroAddress, data: "0x" },
                           down = USDC(1_500), price = USDC(10_000), treasuryAddr = ethers.ZeroAddress, policy = 1 } = {}) {
      const parties = { buyer: buyer.address, lender: lender.address, asset: await cbbtc.getAddress(),
        treasury: treasuryAddr, purchasePrice: price, downPayment: down, aprBps: 1000n, buyerClaims: CLAIMS };
      const tx = await starter.start(template, parties, snap(plan, policy), usdc, route, minOut);
      const rc = await tx.wait();
      const ev = rc.logs.map((l) => { try { return starter.interface.parseLog(l); } catch { return null; } })
        .find((e) => e && e.name === "Started");
      const vault = await ethers.getContractAt("PurchasePlanVault", ev.args.vault);
      await usdc.connect(buyer).approve(vault, ethers.MaxUint256);
      return vault;
    }
    // Moves the market: the reference price, and the pool's sale price 0.3% below it.
    async function setPrice(dollars) {
      await prices.setRate(cbbtc, usdc, BigInt(dollars) * 1_000_000n, 1_000_000n);
      await exec.setFallback(usdc, cbbtc, 10_000n, BigInt(dollars) * 9_970n);
    }
    return { deployer, buyer, lender, treasury, other, usdc, cbbtc, registry, prices, exec, reserve, identity,
      template, starter, start, setPrice };
  }
  const deploy = () => deployWith();
  // A loan currency that can block an address, as USDC can.
  async function blockableUsdc() {
    return deployWith(async () => (await ethers.getContractFactory("MockBlacklistToken")).deploy());
  }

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
        asset: await usdc.getAddress(), treasury: ethers.ZeroAddress, purchasePrice: 1n, downPayment: 0n, aprBps: 1n, buyerClaims: 0n };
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
      // sell() exists only for a default; simulateSale() can be called only by the vault itself.
      expect(writes).to.deep.equal(["claim", "claimHeldSurplus", "initialize", "payInstalment", "payOff",
        "sell", "sellOnRevocation", "simulateSale", "takeInKind"]);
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

    it("after the grace period the plan is in default, but the buyer may still catch up until a sale (step 4)", async function () {
      const { start, buyer, other, usdc, lender } = await loadFixture(deploy);
      const v = await start();
      await time.increaseTo((await v.dueDate(1)) + 2n * DAY + 1n);
      const l0 = await usdc.balanceOf(lender);
      await v.connect(buyer).payInstalment();
      expect((await usdc.balanceOf(lender)) - l0).to.equal(2_833_333_333n + weekInterest(USDC(8_500)) + USDC(10));
      await expect(v.connect(other).sell({ target: ethers.ZeroAddress, data: "0x" }, 0)).to.be.revertedWith("Not in default");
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

    it("a blocked lender: the buyer still pays and the plan goes on; the lender claims later", async function () {
      const { start, buyer, usdc, lender } = await loadFixture(blockableUsdc);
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
      const { start, buyer, usdc, lender, other } = await loadFixture(blockableUsdc);
      const v = await start();
      await usdc.setBlacklisted(lender, true);
      await v.connect(buyer).payInstalment();
      await expect(v.connect(other).claim(usdc)).to.be.revertedWith("Nothing owed");
    });
  });
  // ==================================================================
  // Step 3: default and sale
  // ==================================================================

  const POOL = { target: ethers.ZeroAddress, data: "0x" };
  const DAY9 = 9n * DAY;   // end of week 1's grace period
  // Interest to the end of week 1's grace: 9 days on $8,500 = $20.96.
  const INTEREST_9_DAYS = (USDC(8_500) * 1000n * DAY9) / (10000n * 365n * DAY);
  const OWED_WEEK1 = USDC(8_500) + INTEREST_9_DAYS;

  async function defaultedWeek1(f, price) {
    const v = await f.start();
    await f.setPrice(price);
    await time.increaseTo((await v.startedAt()) + DAY9 + 1n);
    return v;
  }

  describe("Default: when a sale may happen", function () {
    it("not until the grace period has ended, and then by anyone", async function () {
      const f = await loadFixture(deploy);
      const v = await f.start();
      await time.increaseTo((await v.startedAt()) + DAY9 - 1n);
      await expect(v.connect(f.other).sell(POOL, 0)).to.be.revertedWith("Not in default");
      await time.increase(2n);
      await expect(v.connect(f.other).sell(POOL, 0)).to.emit(v, "Defaulted").withArgs(1, (await v.startedAt()) + DAY9);
      expect(await v.state()).to.equal(3); // Sold
    });

    it("never while the plan is up to date, and never twice", async function () {
      const f = await loadFixture(deploy);
      const v = await f.start();
      await time.increaseTo(await v.dueDate(1));
      await v.connect(f.buyer).payInstalment();
      await time.increaseTo((await v.startedAt()) + DAY9 + 1n);   // week 1 paid; week 2 not yet due
      await expect(v.connect(f.other).sell(POOL, 0)).to.be.revertedWith("Not in default");
      await time.increaseTo((await v.dueDate(2)) + 2n * DAY + 1n);
      await v.connect(f.lender).sell(POOL, 0);
      await expect(v.connect(f.lender).sell(POOL, 0)).to.be.revertedWith("Plan is not active");
      await expect(v.connect(f.buyer).payInstalment()).to.be.revertedWith("Plan is not active");
    });

    it("waits while the price cannot be read", async function () {
      const f = await loadFixture(deploy);
      const v = await defaultedWeek1(f, 60_000);
      await f.prices.setUnreadable(f.cbbtc, true);
      await expect(v.connect(f.lender).sell(POOL, 0)).to.be.revertedWith("Price unavailable");
      await f.prices.setUnreadable(f.cbbtc, false);
      await v.connect(f.lender).sell(POOL, 0);
    });

    it("refuses a sale below the reference price less the 2% tolerance", async function () {
      const f = await loadFixture(deploy);
      const v = await defaultedWeek1(f, 60_000);
      await f.exec.setFallback(f.usdc, f.cbbtc, 10_000n, 60_000n * 9_790n); // the pool pays 2.1% under
      await expect(v.connect(f.lender).sell(POOL, 0)).to.be.revertedWith("Sale below the minimum price");
    });

    it("interest stops at the end of the grace period, however late the sale", async function () {
      const f = await loadFixture(deploy);
      const v = await defaultedWeek1(f, 63_000);
      await time.increase(3n * DAY);
      await v.connect(f.lender).sell(POOL, 0);
      expect((await v.sale()).owedToLender).to.equal(OWED_WEEK1);
    });
  });

  describe("The note's scenarios, settled by the contract", function () {
    it("5. misses week 1, price up 5%: sold for $10,458; lender $8,520.96; buyer $1,937.07; reserve nothing", async function () {
      const f = await loadFixture(deploy);
      const v = await defaultedWeek1(f, 63_000);
      const l0 = await f.usdc.balanceOf(f.lender);
      const b0 = await f.usdc.balanceOf(f.buyer);
      const r0 = await f.reserve.reserveOf(f.usdc);
      await expect(v.connect(f.lender).sell(POOL, 0)).to.emit(v, "SoldAfterDefault");

      const s = await v.sale();
      expect(s.soldFor).to.be.closeTo(USDC(10_458), USDC(0.05));
      expect((await f.usdc.balanceOf(f.lender)) - l0).to.equal(OWED_WEEK1);
      expect(OWED_WEEK1).to.be.closeTo(USDC(8_520.96), 10_000n);
      expect((await f.usdc.balanceOf(f.buyer)) - b0).to.be.closeTo(USDC(1_937.07), 10_000n);
      expect(s.buyerReceived).to.equal(s.soldFor - OWED_WEEK1);
      expect(await f.reserve.reserveOf(f.usdc)).to.equal(r0);
      expect(await f.usdc.balanceOf(v)).to.equal(0n);
      expect(await f.cbbtc.balanceOf(v)).to.equal(0n);
    });

    it("6. misses week 2, price down 12%: lender paid in full; buyer about $3,084 (the note's $3,067.89 is corrected)", async function () {
      const f = await loadFixture(deploy);
      const v = await f.start();
      await time.increaseTo(await v.dueDate(1));
      await v.connect(f.buyer).payInstalment();
      await f.setPrice(52_800);
      await time.increaseTo((await v.dueDate(2)) + 2n * DAY + 1n);
      const b0 = await f.usdc.balanceOf(f.buyer);
      await v.connect(f.lender).sell(POOL, 0);

      const bal = USDC(8_500) - 2_833_333_333n;
      const owed = bal + (bal * 1000n * DAY9) / (10000n * 365n * DAY);  // day 7 to day 16
      const s = await v.sale();
      expect(s.owedToLender).to.equal(owed);
      expect(s.soldFor).to.be.closeTo(USDC(8_765), USDC(1));
      expect((await f.usdc.balanceOf(f.buyer)) - b0).to.be.closeTo(USDC(3_084), USDC(1));
    });

    it("7. misses week 1, price down 10%: sold for $8,964; lender paid in full; buyer $443.07", async function () {
      const f = await loadFixture(deploy);
      const v = await defaultedWeek1(f, 54_000);
      const b0 = await f.usdc.balanceOf(f.buyer);
      await v.connect(f.lender).sell(POOL, 0);
      expect((await v.sale()).soldFor).to.be.closeTo(USDC(8_964), USDC(0.5));
      expect((await f.usdc.balanceOf(f.buyer)) - b0).to.be.closeTo(USDC(443.07), USDC(0.05));
      expect((await v.sale()).reserveDrawn).to.equal(0n);
    });

    it("8. misses week 1, price down 25%: sold for $7,470; reserve pays $1,000; lender loses ~$30 of principal and the interest", async function () {
      const f = await loadFixture(deploy);
      const v = await defaultedWeek1(f, 45_000);
      const l0 = await f.usdc.balanceOf(f.lender);
      const b0 = await f.usdc.balanceOf(f.buyer);
      const r0 = await f.reserve.reserveOf(f.usdc);
      await v.connect(f.lender).sell(POOL, 0);

      const s = await v.sale();
      expect(s.soldFor).to.be.closeTo(USDC(7_470), USDC(0.05));
      expect(s.reserveDrawn).to.equal(USDC(1_000));
      expect(r0 - (await f.reserve.reserveOf(f.usdc))).to.equal(USDC(1_000));
      const received = (await f.usdc.balanceOf(f.lender)) - l0;
      expect(received).to.equal(s.soldFor + USDC(1_000));
      expect(USDC(8_500) - received).to.be.closeTo(USDC(29.98), USDC(0.05));   // principal lost
      expect((await f.usdc.balanceOf(f.buyer)) - b0).to.equal(0n);           // nothing, and owes nothing
      expect(await v.interestPaid()).to.equal(0n);                             // the reserve never pays interest
    });

    it("9. misses week 1, price down 40%: sold for $5,976; reserve pays its $1,000 limit; lender bears the rest", async function () {
      const f = await loadFixture(deploy);
      const v = await defaultedWeek1(f, 36_000);
      const l0 = await f.usdc.balanceOf(f.lender);
      await v.connect(f.lender).sell(POOL, 0);
      const s = await v.sale();
      expect(s.soldFor).to.be.closeTo(USDC(5_976), USDC(0.05));
      expect(s.reserveDrawn).to.equal(USDC(1_000));
      expect((await f.usdc.balanceOf(f.lender)) - l0).to.be.closeTo(USDC(6_976), USDC(0.05));
      expect(OWED_WEEK1 - ((await f.usdc.balanceOf(f.lender)) - l0)).to.be.closeTo(USDC(1_544.96), USDC(0.05));
    });

    it("12. the reserve runs short in a crash: draws are paid in order until it is empty", async function () {
      const f = await loadFixture(deploy);
      // Empty the reserve down to $1,500 with a withdrawal, then two plans lose together.
      await f.reserve.queueAdminWithdraw(f.usdc, f.deployer.address, USDC(48_500));
      await f.reserve.adminWithdraw(f.usdc, f.deployer.address, USDC(48_500));
      const a = await f.start();
      const b = await f.start();
      await f.setPrice(36_000);
      await time.increaseTo((await b.startedAt()) + DAY9 + 1n);
      await a.connect(f.lender).sell(POOL, 0);
      await b.connect(f.lender).sell(POOL, 0);
      expect((await a.sale()).reserveDrawn).to.equal(USDC(1_000));
      expect((await b.sale()).reserveDrawn).to.equal(USDC(500));
      expect(await f.reserve.reserveOf(f.usdc)).to.equal(0n);
    });

    it("13. nobody acts: a keeper sells through the approved pool; the bounty comes out of the buyer's surplus", async function () {
      const f = await loadFixture(deploy);
      const v = await f.start();
      await f.setPrice(63_000);
      const graceEnd = (await v.startedAt()) + DAY9;
      await time.setNextBlockTimestamp(graceEnd + 5n * 3600n);         // 5 hours after grace
      const k0 = await f.usdc.balanceOf(f.other);
      await v.connect(f.other).sell(POOL, 0);
      const s = await v.sale();
      expect(s.bounty).to.equal(USDC(25));                                  // 5 x 0.05% of $10,000
      expect((await f.usdc.balanceOf(f.other)) - k0).to.equal(USDC(25));
      expect(s.buyerReceived).to.equal(s.soldFor - OWED_WEEK1 - USDC(25));
    });

    it("13. the bounty stops growing at its 1% cap", async function () {
      const f = await loadFixture(deploy);
      const v = await defaultedWeek1(f, 63_000);
      await time.increase(3n * DAY);
      expect(await v.bountyNow()).to.equal(USDC(100));
      await v.connect(f.other).sell(POOL, 0);
      expect((await v.sale()).bounty).to.equal(USDC(100));
    });

    it("13. in a loss there is nothing after the lender, so a keeper earns nothing", async function () {
      const f = await loadFixture(deploy);
      const v = await defaultedWeek1(f, 45_000);
      await time.increase(3n * DAY);
      await v.connect(f.other).sell(POOL, 0);
      expect((await v.sale()).bounty).to.equal(0n);
      expect((await v.sale()).reserveDrawn).to.equal(USDC(1_000));
    });

    it("the buyer or lender selling pays no bounty", async function () {
      const f = await loadFixture(deploy);
      const v = await defaultedWeek1(f, 63_000);
      await time.increase(3n * DAY);
      await v.connect(f.buyer).sell(POOL, 0);
      expect((await v.sale()).bounty).to.equal(0n);
    });
  });

  describe("Routes after a default", function () {
    async function withAggregator() {
      const f = await deploy();
      const agg = await (await ethers.getContractFactory("MockAggregator")).deploy();
      await f.usdc.mint(agg, USDC(1_000_000));
      const route = async (rateNum, rateDen) => {
        await agg.setRate(rateNum, rateDen);
        const data = agg.interface.encodeFunctionData("swap", [await f.cbbtc.getAddress(), await f.usdc.getAddress(), 166_500n]);
        return { target: await agg.getAddress(), data };
      };
      return { ...f, agg, route };
    }

    it("a keeper may not choose a route", async function () {
      const f = await loadFixture(withAggregator);
      const v = await defaultedWeek1(f, 63_000);
      const r = await f.route(63_000n * 9_980n, 10_000n);
      await expect(v.connect(f.other).sell(r, 0)).to.be.revertedWith("Only the buyer or lender may choose a route");
    });

    it("the buyer may choose a route that pays more than the approved pool, and keeps the difference", async function () {
      const f = await loadFixture(withAggregator);
      const v = await defaultedWeek1(f, 63_000);
      const r = await f.route(63_000n * 9_990n, 10_000n);              // 0.1% cost against the pool's 0.3%
      await v.connect(f.buyer).sell(r, 0);
      const s = await v.sale();
      expect(s.via).to.equal(await f.agg.getAddress());
      expect(s.soldFor).to.equal((166_500n * 63_000n * 9_990n) / 10_000n);
    });

    it("the lender may not sell the buyer's asset through a route that pays less than the approved pool", async function () {
      const f = await loadFixture(withAggregator);
      const v = await defaultedWeek1(f, 63_000);
      const r = await f.route(63_000n * 9_950n, 10_000n);              // within the 2% floor, below the pool
      await expect(v.connect(f.lender).sell(r, 0)).to.be.revertedWith("Sale below the minimum price");
    });

    it("an aggregator that calls back into the vault mid-sale is refused", async function () {
      const f = await loadFixture(withAggregator);
      const v = await defaultedWeek1(f, 63_000);
      const r = await f.route(63_000n * 9_990n, 10_000n);
      await f.agg.setVault(v);
      await f.agg.setMode(3);
      await expect(v.connect(f.buyer).sell(r, 0)).to.be.reverted;
    });

    it("only the vault can run its own sale simulation", async function () {
      const f = await loadFixture(withAggregator);
      const v = await defaultedWeek1(f, 63_000);
      await expect(v.connect(f.other).simulateSale(1n, POOL)).to.be.revertedWith("Only the vault itself");
    });
  });

  describe("After a sale: protocol fee and refused payments", function () {
    it("a protocol fee takes its share of the interest only", async function () {
      const f = await loadFixture(deploy);
      const v = await f.start({ plan: { ...PLAN, protocolFeeBps: 1000n }, treasuryAddr: f.treasury.address });
      await f.setPrice(63_000);
      await time.increaseTo((await v.startedAt()) + DAY9 + 1n);
      const l0 = await f.usdc.balanceOf(f.lender);
      await v.connect(f.lender).sell(POOL, 0);
      expect(await f.usdc.balanceOf(f.treasury)).to.equal(INTEREST_9_DAYS / 10n);
      expect((await f.usdc.balanceOf(f.lender)) - l0).to.equal(OWED_WEEK1 - INTEREST_9_DAYS / 10n);
    });

    it("a blocked buyer (scenario 5): the lender is paid, and the surplus is held for the buyer alone", async function () {
      const f = await loadFixture(blockableUsdc);
      const a = await f.start();
      await f.setPrice(63_000);
      await time.increaseTo((await a.startedAt()) + DAY9 + 1n);
      await f.usdc.setBlacklisted(f.buyer, true);
      const l0 = await f.usdc.balanceOf(f.lender);
      await a.connect(f.lender).sell(POOL, 0);
      expect((await f.usdc.balanceOf(f.lender)) - l0).to.equal(OWED_WEEK1);
      expect(await a.owed(f.usdc, f.buyer)).to.equal((await a.sale()).buyerReceived);
      await expect(a.connect(f.lender).claim(f.usdc)).to.be.revertedWith("Nothing owed");
      await expect(a.connect(f.buyer).claim(f.usdc)).to.be.revertedWith("Token transfer failed");
      await f.usdc.setBlacklisted(f.buyer, false);
      await a.connect(f.buyer).claim(f.usdc);
      expect(await a.owed(f.usdc, f.buyer)).to.equal(0n);
    });

    it("a blocked lender in a loss: the sale and the reserve draw are held for the lender", async function () {
      const f = await loadFixture(blockableUsdc);
      const v = await f.start();
      await f.setPrice(45_000);
      await time.increaseTo((await v.startedAt()) + DAY9 + 1n);
      await f.usdc.setBlacklisted(f.lender, true);
      await v.connect(f.other).sell(POOL, 0);
      const s = await v.sale();
      expect(await v.owed(f.usdc, f.lender)).to.equal(s.soldFor + USDC(1_000));
      await f.usdc.setBlacklisted(f.lender, false);
      await v.connect(f.lender).claim(f.usdc);
      expect(await v.owed(f.usdc, f.lender)).to.equal(0n);
    });
  });
  // ==================================================================
  // Step 4: the hard cases
  // ==================================================================

  describe("Catch-up until the sale (scenario 11)", function () {
    it("pays off after the grace period, and the asset is delivered", async function () {
      const f = await loadFixture(deploy);
      const v = await f.start();
      await time.increaseTo((await v.startedAt()) + DAY9 + 3n * DAY);
      await v.connect(f.buyer).payOff();
      expect(await v.state()).to.equal(2);
      expect(await f.cbbtc.balanceOf(f.buyer)).to.equal(166_500n);
    });

    it("while the price cannot be read nobody can sell, so the buyer can always catch up", async function () {
      const f = await loadFixture(deploy);
      const v = await f.start();
      await time.increaseTo((await v.startedAt()) + DAY9 + 1n);
      await f.prices.setUnreadable(f.cbbtc, true);
      await expect(v.connect(f.lender).sell(POOL, 0)).to.be.revertedWith("Price unavailable");
      await expect(v.connect(f.other).sell(POOL, 0)).to.be.revertedWith("Price unavailable");
      await time.increase(2n * DAY);
      await v.connect(f.buyer).payInstalment();
      expect(await v.instalmentsPaid()).to.equal(1);
    });

    it("once the asset is sold, the default is final", async function () {
      const f = await loadFixture(deploy);
      const v = await defaultedWeek1(f, 63_000);
      await v.connect(f.lender).sell(POOL, 0);
      await expect(v.connect(f.buyer).payInstalment()).to.be.revertedWith("Plan is not active");
      await expect(v.connect(f.buyer).payOff()).to.be.revertedWith("Plan is not active");
    });
  });

  describe("Payment in the asset when a sale cannot complete (scenario 10)", function () {
    async function stuck(f, price) {
      const v = await defaultedWeek1(f, price);
      await f.exec.setFallback(f.usdc, f.cbbtc, 10_000n, BigInt(price) * 9_000n);   // the pool now pays 10% under: no sale
      await expect(v.connect(f.lender).sell(POOL, 0)).to.be.revertedWith("Sale below the minimum price");
      return v;
    }

    it("opens 7 days after the grace period, to the lender only", async function () {
      const f = await loadFixture(deploy);
      const v = await stuck(f, 60_000);
      const opens = (await v.startedAt()) + DAY9 + 7n * DAY;
      expect(await v.inKindOpensAt()).to.equal(opens);
      await time.increaseTo(opens - 2n);
      await expect(v.connect(f.lender).takeInKind()).to.be.revertedWith("Payment in the asset is not open yet");
      await time.increaseTo(opens);
      await expect(v.connect(f.other).takeInKind()).to.be.revertedWith("Only the lender");
      await expect(v.connect(f.buyer).takeInKind()).to.be.revertedWith("Only the lender");
      await expect(v.connect(f.lender).takeInKind()).to.emit(v, "PaidInKind");
      expect(await v.state()).to.equal(4); // PaidInKind
    });

    it("the lender takes what it is owed at the reference price, rounded up; the buyer gets the rest; no reserve draw", async function () {
      const f = await loadFixture(deploy);
      const v = await stuck(f, 60_000);
      await time.increaseTo(await v.inKindOpensAt());
      const r0 = await f.reserve.reserveOf(f.usdc);
      await v.connect(f.lender).takeInKind();
      const toLender = await f.cbbtc.balanceOf(f.lender);
      const toBuyer = await f.cbbtc.balanceOf(f.buyer);
      expect(toLender + toBuyer).to.equal(166_500n);
      // $60,000 a cbBTC (6 decimals here): the lender's share is worth at least what it is owed, by less than a unit.
      expect(toLender * 60_000n).to.be.gte(OWED_WEEK1);
      expect((toLender - 1n) * 60_000n).to.be.lt(OWED_WEEK1);
      expect(toBuyer).to.be.gt(0n);
      expect(await f.reserve.reserveOf(f.usdc)).to.equal(r0);
    });

    it("worth less than is owed: all of it goes to the lender, still no reserve draw", async function () {
      const f = await loadFixture(deploy);
      const v = await stuck(f, 45_000);
      await time.increaseTo(await v.inKindOpensAt());
      const r0 = await f.reserve.reserveOf(f.usdc);
      await v.connect(f.lender).takeInKind();
      expect(await f.cbbtc.balanceOf(f.lender)).to.equal(166_500n);
      expect(await f.cbbtc.balanceOf(f.buyer)).to.equal(0n);
      expect(await f.reserve.reserveOf(f.usdc)).to.equal(r0);
    });

    it("no readable price: all of it goes to the lender while anything is owed", async function () {
      const f = await loadFixture(deploy);
      const v = await defaultedWeek1(f, 60_000);
      await f.prices.setUnreadable(f.cbbtc, true);
      await time.increaseTo(await v.inKindOpensAt());
      await v.connect(f.lender).takeInKind();
      expect(await f.cbbtc.balanceOf(f.lender)).to.equal(166_500n);
    });

    it("a cash sale stays possible in the meantime, and whichever happens first closes the plan", async function () {
      const f = await loadFixture(deploy);
      const v = await stuck(f, 60_000);
      await time.increaseTo(await v.inKindOpensAt());
      await f.exec.setFallback(f.usdc, f.cbbtc, 10_000n, 60_000n * 9_970n);         // the pool recovers
      await v.connect(f.other).sell(POOL, 0);
      await expect(v.connect(f.lender).takeInKind()).to.be.revertedWith("Plan is not active");
    });

    it("an issuer-blocked buyer: the buyer's share of the asset is held for them", async function () {
      const f = await loadFixture(deploy);
      const v = await stuck(f, 60_000);
      await time.increaseTo(await v.inKindOpensAt());
      await f.cbbtc.setBlacklisted(f.buyer, true);
      await v.connect(f.lender).takeInKind();
      expect(await v.owed(f.cbbtc, f.buyer)).to.equal(166_500n - (await f.cbbtc.balanceOf(f.lender)));
    });
  });

  describe("Revoked identity (scenario 14), by the partner's policy", function () {
    it("policy 'run to the end': nothing happens", async function () {
      const f = await loadFixture(deploy);
      const v = await f.start({ policy: 0 });
      await f.identity.revoke(f.buyer);
      await expect(v.connect(f.lender).sellOnRevocation(POOL, 0)).to.be.revertedWith("Policy is to run to the end");
    });

    it("an expired attestation is not a revocation: an on-time plan cannot be sold", async function () {
      const f = await loadFixture(deploy);
      const v = await f.start();
      await f.identity.expire(f.buyer);
      expect(await v.isRevoked()).to.equal(false);
      await expect(v.connect(f.lender).sellOnRevocation(POOL, 0)).to.be.revertedWith("Buyer's identity is not revoked");
    });

    it("policy 'default and pay surplus': only the lender may sell; no bounty; interest to the day; surplus to the buyer", async function () {
      const f = await loadFixture(deploy);
      const v = await f.start();
      await f.setPrice(63_000);
      await f.identity.revoke(f.buyer);
      await expect(v.connect(f.other).sellOnRevocation(POOL, 0)).to.be.revertedWith("Only the lender");
      await time.setNextBlockTimestamp((await v.startedAt()) + 3n * DAY);
      const b0 = await f.usdc.balanceOf(f.buyer);
      await expect(v.connect(f.lender).sellOnRevocation(POOL, 0)).to.emit(v, "SoldOnRevocation");
      const s = await v.sale();
      const owed = USDC(8_500) + (USDC(8_500) * 1000n * 3n * DAY) / (10000n * 365n * DAY);
      expect(s.owedToLender).to.equal(owed);
      expect(s.bounty).to.equal(0n);
      expect((await f.usdc.balanceOf(f.buyer)) - b0).to.equal(s.soldFor - owed);
      expect(await v.state()).to.equal(3);
    });

    it("interest stops at the end of an overdue grace period, as on a default", async function () {
      const f = await loadFixture(deploy);
      const v = await defaultedWeek1(f, 63_000);
      await f.identity.revoke(f.buyer);
      await time.increase(3n * DAY);
      await v.connect(f.lender).sellOnRevocation(POOL, 0);
      expect((await v.sale()).owedToLender).to.equal(OWED_WEEK1);
    });

    it("policy 'default and hold surplus': held until the buyer passes the identity check again", async function () {
      const f = await loadFixture(deploy);
      const v = await f.start({ policy: 2 });
      await f.setPrice(63_000);
      await f.identity.revoke(f.buyer);
      const b0 = await f.usdc.balanceOf(f.buyer);
      await expect(v.connect(f.lender).sellOnRevocation(POOL, 0)).to.emit(v, "SurplusHeldForIdentity");
      const held = await v.heldForIdentity();
      expect(held).to.equal((await v.sale()).buyerReceived);
      expect(await f.usdc.balanceOf(f.buyer)).to.equal(b0);
      expect(await f.usdc.balanceOf(v)).to.equal(held);

      await expect(v.connect(f.buyer).claimHeldSurplus()).to.be.revertedWith("Buyer must pass the identity check again");
      await expect(v.connect(f.lender).claimHeldSurplus()).to.be.revertedWith("Only the buyer");
      await f.identity.admit(f.buyer, CLAIMS);
      await expect(v.connect(f.buyer).claimHeldSurplus()).to.emit(v, "HeldSurplusReleased");
      expect((await f.usdc.balanceOf(f.buyer)) - b0).to.equal(held);
      await expect(v.connect(f.buyer).claimHeldSurplus()).to.be.revertedWith("Nothing held");
    });
  });

  describe("Delisting mid-plan (scenario 16)", function () {
    it("stops new plans, but an open plan keeps its terms and runs to the end", async function () {
      const f = await loadFixture(deploy);
      const settings = await (await ethers.getContractFactory("PlanAssetSettings")).deploy(
        f.deployer.address, 0, f.usdc, 3, WEEK, 1, f.registry, f.prices, PLAN);
      await settings.setAssetTerms(f.cbbtc, BTC_TERMS);
      const v = await f.start();
      await settings.delist(f.cbbtc);
      await expect(settings.termsFor(f.cbbtc)).to.be.revertedWith("Asset is not listed");

      expect((await v.terms()).asset.listed).to.equal(true);
      await time.increaseTo(await v.dueDate(1));
      await v.connect(f.buyer).payInstalment();
      await time.increaseTo(await v.dueDate(2));
      await v.connect(f.buyer).payOff();
      expect(await f.cbbtc.balanceOf(f.buyer)).to.equal(166_500n);
    });

    it("an open plan in a delisted asset can still be sold after a default", async function () {
      const f = await loadFixture(deploy);
      const settings = await (await ethers.getContractFactory("PlanAssetSettings")).deploy(
        f.deployer.address, 0, f.usdc, 3, WEEK, 1, f.registry, f.prices, PLAN);
      await settings.setAssetTerms(f.cbbtc, BTC_TERMS);
      const v = await defaultedWeek1(f, 63_000);
      await settings.delist(f.cbbtc);
      await v.connect(f.lender).sell(POOL, 0);
      expect((await v.sale()).owedToLender).to.equal(OWED_WEEK1);
    });
  });
});
