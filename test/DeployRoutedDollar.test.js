const { expect } = require("chai");
const { time, takeSnapshot } = require("@nomicfoundation/hardhat-toolbox/network-helpers");
const { ethers } = require("hardhat");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { deployRouted, validateDollarChain, ROBINHOOD_ROUTED, ROUTED_PRODUCTION } = require("../scripts/deploy-routed");
const { growPoolHistory } = require("../scripts/grow-pool-history");
const { readPending, writePending } = require("../scripts/lib/timelock");
const { checkRoutedConfig, report } = require("../scripts/check-carry-config");

const FACTORY_ARTIFACT = require("@uniswap/v3-core/artifacts/contracts/UniswapV3Factory.sol/UniswapV3Factory.json");
const POOL_ARTIFACT = require("@uniswap/v3-core/artifacts/contracts/UniswapV3Pool.sol/UniswapV3Pool.json");
const ROUTER_ARTIFACT = require("@uniswap/swap-router-contracts/artifacts/contracts/SwapRouter02.sol/SwapRouter02.json");

/**
 * The routed product's "dollar" layout (Robinhood Chain, decisions of
 * 29 Nov 2026), NOT AUDITED code: USDG loans; WETH and Stock Tokens held,
 * each priced from its own Chainlink dollar feed; USDG from its own feed,
 * checked against the WETH/USDG pool; every holding in the Standard tier.
 *
 * Real: Uniswap V3 (factory, pools with full price history, SwapRouter02),
 * the audited AssetRegistry, reserve, identity registry and VaultFactory, and
 * the PriceRouter, SwapExecutor and RoutedVault, all deployed by
 * scripts/deploy-routed.js. Stand-ins: the tokens (USDG with 6 decimals, as
 * the real one), the Chainlink feeds and the aggregator.
 *
 * The built-in Robinhood configuration itself is refused until the weekday
 * survey (step 3b) fills in each holding's fallback pool and size cap.
 */
describe("Routed product, dollar layout (Robinhood Chain): deploy-routed.js and a whole USDG loan (NOT AUDITED)", function () {
  this.timeout(900_000);
  const NET = "hardhat";
  const quiet = () => {};
  const H = 3600;
  const DELAY = 3600;
  const FEE = 3000;
  const U = (x) => ethers.parseUnits(String(x), 6);       // USDG has 6 decimals
  const E = ethers.parseEther;
  const PRICES = { WETH: 3000, NVDA: 150, TSLA: 250 };
  const SWAP_SEL = ethers.id("swap(address,address,uint256)").slice(0, 10);
  const FALLBACK = { target: ethers.ZeroAddress, data: "0x" };
  const P = U(10_000), APR = 500, TERM = 7;                // Standard tier: 7 days at most
  let D;                                                    // set from the registry's volatility floor for 7 days

  let deployer, lender, borrower, outsider;
  let usdg, weth, nvda, tsla, feeds, agg, factory, swapRouter, lp, kyc, chain, d, record, addressesPath, ready;
  const A = (c) => c.getAddress();

  function isqrt(n) { if (n < 2n) return n; let x = n, y = (x + 1n) / 2n; while (y < x) { x = y; y = (x + n / x) / 2n; } return x; }

  /** A full-range X/USDG pool at `usd` dollars per X, about $50M each side, with 30 minutes of history. */
  async function makePool(token, usd) {
    const [t, u] = [await A(token), await A(usdg)];
    await (await factory.createPool(t, u, FEE)).wait();
    const pool = new ethers.Contract(await factory.getPool(t, u, FEE), POOL_ARTIFACT.abi, deployer);
    // USDG raw per X raw = usd * 1e6 / 1e18
    const num = BigInt(Math.round(usd * 1e6)) * 10n ** 6n, den = 10n ** 18n * 10n ** 6n;
    const tIs0 = BigInt(t) < BigInt(u);
    const Q192 = 2n ** 192n;
    await (await pool.initialize(tIs0 ? isqrt((num * Q192) / den) : isqrt((den * Q192) / num))).wait();
    const xRaw = BigInt(Math.round(50e6 / usd)) * 10n ** 18n, yRaw = 50_000_000n * 10n ** 6n;
    await (await lp.addFullRangeLiquidity(await pool.getAddress(), isqrt(xRaw * yRaw))).wait();
    await growPoolHistory({ ethers, signer: deployer, pool: await pool.getAddress(), target: 1801, step: 600 });
    await (await lp.addFullRangeLiquidity(await pool.getAddress(), 1000n)).wait();   // switches the new slots on
    return pool;
  }

  const refresh = async (except = []) => {
    for (const [k, f] of Object.entries(feeds)) if (!except.includes(k)) await f.setAnswer(await f.answer());
  };

  async function executePending() {
    const all = readPending();
    const done = [];
    for (const p of all[NET] || []) { await (await deployer.sendTransaction({ to: p.target, data: p.data })).wait(); done.push(p.label); }
    all[NET] = [];
    writePending(all);
    return done;
  }

  async function expectRejects(promise, re) {
    let err;
    try { await promise; } catch (e) { err = e; }
    expect(err, `expected a rejection matching ${re}`).to.not.equal(undefined);
    expect(String(err.message)).to.match(re);
  }

  const holding = (symbol, token, feed, extra = {}) => ({
    symbol, tier: 1, stockToken: symbol !== "WETH", poolFee: FEE, maxPositionUsd: 1_000_000n * 10n ** 18n,
    check: symbol === "WETH" ? null : { token: "USDG", gapBps: 300 }, ...extra, address: token, feed,
  });

  before(async function () {
    [deployer, lender, borrower, outsider] = await ethers.getSigners();
    addressesPath = path.join(os.tmpdir(), `covenza-addresses-dollar-${Date.now()}.json`);
    const Mock = await ethers.getContractFactory("MockERC20");
    usdg = await Mock.deploy("Test USDG", "tUSDG", 6);
    weth = await Mock.deploy("Test WETH", "tWETH", 18);
    const Stock = await ethers.getContractFactory("MockStockToken");
    nvda = await Stock.deploy("NVIDIA (test)", "NVDA");
    tsla = await Stock.deploy("Tesla (test)", "TSLA");

    factory = await new ethers.ContractFactory(FACTORY_ARTIFACT.abi, FACTORY_ARTIFACT.bytecode, deployer).deploy();
    swapRouter = await new ethers.ContractFactory(ROUTER_ARTIFACT.abi, ROUTER_ARTIFACT.bytecode, deployer)
      .deploy(ethers.ZeroAddress, await A(factory), ethers.ZeroAddress, await A(weth));
    lp = await (await ethers.getContractFactory("UniswapLiquidityHelper")).deploy();
    for (const t of [usdg, weth, nvda, tsla]) await t.mint(await A(lp), 10n ** 33n);
    await makePool(weth, PRICES.WETH);
    await makePool(nvda, PRICES.NVDA);
    await makePool(tsla, PRICES.TSLA);
    await time.increase(1860);   // 30 minutes of history (KRAIT-004)

    const Feed = await ethers.getContractFactory("MockDescribedFeed");
    feeds = {
      USDG: await Feed.deploy(8, 1n * 10n ** 8n, "USDG / USD"),
      WETH: await Feed.deploy(8, BigInt(PRICES.WETH) * 10n ** 8n, "ETH / USD"),
      NVDA: await Feed.deploy(8, BigInt(PRICES.NVDA) * 10n ** 8n, "Robinhood NVDA / USD"),
      TSLA: await Feed.deploy(8, BigInt(PRICES.TSLA) * 10n ** 8n, "Robinhood TSLA / USD"),
    };
    agg = await (await ethers.getContractFactory("MockAggregator")).deploy();

    kyc = await (await ethers.getContractFactory("KYCRegistry")).deploy(deployer.address, deployer.address, 0);
    for (const s of [lender, borrower]) await kyc.verify(s.address, 7, ethers.id("case"));

    chain = {
      layout: "dollar",
      chainId: (await ethers.provider.getNetwork()).chainId,
      uniswapFactory: await A(factory), swapRouter02: await A(swapRouter),
      outageDetection: false,   // hardhat jumps hours at a time; detection itself is checked separately below
      loanAsset: { symbol: "USDG", address: await A(usdg), tier: 1,
        feed: { feed: await A(feeds.USDG), maxAge: 25 * H, description: "USDG / USD" }, check: { token: "WETH", gapBps: 200 } },
      holdings: [
        holding("WETH", await A(weth), { feed: await A(feeds.WETH), maxAge: 25 * H, description: "ETH / USD" }),
        holding("NVDA", await A(nvda), { feed: await A(feeds.NVDA), maxAge: 8 * H, descriptionIncludes: "NVDA" }),
        holding("TSLA", await A(tsla), { feed: await A(feeds.TSLA), maxAge: 8 * H, descriptionIncludes: "TSLA" }),
      ],
      aggregators: [{ name: "Test aggregator", target: await A(agg), spender: await A(agg), functions: [SWAP_SEL] }],
    };
  });

  after(function () {
    const all = readPending(); delete all[NET]; writePending(all);
    if (addressesPath && fs.existsSync(addressesPath)) fs.unlinkSync(addressesPath);
  });

  describe("The built-in Robinhood configuration (decisions of 29 Nov 2026)", function () {
    it("is the production configuration for robinhoodMainnet, and is refused until the survey fills in pools and size caps", async function () {
      expect(ROUTED_PRODUCTION.robinhoodMainnet).to.equal(ROBINHOOD_ROUTED);
      expect(() => validateDollarChain(ROBINHOOD_ROUTED)).to.throw(/fallback pool and size cap are not set yet.*weekday survey/);
      const nonce = await ethers.provider.getTransactionCount(deployer.address);
      await expectRejects(deployRouted({ ethers, deployer, network: "robinhoodMainnet", operatorSafe: outsider.address,
        treasury: lender.address, kycRegistry: await A(kyc) }), /weekday survey/);
      expect(await ethers.provider.getTransactionCount(deployer.address)).to.equal(nonce);
    });

    it("prices USDG from its own feed, uses the regular (not 24/7) Stock Token feeds at 8 hours, and puts every holding in Standard", function () {
      const c = ROBINHOOD_ROUTED;
      expect(c.chainId).to.equal(4663n);
      expect(c.outageDetection).to.equal(true);
      expect(c.loanAsset.symbol).to.equal("USDG");
      expect(c.loanAsset.feed).to.include({ feed: "0x61B7e5650328764B076A108EFF5fa7282a1B9aD2", maxAge: 25 * H, description: "USDG / USD" });
      expect(c.loanAsset.check).to.deep.equal({ token: "WETH", gapBps: 200 });
      expect(c.holdings.map((h) => h.symbol)).to.deep.equal(["WETH", "NVDA", "TSLA", "AMZN", "AMD", "PLTR"]);
      expect([c.loanAsset, ...c.holdings].every((t) => t.tier === 1)).to.equal(true);
      const weth = c.holdings[0];
      expect(weth.feed).to.include({ feed: "0x78F3556b67E17Df817D51Ef5a990cDaF09E8d3A9", maxAge: 25 * H, description: "ETH / USD" });
      for (const h of c.holdings.slice(1)) {
        expect(h.stockToken, h.symbol).to.equal(true);
        expect(h.feed.maxAge, h.symbol).to.equal(8 * H);
        expect(h.feed.descriptionIncludes, h.symbol).to.equal(h.symbol);
        expect(h.check, h.symbol).to.deep.equal({ token: "USDG", gapBps: 300 });
      }
      // The feeds confirmed against Chainlink's Robinhood list (scripts/check-official-addresses.js).
      expect(c.holdings.find((h) => h.symbol === "NVDA").feed.feed).to.equal("0x379EC4f7C378F34a1B47E4F3cbeBCbAC3E8E9F15");
      expect(c.aggregators.map((a) => [a.name, a.target, a.functions[0]])).to.deep.equal([
        ["KyberSwap", "0x6131B5fae19EA4f9D964eAc0408E4408b66337b5", "0xe21fd0e9"],
        ["1inch", "0x5A705DE8982235a7fa45bB83dCaCf03a211389C7", "0x07ed2379"],
      ]);
      for (const a of c.aggregators) expect(a.spender).to.equal(a.target);
    });

    it("refuses unsafe dollar settings before anything is sent: the matched-pair tier, a 24/7 feed, a long stock age limit, a check with no pool", function () {
      const ok = { ...chain, holdings: chain.holdings.map((h) => ({ ...h })) };
      expect(() => validateDollarChain(ok)).to.not.throw();
      const bad = (f) => { const c = { ...chain, loanAsset: { ...chain.loanAsset }, holdings: chain.holdings.map((h) => ({ ...h, feed: { ...h.feed } })) }; f(c); return () => validateDollarChain(c); };
      expect(bad((c) => { c.holdings[1].tier = 0; })).to.throw(/tier 0 is not allowed/);
      expect(bad((c) => { c.holdings[1].feed.descriptionIncludes = "NVDA (24/7)"; })).to.throw(/24\/7/);
      expect(bad((c) => { c.holdings[1].feed.maxAge = 24 * H; })).to.throw(/closed market/);
      expect(bad((c) => { c.holdings[1].check = { token: "TSLA", gapBps: 300 }; })).to.not.throw();   // caught at deploy: no NVDA/TSLA pool
      expect(bad((c) => { c.holdings[1].check = { token: "NVDA", gapBps: 300 }; })).to.throw(/not another listed token/);
      expect(bad((c) => { c.holdings[2].maxPositionUsd = 0n; })).to.throw(/weekday survey/);
      expect(bad((c) => { c.holdings.push({ ...c.holdings[1] }); })).to.throw(/listed twice/);
    });

    it("refuses at deploy a feed whose description is wrong or is a 24/7 feed, and a market check with no approved pool", async function () {
      const Feed = await ethers.getContractFactory("MockDescribedFeed");
      const feed247 = await Feed.deploy(8, 150n * 10n ** 8n, "Robinhood NVDA (24/7)");
      const f247 = await A(feed247);
      const nonce = await ethers.provider.getTransactionCount(deployer.address);
      const withNvda = (f) => ({ ...chain, holdings: chain.holdings.map((h) => (h.symbol === "NVDA" ? f(h) : h)) });
      await expectRejects(deployRouted({ ethers, deployer, network: NET, treasury: deployer.address, addressesPath, log: quiet,
        chain: withNvda((h) => ({ ...h, feed: { ...h.feed, feed: chain.holdings[2].feed.feed } })) }), /expected it to name NVDA/);
      await expectRejects(deployRouted({ ethers, deployer, network: NET, treasury: deployer.address, addressesPath, log: quiet,
        chain: withNvda((h) => ({ ...h, feed: { ...h.feed, feed: f247 } })) }), /24\/7/);
      await expectRejects(deployRouted({ ethers, deployer, network: NET, treasury: deployer.address, addressesPath, log: quiet,
        chain: withNvda((h) => ({ ...h, check: { token: "TSLA", gapBps: 300 } })) }), /needs an approved NVDA\/TSLA pool/);
      expect(await ethers.provider.getTransactionCount(deployer.address)).to.equal(nonce);
    });
  });

  describe("The deployment", function () {
    before(async function () {
      d = await deployRouted({ ethers, deployer, network: NET, chain, treasury: deployer.address, kycRegistry: await A(kyc),
        timelockDelay: DELAY, protocolFeeBps: 0, addressesPath, log: quiet });
      record = JSON.parse(fs.readFileSync(addressesPath, "utf8"))[NET].routed;
    });

    it("lists USDG, WETH and the Stock Tokens in the Standard tier, names each X/USDG pool, and nothing else", async function () {
      for (const t of [usdg, weth, nvda, tsla]) expect(await d.registry.tierOf(await A(t))).to.equal(1n);
      for (const t of [weth, nvda, tsla]) expect(await d.registry.poolFeeTier(await A(t), await A(usdg))).to.equal(BigInt(FEE));
      expect(await d.registry.poolFeeTier(await A(nvda), await A(weth))).to.equal(0n);
      expect(d.named).to.equal(true);
    });

    it("prices each token from its own feed, with the Stock Token rules and market checks as configured, and size caps set", async function () {
      const src = async (t) => d.router.tokenSource(await A(t));
      const u = await src(usdg);
      expect(u.fixedOne).to.equal(false);
      expect(u.usd.feed).to.equal(await A(feeds.USDG));
      expect(u.checkToken).to.equal(await A(weth));
      expect(u.checkGapBps).to.equal(200n);
      const n = await src(nvda);
      expect(n.stockToken).to.equal(true);
      expect(n.usd.maxAge).to.equal(BigInt(8 * H));
      expect(n.checkToken).to.equal(await A(usdg));
      expect((await src(weth)).checkToken).to.equal(ethers.ZeroAddress);
      for (const t of [weth, nvda, tsla]) expect(await d.router.maxPositionUsd(await A(t))).to.equal(1_000_000n * 10n ** 18n);
      const [ok, out] = await d.router.quote(await A(nvda), await A(usdg), E("1"));
      expect(ok).to.equal(true);
      expect(Number(ethers.formatUnits(out, 6))).to.be.closeTo(150, 0.01);
    });

    it("writes a dollar-layout record: tokens, tiers, pools, prices, and the audit status", async function () {
      expect(record.layout).to.equal("dollar");
      expect(record.loanAsset).to.equal("USDG");
      expect(record.tokens).to.deep.equal({ USDG: await A(usdg), WETH: await A(weth), NVDA: await A(nvda), TSLA: await A(tsla) });
      expect(record.tiers).to.deep.equal({ USDG: 1, WETH: 1, NVDA: 1, TSLA: 1 });
      expect(Object.keys(record.uniswap.pools)).to.deep.equal(["WETH", "NVDA", "TSLA"]);
      expect(record.prices.NVDA).to.include({ feed: await A(feeds.NVDA), checkToken: "USDG", checkGapBps: 300, stockToken: true });
      expect(record.prices.USDG.maxPositionUsd).to.equal(null);
      expect(record.auditStatus).to.match(/NOT AUDITED/);
      expect(record.aggregators[0].status).to.equal("queued");
    });

    it("after the delay, the announcements execute; then the reserve is funded in USDG", async function () {
      await time.increase(DELAY + 60);
      await refresh();
      await executePending();
      expect(await d.reserve.vaultFactory()).to.equal(await A(d.factory));
      const [approved] = await d.executor.aggregator(await A(agg));
      expect(approved).to.equal(true);
      await usdg.mint(deployer.address, U(50_000));
      await usdg.approve(await A(d.reserve), U(50_000));
      await d.reserve.fund(await A(usdg), U(50_000));
      ready = await takeSnapshot();
    });
  });

  describe("A whole USDG loan", function () {
    let vault;
    beforeEach(async function () {
      await ready.restore();
      const floorBps = await d.registry.minimumDepositBpsForTier(1, TERM * 86400);
      D = (P * floorBps + 9999n) / 10000n;
      await usdg.mint(lender.address, P);
      await usdg.connect(lender).approve(await A(d.factory), P);
      await d.factory.connect(lender).deployVaultWithTier(await A(usdg), borrower.address, P, APR, TERM, false, D, ethers.ZeroAddress, 1);
      vault = await ethers.getContractAt("RoutedVault", await d.factory.allVaults((await d.factory.totalVaults()) - 1n));
      const premium = await vault.insurancePremium();
      await usdg.mint(borrower.address, D + premium);
      await usdg.connect(borrower).approve(await A(vault), D + premium);
      await vault.connect(borrower).payDeposit();
    });

    it("buys NVDA through the fallback pool within the Standard budget, then closes early: lender paid principal plus interest, reserve untouched", async function () {
      const v = await A(vault);
      const [amount, reason] = await d.lens.maxBuy(v, await A(nvda), 50);
      expect(reason).to.equal(0n);
      expect(amount).to.be.greaterThan(0n);
      await expect(vault.connect(borrower).swap(await A(nvda), amount, 1n, FALLBACK))
        .to.emit(vault, "RouteUsed").withArgs(await A(usdg), await A(nvda), ethers.ZeroAddress);
      const held = await vault.heldAmount(await A(nvda));
      console.log(`      [bought ${Number(ethers.formatEther(held)).toFixed(4)} NVDA with ${ethers.formatUnits(amount, 6)} USDG (lens maxBuy, 0.5% margin)]`);
      expect(Number(ethers.formatEther(held))).to.be.closeTo(Number(ethers.formatUnits(amount, 6)) / 150, 0.5);
      await expect(vault.connect(borrower).swap(await A(nvda), U(5_000), 1n, FALLBACK)).to.be.reverted;   // beyond the Standard budget
      const reserveBefore = await usdg.balanceOf(await A(d.reserve));
      await time.increase(2 * 86400);
      await refresh();
      await vault.connect(borrower).settle([], []);
      expect(await vault.settledInsuranceDraw()).to.equal(0n);
      expect(await vault.settledLenderPayout()).to.equal(P + (await vault.settledFee()));
      expect(await nvda.balanceOf(v)).to.equal(0n);
      expect(await usdg.balanceOf(await A(d.reserve))).to.equal(reserveBefore);
    });

    it("market closed: once the NVDA feed is over 8 hours old, NVDA cannot be priced and purchases are refused; TSLA's fresh feed still prices", async function () {
      await time.increase(9 * H);
      await refresh(["NVDA"]);
      const [okN] = await d.router.quote(await A(nvda), await A(usdg), E("1"));
      expect(okN).to.equal(false);
      await expect(vault.connect(borrower).swap(await A(nvda), U(100), 1n, FALLBACK)).to.be.revertedWith("Price unavailable");
      const [okT] = await d.router.quote(await A(tsla), await A(usdg), E("1"));
      expect(okT).to.equal(true);
    });

    it("the issuer's oracle pause makes the Stock Token unreadable, even with a fresh feed", async function () {
      await nvda.setOraclePaused(true);
      const [ok] = await d.router.quote(await A(nvda), await A(usdg), E("1"));
      expect(ok).to.equal(false);
      await nvda.setOraclePaused(false);
      const [ok2] = await d.router.quote(await A(nvda), await A(usdg), E("1"));
      expect(ok2).to.equal(true);
    });

    it("a USDG depeg beyond 2% against the WETH/USDG pool makes USDG unreadable: purchases stop", async function () {
      await feeds.USDG.setAnswer(97n * 10n ** 6n);   // USDG feed says $0.97, the pool still says $1
      const [ok] = await d.router.quote(await A(nvda), await A(usdg), E("1"));
      expect(ok).to.equal(false);
      await expect(vault.connect(borrower).swap(await A(nvda), U(100), 1n, FALLBACK)).to.be.revertedWith("Price unavailable");
    });
  });

  describe("check-carry-config.js on the dollar layout (D1-D4, R1-R5)", function () {
    const run = (r = record) => checkRoutedConfig({ ethers, runner: ethers.provider, record: { routed: r }, pairsConfig: null });
    const byId = (res, id) => res.checks.find((c) => c.id === id);
    beforeEach(async function () { await ready.restore(); });

    it("passes every check on the deployment as made, without the matched-pair checks 1-5", async function () {
      const res = await run();
      const lines = [];
      report(res, (l) => lines.push(l));
      expect(res.ok, lines.join("\n")).to.equal(true);
      expect(res.checks.map((c) => c.id)).to.deep.equal(["D1", "D2 WETH", "D2 NVDA", "D2 TSLA", "D3", "D4", "R1", "R2", "R3", "R4", "R5"]);
    });

    it("D1 fails when a token outside the record is listed", async function () {
      const extra = await (await ethers.getContractFactory("MockERC20")).deploy("Extra", "X", 18);
      await d.registry.addAssetWithTier(await A(extra), 0, 1);
      const c = byId(await run(), "D1");
      expect(c.ok).to.equal(false);
      expect(c.detail).to.match(/NOT RECORDED but listed/);
    });

    it("D4 fails when outage detection differs from the record", async function () {
      const c = byId(await run({ ...record, outageDetection: true }), "D4");
      expect(c.ok).to.equal(false);
      expect(c.detail).to.match(/needs it ON/);
    });

    it("R4 fails when a token is priced from a feed other than the recorded one", async function () {
      const rec = JSON.parse(JSON.stringify(record));
      rec.prices.NVDA.feed = await A(feeds.TSLA);
      const c = byId(await run(rec), "R4");
      expect(c.ok).to.equal(false);
      expect(c.detail).to.match(/NVDA is priced from feed/);
    });

    it("R5: a Stock Token unreadable while its market is closed is reported, not failed; USDG unreadable fails", async function () {
      await time.increase(9 * H);
      await refresh(["NVDA"]);
      let c = byId(await run(), "R5");
      expect(c.ok).to.equal(true);
      expect(c.detail).to.match(/not readable: NVDA \(normal while the US market is closed/);
      await feeds.USDG.setAnswer(97n * 10n ** 6n);
      c = byId(await run(), "R5");
      expect(c.ok).to.equal(false);
      expect(c.detail).to.match(/USDG.*cannot be priced/);
    });
  });

  describe("Outage detection on (as on Robinhood Chain)", function () {
    it("keeps the contract's 30-minute detection on, and announces no switch-off", async function () {
      await ready.restore();
      const before = (readPending()[NET] || []).length;
      const d2 = await deployRouted({ ethers, deployer, network: NET, chain: { ...chain, outageDetection: true }, treasury: deployer.address,
        kycRegistry: await A(kyc), timelockDelay: DELAY, protocolFeeBps: 0, addressesPath, log: quiet });
      expect(await d2.registry.outageGapThreshold()).to.equal(1800n);
      const labels = (readPending()[NET] || []).slice(before).map((p) => p.label).join(" | ");
      expect(labels).to.not.match(/outage detection OFF/);
      const rec = JSON.parse(fs.readFileSync(addressesPath, "utf8"))[NET].routed;
      expect(rec.outageDetection).to.equal(true);
    });
  });
});
