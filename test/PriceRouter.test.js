const { expect } = require("chai");
const { time } = require("@nomicfoundation/hardhat-toolbox/network-helpers");
const { ethers } = require("hardhat");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { setupCarryPool } = require("../scripts/setup-sepolia-carry-pool");
const { deployCarry, loadChainFile } = require("../scripts/deploy-ethereum-carry");
const { readPending, writePending } = require("../scripts/lib/timelock");

/**
 * Aggregator build step 2: contracts/PriceRouter.sol (NOT AUDITED).
 *
 * Runs against a real Uniswap V3 pool (twstETH/tWETH at 1.25, 0.01%, 1,801
 * history slots) approved in a real AssetRegistry by the deploy script, with
 * stand-in Chainlink feeds. Feeds are refreshed after each jump in time,
 * since a real feed keeps updating.
 *
 * Decisions (28 Nov 2026): matched pairs are priced directly as a pair (pool
 * average, cross-checked against a market feed times the on-chain rate, 0.5%
 * gap); other tokens in dollars (3% market-check gap); a loan asset without a
 * feed counts as $1 only while the market agrees within 2%.
 */
describe("PriceRouter (aggregator build step 2, NOT AUDITED)", function () {
  this.timeout(600_000);
  const NET = "hardhat";
  const E = ethers.parseEther;
  const DAY = 86400;
  const ROUTER_DELAY = DAY;
  const quiet = () => {};
  const SEL = ethers.id("stEthPerToken()").slice(0, 10);

  let deployer, other, chainFile, addressesPath, setup, d, record, weth, wst, usd6;
  let Feed, ethUsd, wstUsd, usdUsd, stEthEth, rate, router;

  const feed = (f, maxAge = 3600, min = 0n, max = 0n) => ({ feed: f, maxAge, minAnswer: min, maxAnswer: max });
  const noFeed = { feed: ethers.ZeroAddress, maxAge: 0, minAnswer: 0, maxAnswer: 0 };
  // Real feeds keep updating; after a jump in time, give each its current answer again.
  const refresh = async () => { for (const f of [ethUsd, wstUsd, usdUsd, stEthEth]) await f.setAnswer(await f.answer()); };
  const deployRouter = async (delay = ROUTER_DELAY) => {
    const PR = await ethers.getContractFactory("PriceRouter", { libraries: { UniswapTwap: record.uniswapTwapLibrary } });
    return PR.deploy(deployer.address, record.assetRegistry, delay);
  };
  const queueAndWait = async (r, method, args) => {
    const data = r.interface.encodeFunctionData(method, args);
    await r.queueAction(ethers.keccak256(data));
    await time.increase(ROUTER_DELAY + 1);
    await refresh();
  };

  before(async function () {
    [deployer, other] = await ethers.getSigners();
    const stamp = Date.now();
    chainFile = path.join(os.tmpdir(), `covenza-chain-pr-${stamp}.json`);
    addressesPath = path.join(os.tmpdir(), `covenza-addresses-pr-${stamp}.json`);
    setup = await setupCarryPool({ ethers, deployer, outPath: chainFile, log: quiet });
    await time.increase(1860);
    d = await deployCarry({
      ethers, deployer, network: NET, chain: loadChainFile(chainFile), timelockDelay: 3600, addressesPath,
      attesterKey: deployer.address, treasury: deployer.address, log: quiet,
    });
    record = JSON.parse(fs.readFileSync(addressesPath, "utf8"))[NET];
    weth = setup.weth; wst = setup.wst;
    usd6 = await (await ethers.getContractFactory("MockERC20")).deploy("Test USD (6dp)", "tUSD", 6);

    Feed = await ethers.getContractFactory("MockChainlinkFeed");
    ethUsd = await Feed.deploy(8, 3000n * 10n ** 8n);
    wstUsd = await Feed.deploy(8, 3750n * 10n ** 8n);
    usdUsd = await Feed.deploy(8, 10n ** 8n);
    stEthEth = await Feed.deploy(18, E("1"));                   // stETH/ETH market price
    rate = await (await ethers.getContractFactory("MockRateSource")).deploy(E("1.25"));   // stEthPerToken

    router = await deployRouter();
    await router.setTokenSource(await weth.getAddress(), { fixedOne: false, usd: feed(await ethUsd.getAddress()), checkToken: ethers.ZeroAddress, checkGapBps: 0, stockToken: false });
    await router.setTokenSource(await usd6.getAddress(), { fixedOne: false, usd: feed(await usdUsd.getAddress(), 3600, 0n, 0n), checkToken: ethers.ZeroAddress, checkGapBps: 0, stockToken: false });
    await router.setTokenSource(await wst.getAddress(), { fixedOne: false, usd: feed(await wstUsd.getAddress()), checkToken: await weth.getAddress(), checkGapBps: 300, stockToken: false });
    await router.setPairSource(await wst.getAddress(), await weth.getAddress(),
      { check: feed(await stEthEth.getAddress(), DAY), rate: await rate.getAddress(), rateSelector: SEL, gapBps: 50 });
  });

  after(function () {
    const all = readPending(); delete all[NET]; writePending(all);
    for (const f of [chainFile, addressesPath]) if (f && fs.existsSync(f)) fs.unlinkSync(f);
  });

  const q = (a, b, amt) => router.quote(a, b, amt);
  const A = async (c) => c.getAddress();

  describe("Matched pair: pool average, cross-checked against the market feed x rate (0.5%)", function () {
    it("prices wstETH in WETH, and WETH in wstETH, from the approved pool's 30-minute average", async function () {
      const [ok, out] = await q(await A(wst), await A(weth), E("10"));
      expect(ok).to.equal(true);
      expect(Number(ethers.formatEther(out))).to.be.closeTo(12.5, 0.01);
      const [ok2, back] = await q(await A(weth), await A(wst), E("12.5"));
      expect(ok2).to.equal(true);
      expect(Number(ethers.formatEther(back))).to.be.closeTo(10, 0.01);
    });

    it("zero gives (true, 0); the same token gives the amount back", async function () {
      expect(await q(await A(wst), await A(weth), 0)).to.deep.equal([true, 0n]);
      expect(await q(await A(wst), await A(wst), 7n)).to.deep.equal([true, 7n]);
    });

    it("audit L-7: a non-zero amount that rounds to zero is refused, not returned as 0", async function () {
      expect((await q(await A(weth), await A(wst), 1n))[0]).to.equal(false);
    });

    it("refuses when the market feed x rate disagrees with the pool by more than 0.5%, both ways", async function () {
      await rate.setRate(E("1.27"));                 // check says 1.27, pool says 1.25: 1.6%
      expect((await q(await A(wst), await A(weth), E("1")))[0]).to.equal(false);
      expect((await q(await A(weth), await A(wst), E("1")))[0]).to.equal(false);
      await rate.setRate(E("1.254"));                // 0.3%: within the gap
      expect((await q(await A(wst), await A(weth), E("1")))[0]).to.equal(true);
      await rate.setRate(E("1.25"));
    });

    it("A DEPEG: refused while only the market feed has moved, then priced at the depegged level once the pool agrees", async function () {
      // stETH trades 7% below ETH (2022-style). The market feed says so first.
      await stEthEth.setAnswer(E("0.93"));
      expect((await q(await A(wst), await A(weth), E("1")))[0]).to.equal(false);

      // The pool follows: sell twstETH until the pool price is 1.25 x 0.93 = 1.1625, then wait out the 30-minute window.
      const target = 1.25 * 0.93;
      const wstIs0 = BigInt(await A(wst)) < BigInt(await A(weth));
      const p = wstIs0 ? target : 1 / target;
      const limit = sqrtX96(p);
      await wst.mint(deployer.address, E("1000000000"));
      await wst.approve(await setup.router.getAddress(), ethers.MaxUint256);
      await setup.router.exactInputSingle({ tokenIn: await A(wst), tokenOut: await A(weth), fee: 100, recipient: deployer.address,
        amountIn: E("1000000000"), amountOutMinimum: 0, sqrtPriceLimitX96: limit });
      await time.increase(1900);
      await refresh();
      const [ok, out] = await q(await A(wst), await A(weth), E("1"));
      expect(ok).to.equal(true);
      expect(Number(ethers.formatEther(out))).to.be.closeTo(1.1625, 0.003);
      console.log(`      [depeg: 1 wstETH priced at ${Number(ethers.formatEther(out)).toFixed(4)} WETH, cash settlement can proceed]`);
    });

    it("a protocol rate alone could not have caught that: with the market feed at par, the same depegged pool is refused", async function () {
      await stEthEth.setAnswer(E("1"));
      expect((await q(await A(wst), await A(weth), E("1")))[0]).to.equal(false);
      await stEthEth.setAnswer(E("0.93"));
    });

    it("a pair with no approved pool is unreadable", async function () {
      const r2 = await deployRouter();
      await r2.setPairSource(await A(usd6), await A(weth), { check: feed(await A(ethUsd)), rate: ethers.ZeroAddress, rateSelector: "0x00000000", gapBps: 50 });
      expect((await r2.quote(await A(usd6), await A(weth), 10n ** 6n))[0]).to.equal(false);
    });
  });

  describe("Dollar route and the Chainlink checks", function () {
    it("prices across decimals: 2 WETH = 6,000 tUSD (6 decimals)", async function () {
      const [ok, out] = await q(await A(weth), await A(usd6), E("2"));
      expect(ok).to.equal(true);
      expect(out).to.equal(6000n * 10n ** 6n);
    });

    it("refuses a stale price (older than the feed's limit)", async function () {
      await ethUsd.setUpdatedAt((await time.latest()) - 3601);
      expect((await q(await A(weth), await A(usd6), E("1")))[0]).to.equal(false);
      await ethUsd.setAnswer(3000n * 10n ** 8n);
    });

    it("refuses a zero or negative answer, an incomplete round, and a feed that reverts", async function () {
      for (const bad of [0n, -1n]) {
        await ethUsd.setAnswer(bad);
        expect((await q(await A(weth), await A(usd6), E("1")))[0]).to.equal(false);
      }
      await ethUsd.setAnswer(3000n * 10n ** 8n);
      await ethUsd.setIncompleteRound();
      expect((await q(await A(weth), await A(usd6), E("1")))[0]).to.equal(false);
      await ethUsd.setAnswer(3000n * 10n ** 8n);
      await ethUsd.setReverts(true);
      expect((await q(await A(weth), await A(usd6), E("1")))[0]).to.equal(false);
      await ethUsd.setReverts(false);
      expect((await q(await A(weth), await A(usd6), E("1")))[0]).to.equal(true);
    });

    it("refuses an answer at the feed's recorded bounds (a feed stuck at a bound reports the bound, not the price)", async function () {
      const r2 = await deployRouter();
      await r2.setTokenSource(await A(weth), { fixedOne: false, usd: feed(await A(ethUsd), 3600, 100n * 10n ** 8n, 10000n * 10n ** 8n), checkToken: ethers.ZeroAddress, checkGapBps: 0, stockToken: false });
      await r2.setTokenSource(await A(usd6), { fixedOne: false, usd: feed(await A(usdUsd)), checkToken: ethers.ZeroAddress, checkGapBps: 0, stockToken: false });
      expect((await r2.quote(await A(weth), await A(usd6), E("1")))[0]).to.equal(true);
      await ethUsd.setAnswer(100n * 10n ** 8n);
      expect((await r2.quote(await A(weth), await A(usd6), E("1")))[0]).to.equal(false);
      await ethUsd.setAnswer(10000n * 10n ** 8n);
      expect((await r2.quote(await A(weth), await A(usd6), E("1")))[0]).to.equal(false);
      await ethUsd.setAnswer(3000n * 10n ** 8n);
    });

    it("a token's dollar feed is checked against the market (3%): wstETH's feed vs its pool x the WETH feed", async function () {
      // After the depeg test the pool prices wstETH at 1.1625 WETH = $3,487.50.
      await wstUsd.setAnswer(3487n * 10n ** 8n);
      expect((await q(await A(wst), await A(usd6), E("1")))[0]).to.equal(true);
      await wstUsd.setAnswer(3750n * 10n ** 8n);      // the feed has missed the depeg: 7.5% above the market
      expect((await q(await A(wst), await A(usd6), E("1")))[0]).to.equal(false);
      await wstUsd.setAnswer(3487n * 10n ** 8n);
    });
  });

  describe("A loan asset with no feed counts as $1 only while the market agrees (2%)", function () {
    it("accepts $1 within 2% of the market, refuses beyond it", async function () {
      // A stand-in: twstETH plays the feedless stable, tWETH (with its feed) the check token.
      // The pool prices 1 twstETH at ~1.1625 tWETH, so a tWETH feed of $0.86 makes the market ~$1.00.
      const fx = await Feed.deploy(8, 86000000n);
      const r2 = await deployRouter();
      await r2.setTokenSource(await A(weth), { fixedOne: false, usd: feed(await A(fx)), checkToken: ethers.ZeroAddress, checkGapBps: 0, stockToken: false });
      await r2.setTokenSource(await A(wst), { fixedOne: true, usd: noFeed, checkToken: await A(weth), checkGapBps: 200, stockToken: false });
      let [ok, p] = await r2.usdPrice(await A(wst));
      expect(ok).to.equal(true);
      expect(p).to.equal(E("1"));
      await fx.setAnswer(90000000n);                 // market now ~$1.046: 4.6% off
      expect((await r2.usdPrice(await A(wst)))[0]).to.equal(false);
      await fx.setAnswer(87000000n);                 // ~$1.011: within 2%
      expect((await r2.usdPrice(await A(wst)))[0]).to.equal(true);
    });

    it("refuses to set a $1 rule without a market check, or checked against another $1 token", async function () {
      const r2 = await deployRouter();
      await expect(r2.setTokenSource(await A(wst), { fixedOne: true, usd: noFeed, checkToken: ethers.ZeroAddress, checkGapBps: 200, stockToken: false }))
        .to.be.revertedWith("A $1 token needs a market check");
      await r2.setTokenSource(await A(weth), { fixedOne: true, usd: noFeed, checkToken: await A(usd6), checkGapBps: 200, stockToken: false });
      await r2.setTokenSource(await A(wst), { fixedOne: true, usd: noFeed, checkToken: await A(weth), checkGapBps: 200, stockToken: false });
      expect((await r2.usdPrice(await A(wst)))[0]).to.equal(false);
    });
  });

  describe("Robinhood Stock Tokens (step 2b): oracle pause, multiplier schedule, 8-hour limit", function () {
    const H = 3600;
    let stock, stockFeed, r3;
    const stockSrc = (f) => ({ fixedOne: false, usd: feed(f, 8 * H), checkToken: ethers.ZeroAddress, checkGapBps: 0, stockToken: true });
    const readable = async () => (await r3.quote(await A(stock), await A(usd6), E("1")))[0];

    before(async function () {
      stock = await (await ethers.getContractFactory("MockStockToken")).deploy("NVIDIA (test)", "NVDA");
      stockFeed = await Feed.deploy(8, 150n * 10n ** 8n);
      r3 = await deployRouter();
      await r3.setTokenSource(await A(usd6), { fixedOne: false, usd: feed(await A(usdUsd), 2 * DAY), checkToken: ethers.ZeroAddress, checkGapBps: 0, stockToken: false });
      await r3.setTokenSource(await A(stock), stockSrc(await A(stockFeed)));
    });

    const fresh = async () => { await stockFeed.setAnswer(await stockFeed.answer()); await usdUsd.setAnswer(await usdUsd.answer()); };

    it("prices a Stock Token from its own feed, multiplier already included: 1 NVDA = 150 tUSD", async function () {
      await fresh();
      const [ok, out] = await r3.quote(await A(stock), await A(usd6), E("1"));
      expect(ok).to.equal(true);
      expect(out).to.equal(150n * 10n ** 6n);
    });

    it("is unreadable while the issuer's oraclePaused() flag is set, even though the feed still answers", async function () {
      await stock.setOraclePaused(true);
      expect(await readable()).to.equal(false);
      await stock.setOraclePaused(false);
      expect(await readable()).to.equal(true);
    });

    it("a scheduled split: readable until 1 hour before, unreadable through it, readable again once the feed has priced after it", async function () {
      await fresh();
      const at = (await time.latest()) + 3 * H;
      await stock.stageMultiplier(E("10"), at);                       // a 10-for-1 split
      expect(await readable(), "3 hours before").to.equal(true);
      await time.increaseTo(at - H + 60); await fresh();
      expect(await readable(), "59 minutes before").to.equal(false);
      await time.increaseTo(at + 600);
      expect(await stock.uiMultiplier()).to.equal(E("10"));
      await usdUsd.setAnswer(await usdUsd.answer());
      expect(await readable(), "after, feed not yet updated").to.equal(false);
      await stockFeed.setAnswer(150n * 10n ** 8n);                     // the feed publishes after the change
      expect(await readable(), "after, feed updated").to.equal(true);
    });

    it("market closed: readable up to 8 hours after the feed's last update, unreadable after (a weekend or a holiday)", async function () {
      await fresh();
      await time.increase(8 * H - 120); await usdUsd.setAnswer(await usdUsd.answer());
      expect(await readable(), "7h58m").to.equal(true);
      await time.increase(240); await usdUsd.setAnswer(await usdUsd.answer());
      expect(await readable(), "8h02m").to.equal(false);
      await time.increase(2 * DAY); await usdUsd.setAnswer(await usdUsd.answer());
      expect(await readable(), "the weekend").to.equal(false);
      await fresh();
      expect(await readable(), "Monday's first update").to.equal(true);
    });

    it("refuses to mark an ordinary token, or a $1 rule, as a Stock Token", async function () {
      const r4 = await deployRouter();
      await expect(r4.setTokenSource(await A(weth), { fixedOne: false, usd: feed(await A(ethUsd)), checkToken: ethers.ZeroAddress, checkGapBps: 0, stockToken: true }))
        .to.be.revertedWith("Not a Stock Token");
      await expect(r4.setTokenSource(await A(stock), { fixedOne: true, usd: noFeed, checkToken: await A(weth), checkGapBps: 200, stockToken: true }))
        .to.be.revertedWith("A Stock Token needs its feed");
    });
  });

  describe("Outages", function () {
    it("every price is unreadable until the registry's recovery period has passed after an outage", async function () {
      await time.increase(31 * 60);
      await d.registry.heartbeat();                   // the silence is recorded as an outage
      await refresh();
      expect(await d.registry.outageCount()).to.be.greaterThan(0n);
      expect((await q(await A(weth), await A(usd6), E("1")))[0]).to.equal(false);
      expect((await q(await A(wst), await A(weth), E("1")))[0]).to.equal(false);
      await time.increase(Number(await d.registry.recoveryPeriod()) + 1);
      await refresh();
      expect((await q(await A(weth), await A(usd6), E("1")))[0]).to.equal(true);
    });
  });

  describe("Size caps (maxPosition)", function () {
    it("no cap means unlimited; a cap in dollars is converted into the loan asset", async function () {
      expect(await router.maxPosition(await A(wst), await A(weth))).to.equal(ethers.MaxUint256);
      await router.setMaxPositionUsd(await A(wst), E("30000"));            // first cap: immediate
      expect(await router.maxPosition(await A(wst), await A(weth))).to.equal(E("10"));   // $30,000 at $3,000
    });

    it("lowering is immediate; raising or removing waits on the timelock", async function () {
      await router.setMaxPositionUsd(await A(wst), E("15000"));
      await expect(router.setMaxPositionUsd(await A(wst), E("60000"))).to.be.revertedWith("Action was not queued");
      await expect(router.setMaxPositionUsd(await A(wst), 0)).to.be.revertedWith("Action was not queued");
      await queueAndWait(router, "setMaxPositionUsd", [await A(wst), E("60000")]);
      await router.setMaxPositionUsd(await A(wst), E("60000"));
      expect(await router.maxPosition(await A(wst), await A(weth))).to.equal(E("20"));
    });

    it("allows nothing when the loan asset cannot be valued", async function () {
      await ethUsd.setReverts(true);
      expect(await router.maxPosition(await A(wst), await A(weth))).to.equal(0n);
      await ethUsd.setReverts(false);
    });
  });

  describe("Settings", function () {
    it("only the operator may change anything", async function () {
      await expect(router.connect(other).setMaxPositionUsd(await A(wst), 1n)).to.be.reverted;
      await expect(router.connect(other).setTokenSource(await A(weth), { fixedOne: false, usd: feed(await A(ethUsd)), checkToken: ethers.ZeroAddress, checkGapBps: 0, stockToken: false })).to.be.reverted;
    });

    it("changing a source waits on the timelock in both directions, bound to the exact new settings", async function () {
      const looser = { check: feed(await A(stEthEth), DAY), rate: await A(rate), rateSelector: SEL, gapBps: 100 };
      const tighter = { check: feed(await A(stEthEth), DAY), rate: await A(rate), rateSelector: SEL, gapBps: 25 };
      await expect(router.setPairSource(await A(wst), await A(weth), looser)).to.be.revertedWith("Action was not queued");
      await expect(router.setPairSource(await A(wst), await A(weth), tighter)).to.be.revertedWith("Action was not queued");
      const data = router.interface.encodeFunctionData("setPairSource", [await A(wst), await A(weth), looser]);
      await router.queueAction(ethers.keccak256(data));
      await expect(router.setPairSource(await A(wst), await A(weth), looser)).to.be.revertedWith("Timelock has not elapsed");
      await time.increase(ROUTER_DELAY + 1);
      await expect(router.setPairSource(await A(wst), await A(weth), tighter)).to.be.revertedWith("Action was not queued");
      await router.setPairSource(await A(wst), await A(weth), looser);
      expect((await router.pairSource(await A(wst), await A(weth)))[1].gapBps).to.equal(100n);
    });

    it("refuses bad settings: a gap over 10%, a pair set both ways, a feed with no age limit, a dead rate source", async function () {
      const r2 = await deployRouter();
      await expect(r2.setPairSource(await A(wst), await A(weth), { check: feed(await A(stEthEth)), rate: ethers.ZeroAddress, rateSelector: "0x00000000", gapBps: 1001 }))
        .to.be.revertedWith("Gap out of range");
      await expect(r2.setPairSource(await A(wst), await A(weth), { check: feed(await A(stEthEth), 0), rate: ethers.ZeroAddress, rateSelector: "0x00000000", gapBps: 50 }))
        .to.be.revertedWith("Feed age limit out of range");
      await expect(r2.setPairSource(await A(wst), await A(weth), { check: feed(await A(stEthEth)), rate: await A(rate), rateSelector: "0xdeadbeef", gapBps: 50 }))
        .to.be.revertedWith("Rate source unreadable");
      await r2.setPairSource(await A(wst), await A(weth), { check: feed(await A(stEthEth)), rate: ethers.ZeroAddress, rateSelector: "0x00000000", gapBps: 50 });
      await expect(r2.setPairSource(await A(weth), await A(wst), { check: feed(await A(stEthEth)), rate: ethers.ZeroAddress, rateSelector: "0x00000000", gapBps: 50 }))
        .to.be.revertedWith("Pair is set the other way round");
    });

    it("reports its size (limit 24,576 bytes)", async function () {
      const a = require("../artifacts/contracts/PriceRouter.sol/PriceRouter.json");
      const size = (a.deployedBytecode.length - 2) / 2;
      console.log(`      [PriceRouter ${size} bytes, ${24576 - size} to spare]`);
      expect(size).to.be.lessThan(24576);
    });
  });
});

function sqrtX96(price) {
  const Q192 = 2n ** 192n;
  const scaled = (BigInt(Math.round(price * 1e12)) * Q192) / 10n ** 12n;
  let x = scaled, y = (x + 1n) / 2n;
  while (y < x) { x = y; y = (x + scaled / x) / 2n; }
  return x;
}
