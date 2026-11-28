const { expect } = require("chai");
const { time, takeSnapshot } = require("@nomicfoundation/hardhat-toolbox/network-helpers");
const { ethers } = require("hardhat");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { setupCarryPool } = require("../scripts/setup-sepolia-carry-pool");
const { deployRouted } = require("../scripts/deploy-routed");
const { readPending, writePending } = require("../scripts/lib/timelock");

/**
 * Aggregator build step 4b: contracts/RoutedVaultLens.sol (NOT AUDITED).
 *
 * The lens only reads. Every figure it reports is checked here against what
 * the vault itself does: the largest purchase it suggests goes through and a
 * little more is refused with the matching reason; its pool quotes equal the
 * amounts the vault then receives; its settlement status matches who the
 * vault lets settle, and the bounty it shows is the bounty paid.
 *
 * The deployment is made by scripts/deploy-routed.js (no timelock, so the
 * settings apply at once), against a real Uniswap V3 pool at 1.25, with
 * stand-in Chainlink feeds and aggregator.
 */
describe("RoutedVaultLens (aggregator build step 4b, NOT AUDITED)", function () {
  this.timeout(600_000);
  const NET = "hardhat";
  const E = ethers.parseEther;
  const F = (x) => Number(ethers.formatEther(x));
  const quiet = () => {};
  const FEE = 100;
  const WINDOW = 1800;
  const SWAP_SEL = ethers.id("swap(address,address,uint256)").slice(0, 10);
  const FALLBACK = { target: ethers.ZeroAddress, data: "0x" };
  const P = E("200"), D = E("25"), APR = 200, TERM = 90;

  let deployer, lender, borrower, keeper, market;
  let setup, weth, wst, W, T, ethUsd, stEthEth, agg, d, lens, addressesPath, chainFile, base;

  const refresh = async () => { for (const f of [ethUsd, stEthEth]) await f.setAnswer(await f.answer()); };
  const via = (a, tokenIn, tokenOut, amount) => ({ target: a.target, data: a.interface.encodeFunctionData("swap", [tokenIn, tokenOut, amount]) });

  const Q192 = 2n ** 192n;
  const isqrt = (n) => { if (n < 2n) return n; let x = n, y = (x + 1n) / 2n; while (y < x) { x = y; y = (x + n / x) / 2n; } return x; };
  const sqrtPriceFor = (price) => {
    const p = BigInt(Math.round(price * 1e9));
    return BigInt(T) < BigInt(W) ? isqrt((p * Q192) / 1_000_000_000n) : isqrt((1_000_000_000n * Q192) / p);
  };
  async function movePair(price) {
    const target = sqrtPriceFor(price);
    const [current] = await setup.pool.slot0();
    if (target !== current) {
      const zeroForOne = target < current;
      const token0 = (await setup.pool.token0()).toLowerCase();
      const other = token0 === T.toLowerCase() ? W : T;
      const [tokenIn, tokenOut] = zeroForOne ? [token0, other] : [other, token0];
      await setup.router.connect(market).exactInputSingle({ tokenIn, tokenOut, fee: FEE, recipient: market.address,
        amountIn: E("100000000"), amountOutMinimum: 0n, sqrtPriceLimitX96: target });
    }
    await time.increase(WINDOW + 60);
    await setup.lp.addFullRangeLiquidity(await setup.pool.getAddress(), 1000n);
    await stEthEth.setAnswer(BigInt(Math.round(price / 1.25 * 1e9)) * 10n ** 9n);
    await ethUsd.setAnswer(await ethUsd.answer());
  }

  async function openLoan() {
    await weth.mint(lender.address, P);
    await weth.connect(lender).approve(await d.factory.getAddress(), P);
    await d.factory.connect(lender).deployVaultWithTier(W, borrower.address, P, APR, TERM, false, D, ethers.ZeroAddress, 0);
    const vault = await ethers.getContractAt("RoutedVault", await d.factory.allVaults((await d.factory.totalVaults()) - 1n));
    const premium = await vault.insurancePremium();
    await weth.mint(borrower.address, D + premium);
    await weth.connect(borrower).approve(await vault.getAddress(), D + premium);
    await vault.connect(borrower).payDeposit();
    return vault;
  }

  before(async function () {
    [deployer, lender, borrower, keeper, market] = await ethers.getSigners();
    const stamp = Date.now();
    chainFile = path.join(os.tmpdir(), `covenza-chain-lens-${stamp}.json`);
    addressesPath = path.join(os.tmpdir(), `covenza-addresses-lens-${stamp}.json`);
    setup = await setupCarryPool({ ethers, deployer, outPath: chainFile, log: quiet });
    weth = setup.weth; wst = setup.wst;
    W = await weth.getAddress(); T = await wst.getAddress();
    for (const t of [weth, wst]) {
      await t.mint(market.address, E("1000000000"));
      await t.connect(market).approve(await setup.router.getAddress(), ethers.MaxUint256);
    }
    await time.increase(1860);

    const Feed = await ethers.getContractFactory("MockChainlinkFeed");
    ethUsd = await Feed.deploy(8, 3000n * 10n ** 8n);
    stEthEth = await Feed.deploy(18, E("1"));
    const rate = await (await ethers.getContractFactory("MockRateSource")).deploy(E("1.25"));
    agg = await (await ethers.getContractFactory("MockAggregator")).deploy();
    // Pays 0.1% better than the pool's price (0.8 wstETH per WETH): a route that
    // beats the reference by a clear margin, whatever the run's timing.
    await agg.setRate(801, 1000);
    await wst.mint(await agg.getAddress(), E("100000"));

    const kyc = await (await ethers.getContractFactory("KYCRegistry")).deploy(deployer.address, deployer.address, 0);
    for (const s of [lender, borrower]) await kyc.verify(s.address, 7, ethers.id("case"));

    d = await deployRouted({
      ethers, deployer, network: NET, treasury: deployer.address, kycRegistry: await kyc.getAddress(),
      timelockDelay: 0, protocolFeeBps: 0, addressesPath, log: quiet,
      chain: {
        ...setup.chain, chainId: BigInt(setup.chain.chainId),
        wethUsdFeed: { feed: await ethUsd.getAddress(), maxAge: 3600 },
        pairCheckFeed: { feed: await stEthEth.getAddress(), maxAge: 86400 },
        rateSource: await rate.getAddress(), rateSelector: ethers.id("stEthPerToken()").slice(0, 10),
        pairGapBps: 50, maxPositionUsd: 1_000_000n * 10n ** 18n,
        aggregators: [{ name: "Test aggregator", target: await agg.getAddress(), spender: await agg.getAddress(), functions: [SWAP_SEL] }],
      },
    });
    await weth.mint(deployer.address, E("1000"));
    await weth.approve(await d.reserve.getAddress(), E("1000"));
    await d.reserve.fund(W, E("1000"));
    lens = await (await ethers.getContractFactory("RoutedVaultLens")).deploy();
    base = await takeSnapshot();
  });

  beforeEach(async function () { await base.restore(); });

  after(function () {
    const all = readPending(); delete all[NET]; writePending(all);
    for (const f of [chainFile, addressesPath]) if (f && fs.existsSync(f)) fs.unlinkSync(f);
  });

  it("reports its size, and has no owner, no settings and nothing payable", async function () {
    const art = require("../artifacts/contracts/RoutedVaultLens.sol/RoutedVaultLens.json");
    const size = (art.deployedBytecode.length - 2) / 2;
    console.log(`      [RoutedVaultLens ${size} bytes]`);
    expect(size).to.be.lessThan(24576);
    const fns = art.abi.filter((x) => x.type === "function");
    expect(fns.some((f) => f.stateMutability === "payable")).to.equal(false);
    expect(fns.map((f) => f.name)).to.not.include.members(["owner", "operator"]);
    // Only quoteBuy and quoteSell are not views, and nothing they do persists.
    expect(fns.filter((f) => !["view", "pure"].includes(f.stateMutability)).map((f) => f.name).sort()).to.deep.equal(["quoteBuy", "quoteSell"]);
  });

  describe("holdings() and budgets() agree with the vault's own figures", function () {
    it("values each holding at the router's reference price, with the exit floor at 2% below it", async function () {
      const vault = await openLoan();
      await vault.connect(borrower).swap(T, E("120"), 1n, FALLBACK);
      const [h] = await lens.holdings(vault.target);
      const amount = await vault.heldAmount(T);
      const [, ref] = await d.router.quote(T, W, amount);
      expect(h.token).to.equal(T);
      expect(h.amount).to.equal(amount);
      expect(h.priced).to.equal(true);
      expect(h.value).to.equal(ref);
      expect(h.exitFloor).to.equal((ref * 9800n) / 10000n);
      expect(h.sizeCap).to.equal(await d.router.maxPosition(T, W));
      expect(h.capBps).to.equal(10000n);
      const b = await lens.budgets(vault.target);
      const cash = await weth.balanceOf(vault.target);
      expect(b.cash).to.equal(cash);
      expect(b.worth).to.equal(cash + (ref * 9800n) / 10000n);
      expect(b.exposureUsed).to.equal(ref);
      expect(b.lossRoom).to.equal(b.worth - P);
      console.log(`      [120 WETH in: holding worth ${F(ref).toFixed(4)}, loss room ${F(b.lossRoom).toFixed(2)}, exposure room ${F(b.exposureRoom).toFixed(2)} WETH]`);
    });
  });

  describe("maxBuy(): the suggested amount goes through, and a little more is refused for the reason it gives", function () {
    it("a fresh loan: limited by the cash above the deposit (200 WETH)", async function () {
      const vault = await openLoan();
      const [amt, reason] = await lens.maxBuy(vault.target, T, 0);
      expect(reason).to.equal(0n);
      expect(amt).to.equal(P);
      await expect(vault.connect(borrower).swap(T, amt + 1n, 1n, FALLBACK)).to.be.revertedWith("Action would touch the deposit - deposit is not investable");
      await vault.connect(borrower).swap(T, amt, 1n, FALLBACK);
      const [after, r2] = await lens.maxBuy(vault.target, T, 0);
      expect(after).to.equal(0n);
      expect(r2).to.equal(4n);   // no room
    });

    it("the size cap: at $300,000 (100 WETH) it suggests 100, and 1% more is refused", async function () {
      await d.router.setMaxPositionUsd(T, 300_000n * 10n ** 18n);
      const vault = await openLoan();
      const [amt] = await lens.maxBuy(vault.target, T, 0);
      expect(amt).to.equal(E("100"));
      await expect(vault.connect(borrower).swap(T, (amt * 101n) / 100n, 1n, FALLBACK)).to.be.revertedWith("Exceeds the size cap for this asset");
      await vault.connect(borrower).swap(T, amt, 1n, FALLBACK);
    });

    it("the exposure budget, with a route that pays better than the reference: the margin is what makes it fit (the 4a case)", async function () {
      const vault = await openLoan();
      const [full] = await lens.maxBuy(vault.target, T, 0);
      await expect(vault.connect(borrower).swap(T, full, 1n, via(agg, W, T, full))).to.be.revertedWith("Holdings exceed exposure budget");
      const [withMargin] = await lens.maxBuy(vault.target, T, 50);   // 0.5%
      expect(withMargin).to.equal(E("199"));
      await vault.connect(borrower).swap(T, withMargin, 1n, via(agg, W, T, withMargin));
    });

    it("the loss budget: 180 WETH in and a 12% fall, it binds below the cash and the exposure room; 2% over is refused", async function () {
      // With the loan asset as the only cash, the loss budget binds only when most
      // of the principal is invested and the fall has used nearly all the deposit.
      const vault = await openLoan();
      await vault.connect(borrower).swap(T, E("180"), 1n, FALLBACK);
      await movePair(1.25 * 0.88);
      const b = await lens.budgets(vault.target);
      const cashRoom = b.cash - D;
      const [amt, reason] = await lens.maxBuy(vault.target, T, 0);
      console.log(`      [loss room ${F(b.lossRoom).toFixed(3)} WETH -> largest purchase ${F(amt).toFixed(2)} WETH; cash above deposit ${F(cashRoom).toFixed(2)}, exposure room ${F(b.exposureRoom).toFixed(2)}]`);
      expect(reason).to.equal(0n);
      expect(amt).to.be.lessThan(cashRoom);
      expect(amt).to.be.lessThan(b.exposureRoom);
      expect(amt).to.equal((b.lossRoom * 10000n) / 200n);
      await expect(vault.connect(borrower).swap(T, (amt * 102n) / 100n, 1n, FALLBACK)).to.be.revertedWith("Trading losses would exceed the deposit");
      const [safe] = await lens.maxBuy(vault.target, T, 200);   // 2% margin: the pool's fee and impact
      await vault.connect(borrower).swap(T, safe, 1n, FALLBACK);
    });

    it("the loss budget used up: after a 13% fall it suggests nothing, and the vault refuses even 1 WETH", async function () {
      const vault = await openLoan();
      await vault.connect(borrower).swap(T, E("180"), 1n, FALLBACK);
      await movePair(1.25 * 0.87);
      expect((await lens.budgets(vault.target)).lossRoom).to.equal(0n);
      expect(await lens.maxBuy(vault.target, T, 0)).to.deep.equal([0n, 4n]);
      await expect(vault.connect(borrower).swap(T, E("1"), 1n, FALLBACK)).to.be.revertedWith("Trading losses would exceed the deposit");
      // Selling is never blocked.
      await vault.connect(borrower).swapBack(T, E("10"), 1n, FALLBACK);
    });

    it("gives the reason when nothing may be bought: unreadable price, loan closed, token not allowed", async function () {
      const vault = await openLoan();
      await stEthEth.setAnswer(E("0.99"));                 // 1% off the pool: beyond the 0.5% gap
      expect((await lens.maxBuy(vault.target, T, 0))[1]).to.equal(3n);
      await stEthEth.setAnswer(E("1"));
      expect((await lens.maxBuy(vault.target, W, 0))[1]).to.equal(2n);
      const stranger = await (await ethers.getContractFactory("MockERC20")).deploy("Unlisted", "UNL", 18);
      expect((await lens.maxBuy(vault.target, await stranger.getAddress(), 0))[1]).to.equal(2n);
      await time.increaseTo((await vault.deadline()) + 1n);
      expect((await lens.maxBuy(vault.target, T, 0))[1]).to.equal(1n);
    });
  });

  describe("quoteBuy() and quoteSell(): exactly what the fallback pool then pays", function () {
    it("a 100 WETH purchase receives exactly the quoted amount, above the vault's minimum", async function () {
      const vault = await openLoan();
      const [filled, out, minimumOut] = await lens.quoteBuy.staticCall(vault.target, T, E("100"));
      expect(filled).to.equal(true);
      await vault.connect(borrower).swap(T, E("100"), 1n, FALLBACK);
      expect(await vault.heldAmount(T)).to.equal(out);
      expect(out).to.be.greaterThan(minimumOut);
    });

    it("selling the whole holding receives exactly the quoted amount, above the floor", async function () {
      const vault = await openLoan();
      await vault.connect(borrower).swap(T, P, 1n, FALLBACK);
      const [filled, out, floorOut] = await lens.quoteSell.staticCall(vault.target, T, 0);
      expect(filled).to.equal(true);
      const before = await weth.balanceOf(vault.target);
      await vault.connect(borrower).swapBack(T, await vault.heldAmount(T), 1n, FALLBACK);
      expect((await weth.balanceOf(vault.target)) - before).to.equal(out);
      expect(out).to.be.greaterThan(floorOut);
      console.log(`      [sell all: pool pays ${F(out).toFixed(4)} WETH, floor ${F(floorOut).toFixed(4)}]`);
    });

    it("the settlement sale matches too: the quoted amount plus the cash is what the vault returns", async function () {
      const vault = await openLoan();
      await vault.connect(borrower).swap(T, P, 1n, FALLBACK);
      await time.increaseTo((await vault.deadline()) + 1n);
      await refresh();
      const [, out] = await lens.quoteSell.staticCall(vault.target, T, 0);
      const cash = await weth.balanceOf(vault.target);
      await vault.connect(lender).settle([], []);
      expect(await vault.settledTotalReturned()).to.equal(cash + out);
    });

    it("leaves nothing behind, and reports no pool as not filled", async function () {
      const vault = await openLoan();
      await lens.quoteBuy(vault.target, T, E("50"));       // sent as a real transaction
      expect(await weth.balanceOf(lens.target)).to.equal(0n);
      expect(await wst.balanceOf(lens.target)).to.equal(0n);
      const stranger = await (await ethers.getContractFactory("MockERC20")).deploy("Unlisted", "UNL", 18);
      const [filled, out] = await lens.quoteBuy.staticCall(vault.target, await stranger.getAddress(), E("1"));
      expect(filled).to.equal(false);
      expect(out).to.equal(0n);
    });

    it("refuses a swap callback from anyone but the pool it is quoting", async function () {
      await expect(lens.uniswapV3SwapCallback(1, -1, ethers.AbiCoder.defaultAbiCoder().encode(["bool"], [true]))).to.be.revertedWith("Not quoting");
    });
  });

  describe("priceStatus(): why a price cannot be read", function () {
    it("readable; the market feed stale; the feed and pool apart; the chain recovering from an outage", async function () {
      const vault = await openLoan();
      expect(await lens.priceStatus(vault.target, T)).to.deep.equal([true, 0n]);
      await time.increase(86400 + 60); await ethUsd.setAnswer(await ethUsd.answer());
      expect(await lens.priceStatus(vault.target, T)).to.deep.equal([false, 2n]);
      await stEthEth.setAnswer(E("0.99"));
      expect(await lens.priceStatus(vault.target, T)).to.deep.equal([false, 3n]);
      await stEthEth.setAnswer(E("1"));
      expect(await lens.priceStatus(vault.target, T)).to.deep.equal([true, 0n]);
      // Switch outage detection on (no timelock here), then a silence longer than the threshold.
      await d.registry.setOutageConfig(30 * 60, 3600, 72 * 3600);
      await d.registry.heartbeat();
      await time.increase(3600);
      await d.registry.heartbeat();
      await refresh();
      expect(await lens.priceStatus(vault.target, T)).to.deep.equal([false, 1n]);
      expect((await lens.holdings(vault.target)).length).to.equal(0);   // nothing held yet in this loan
    });

    it("an unreadable holding shows in holdings() and budgets(), and the vault refuses purchases as the lens says", async function () {
      const vault = await openLoan();
      await vault.connect(borrower).swap(T, E("100"), 1n, FALLBACK);
      await stEthEth.setAnswer(E("0.99"));
      const [h] = await lens.holdings(vault.target);
      expect(h.priced).to.equal(false);
      expect(h.priceReason).to.equal(3n);
      expect((await lens.budgets(vault.target)).priced).to.equal(false);
      await expect(vault.connect(borrower).swap(T, E("1"), 1n, FALLBACK)).to.be.revertedWith("Price unavailable");
    });
  });

  describe("settleStatus(): who may settle, and the bounty", function () {
    it("before the deadline only the borrower; in grace only the parties; after grace a keeper, paid exactly the bounty shown", async function () {
      const vault = await openLoan();
      await vault.connect(borrower).swap(T, E("100"), 1n, FALLBACK);
      let s = await lens.settleStatus(vault.target);
      expect(s.beforeDeadline).to.equal(true);
      expect(s.keeperMayNow).to.equal(false);
      await expect(vault.connect(keeper).settle([], [])).to.be.revertedWith("Only borrower can close early");

      await time.increaseTo((await vault.deadline()) + 60n); await refresh();
      s = await lens.settleStatus(vault.target);
      expect(s.beforeDeadline).to.equal(false);
      expect(s.keeperMayNow).to.equal(false);
      expect(s.graceEnd).to.equal((await vault.deadline()) + (await vault.effectiveGracePeriod()));
      await expect(vault.connect(keeper).settle([], [])).to.be.revertedWith("Grace period: only lender or borrower may settle");

      await time.increaseTo(s.keeperFrom + 5n * 3600n); await refresh();
      s = await lens.settleStatus(vault.target);
      expect(s.keeperMayNow).to.equal(true);
      expect(s.bountyNow).to.be.greaterThan(0n);
      await vault.connect(keeper).settle([], []);
      expect(await vault.settledBounty()).to.equal(s.bountyNow);
      console.log(`      [keeper 5 hours after grace: bounty shown ${F(s.bountyNow)} WETH, paid ${F(await vault.settledBounty())}]`);
      expect((await lens.settleStatus(vault.target)).settled).to.equal(true);
    });

    it("with nothing held, anyone may settle straight after the deadline, with no bounty", async function () {
      const vault = await openLoan();
      await time.increaseTo((await vault.deadline()) + 1n); await refresh();
      const s = await lens.settleStatus(vault.target);
      expect(s.keeperMayNow).to.equal(true);
      expect(s.bountyNow).to.equal(0n);
      await vault.connect(keeper).settle([], []);
      expect(await vault.isSettled()).to.equal(true);
    });

    it("shows when insurance cover ends and when in-kind settlement opens, as the vault and registry give them", async function () {
      const vault = await openLoan();
      const s = await lens.settleStatus(vault.target);
      expect(s.insuredUntil).to.equal(await vault.insuredUntil());
      expect(s.inKindFrom).to.equal(await vault.inKindFrom());
    });
  });
});
