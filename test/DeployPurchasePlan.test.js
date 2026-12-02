const { expect } = require("chai");
const { time } = require("@nomicfoundation/hardhat-toolbox/network-helpers");
const { ethers } = require("hardhat");
const fs = require("fs");
const os = require("os");
const path = require("path");
const {
  deployPurchasePlan, listPurchasePlanAssets, validatePlanChain, revokedPolicyFrom,
  ETHEREUM_PURCHASE_PLAN, PURCHASE_PLAN_PRODUCTION,
} = require("../scripts/deploy-purchase-plan");
const { growPoolHistory } = require("../scripts/grow-pool-history");
const { readPending, writePending } = require("../scripts/lib/timelock");

const FACTORY_ARTIFACT = require("@uniswap/v3-core/artifacts/contracts/UniswapV3Factory.sol/UniswapV3Factory.json");
const POOL_ARTIFACT = require("@uniswap/v3-core/artifacts/contracts/UniswapV3Pool.sol/UniswapV3Pool.json");
const ROUTER_ARTIFACT = require("@uniswap/swap-router-contracts/artifacts/contracts/SwapRouter02.sol/SwapRouter02.json");

/**
 * Purchase Plan build step 6b: scripts/deploy-purchase-plan.js, end to end.
 *
 * Real: Uniswap V3 (factory, cbBTC/USDC and WETH/USDC pools at 0.05% with 30
 * minutes of price history, SwapRouter02), the audited AssetRegistry,
 * reserve and identity registry, and the PriceRouter, SwapExecutor and every
 * Purchase Plan contract, all deployed and wired by the script. Stand-ins:
 * the tokens (USDC 6 decimals, cbBTC 8, WETH 18, as the real ones), the
 * Chainlink feeds and an aggregator.
 *
 * Decisions of 1 December 2026: the Purchase Plan has its own registry and
 * price module (the routed registry approves matched pairs only); cbBTC is
 * priced from the BTC / USD feed and checked against its own pool within 2%.
 */
describe("Purchase Plan deployment: deploy-purchase-plan.js, then plans through real Uniswap pools", function () {
  this.timeout(900_000);
  const NET = "hardhat";
  const H = 3600;
  const DELAY = 3600;
  const FEE = 500;
  const USDC = (x) => ethers.parseUnits(String(x), 6);
  const POOL = { target: ethers.ZeroAddress, data: "0x" };
  const PRICES = { WETH: 3000, cbBTC: 60000 };
  const quiet = () => {};

  let deployer, buyer, lender, keeper;
  let usdc, weth, cbbtc, feeds, agg, uniFactory, swapRouter, lp, kyc, chain, d, record, addressesPath, logs;
  const A = (c) => c.getAddress();

  function isqrt(n) { if (n < 2n) return n; let x = n, y = (x + 1n) / 2n; while (y < x) { x = y; y = (x + n / x) / 2n; } return x; }

  /** A full-range X/USDC pool at `usd` dollars per X, about $50M each side, with 30 minutes of history. */
  async function makePool(token, decimals, usd) {
    const [t, u] = [await A(token), await A(usdc)];
    await (await uniFactory.createPool(t, u, FEE)).wait();
    const pool = new ethers.Contract(await uniFactory.getPool(t, u, FEE), POOL_ARTIFACT.abi, deployer);
    // USDC raw per X raw = usd * 1e6 / 10^decimals
    const num = BigInt(usd) * 10n ** 6n, den = 10n ** BigInt(decimals);
    const tIs0 = BigInt(t) < BigInt(u);
    const Q192 = 2n ** 192n;
    await (await pool.initialize(tIs0 ? isqrt((num * Q192) / den) : isqrt((den * Q192) / num))).wait();
    const xRaw = (50_000_000n * 10n ** BigInt(decimals)) / BigInt(usd), yRaw = 50_000_000n * 10n ** 6n;
    await (await lp.addFullRangeLiquidity(await pool.getAddress(), isqrt(xRaw * yRaw))).wait();
    await growPoolHistory({ ethers, signer: deployer, pool: await pool.getAddress(), target: 1801, step: 600 });
    await (await lp.addFullRangeLiquidity(await pool.getAddress(), 1000n)).wait();
    return pool;
  }

  const refreshFeeds = async () => { for (const f of Object.values(feeds)) await f.setAnswer(await f.answer()); };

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
    expect(String(err.message), String(err.message).slice(0, 300)).to.match(re);
  }

  const terms = (down, fee) => ({ downPaymentBps: down, protectionFeeBps: fee, reserveLimitBps: 1000,
    maxPlanValue: USDC(50_000), openPlanCap: USDC(500_000) });

  before(async function () {
    [deployer, buyer, lender, keeper] = await ethers.getSigners();
    addressesPath = path.join(os.tmpdir(), `covenza-addresses-pp-${Date.now()}.json`);
    const pending = readPending(); delete pending[NET]; writePending(pending);

    const Mock = await ethers.getContractFactory("MockERC20");
    usdc = await Mock.deploy("Test USDC", "tUSDC", 6);
    weth = await Mock.deploy("Test WETH", "tWETH", 18);
    cbbtc = await Mock.deploy("Test cbBTC", "tcbBTC", 8);

    uniFactory = await new ethers.ContractFactory(FACTORY_ARTIFACT.abi, FACTORY_ARTIFACT.bytecode, deployer).deploy();
    swapRouter = await new ethers.ContractFactory(ROUTER_ARTIFACT.abi, ROUTER_ARTIFACT.bytecode, deployer)
      .deploy(ethers.ZeroAddress, await A(uniFactory), ethers.ZeroAddress, await A(weth));
    lp = await (await ethers.getContractFactory("UniswapLiquidityHelper")).deploy();
    for (const t of [usdc, weth, cbbtc]) await t.mint(await A(lp), 10n ** 33n);
    await makePool(weth, 18, PRICES.WETH);
    await makePool(cbbtc, 8, PRICES.cbBTC);
    await time.increase(1860);   // 30 minutes of history (KRAIT-004)

    const Feed = await ethers.getContractFactory("MockDescribedFeed");
    feeds = {
      USDC: await Feed.deploy(8, 1n * 10n ** 8n, "USDC / USD"),
      WETH: await Feed.deploy(8, BigInt(PRICES.WETH) * 10n ** 8n, "ETH / USD"),
      cbBTC: await Feed.deploy(8, BigInt(PRICES.cbBTC) * 10n ** 8n, "BTC / USD"),
    };
    agg = await (await ethers.getContractFactory("MockAggregator")).deploy();

    kyc = await (await ethers.getContractFactory("KYCRegistry")).deploy(deployer.address, deployer.address, 0);
    await kyc.verify(buyer.address, 7, ethers.id("buyer case"));
    await kyc.verify(lender.address, 2, ethers.id("lender case"));

    chain = {
      chainId: (await ethers.provider.getNetwork()).chainId,
      uniswapFactory: await A(uniFactory), swapRouter02: await A(swapRouter),
      outageDetection: false,
      loanAsset: { symbol: "USDC", address: await A(usdc), decimals: 6,
        feed: { feed: await A(feeds.USDC), maxAge: 24 * H, description: "USDC / USD" }, check: { token: "WETH", gapBps: 200 } },
      assets: [
        { symbol: "cbBTC", address: await A(cbbtc), decimals: 8, poolFee: FEE,
          feed: { feed: await A(feeds.cbBTC), maxAge: 2 * H, description: "BTC / USD" },
          check: { token: "USDC", gapBps: 200 }, terms: terms(1500, 50) },
        { symbol: "WETH", address: await A(weth), decimals: 18, poolFee: FEE,
          feed: { feed: await A(feeds.WETH), maxAge: 2 * H, description: "ETH / USD" },
          check: null, terms: terms(2500, 30) },
      ],
      aggregators: [{ name: "Test aggregator", target: await A(agg), spender: await A(agg),
        functions: [ethers.id("swap(address,address,uint256)").slice(0, 10)] }],
    };
  });

  after(() => { const p = readPending(); delete p[NET]; writePending(p); });

  // ------------------------------------------------------------------
  describe("The built-in Ethereum configuration (decisions of 1 and 2 December 2026)", function () {
    it("is the production configuration for mainnet, with the confirmed addresses and standard feeds", function () {
      const c = ETHEREUM_PURCHASE_PLAN;
      expect(PURCHASE_PLAN_PRODUCTION.mainnet).to.equal(c);
      expect(c.loanAsset.address).to.equal("0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48");
      expect(c.loanAsset.feed.feed).to.equal("0x8fFfFfd4AfB6115b954Bd326cbe7B4BA576818f6");
      // ETH only on Ethereum (2 December 2026): no usable cbBTC pool there; bitcoin goes on Base.
      expect(c.assets.map((a) => a.symbol)).to.deep.equal(["WETH"]);
      expect(c.assets[0].feed).to.deep.include({ feed: "0x5f4eC3Df9cbd43714FE2740f5E3616155c5b8419", description: "ETH / USD" });
      expect(c.outageDetection).to.equal(false);
    });

    it("approves KyberSwap, 1inch and Bebop's RFQ router: the router only, its swap function only (design choice 4)", function () {
      const c = ETHEREUM_PURCHASE_PLAN;
      expect(c.aggregators.map((a) => a.name)).to.deep.equal(["KyberSwap", "1inch", "Bebop (RFQ)"]);
      const b = c.aggregators[2];
      expect(b).to.deep.equal({ name: "Bebop (RFQ)", target: "0xBeb0009ACa35087ce7cCF11637E24dd1Aad3bf2A",
        spender: "0xBeb0009ACa35087ce7cCF11637E24dd1Aad3bf2A", functions: ["0x9586d0e8"] });
    });

    it("carries the launch terms for ether, 25% / 0.3% / 10%, and the approved sizes: largest plan $65,000, cap $650,000", function () {
      const [eth] = ETHEREUM_PURCHASE_PLAN.assets;
      expect([eth.terms.downPaymentBps, eth.terms.protectionFeeBps, eth.terms.reserveLimitBps]).to.deep.equal([2500, 30, 1000]);
      expect(eth.terms.maxPlanValue).to.equal(USDC(65_000));
      expect(eth.terms.openPlanCap).to.equal(USDC(650_000));
    });

    it("is complete: the configuration check passes, and an asset with no sizes is still refused", function () {
      expect(() => validatePlanChain(ETHEREUM_PURCHASE_PLAN)).to.not.throw();
      const unset = { ...ETHEREUM_PURCHASE_PLAN, assets: [{ ...ETHEREUM_PURCHASE_PLAN.assets[0], terms: { ...ETHEREUM_PURCHASE_PLAN.assets[0].terms, maxPlanValue: null } }] };
      expect(() => validatePlanChain(unset)).to.throw(/largest plan and cap on open plans are not set yet/);
    });

    it("refuses unsafe settings before anything is sent", function () {
      const bad = (mut, re) => { const c = JSON.parse(JSON.stringify(chain, (k, v) => typeof v === "bigint" ? String(v) : v)); mut(c); expect(() => validatePlanChain(c)).to.throw(re); };
      bad((c) => { c.assets[0].terms.downPaymentBps = 1400; }, /below the 15% minimum/);
      bad((c) => { c.assets[0].feed.maxAge = 26 * H; }, /over 25 hours is refused/);
      bad((c) => { c.assets[0].check = { token: "NOPE", gapBps: 200 }; }, /not another listed token/);
      bad((c) => { c.assets[0].terms.openPlanCap = "1"; }, /cap is below the largest plan/);
      bad((c) => { c.assets.push({ ...c.assets[0] }); }, /listed twice/);
    });

    it("needs the partner's revoked-identity policy, by name", function () {
      expect(revokedPolicyFrom("run-to-end")).to.equal(0);
      expect(revokedPolicyFrom("default-pay-surplus")).to.equal(1);
      expect(revokedPolicyFrom("default-hold-surplus")).to.equal(2);
      expect(revokedPolicyFrom(undefined)).to.equal(null);
      expect(() => revokedPolicyFrom("sell-it")).to.throw(/REVOKED_POLICY must be one of/);
    });

    it("refuses a feed whose description is wrong, and a token with the wrong decimals", async function () {
      const wrongFeed = { ...chain, assets: [{ ...chain.assets[0], feed: { ...chain.assets[0].feed, description: "CBBTC / USD" } }, chain.assets[1]] };
      await expectRejects(deployPurchasePlan({ ethers, deployer, network: NET, chain: wrongFeed, treasury: keeper.address,
        kycRegistry: await A(kyc), timelockDelay: DELAY, addressesPath, log: quiet }), /describes itself as "BTC \/ USD", expected "CBBTC \/ USD"/);
      const wrongDecimals = { ...chain, assets: [{ ...chain.assets[0], decimals: 18 }, chain.assets[1]] };
      await expectRejects(deployPurchasePlan({ ethers, deployer, network: NET, chain: wrongDecimals, treasury: keeper.address,
        kycRegistry: await A(kyc), timelockDelay: DELAY, addressesPath, log: quiet }), /has 8 decimals, expected 18/);
    });
  });

  // ------------------------------------------------------------------
  describe("The deployment", function () {
    before(async function () {
      logs = [];
      d = await deployPurchasePlan({ ethers, deployer, network: NET, chain, treasury: keeper.address, kycRegistry: await A(kyc),
        revokedPolicy: "default-pay-surplus", timelockDelay: DELAY, addressesPath, log: (m) => logs.push(m) });
      record = JSON.parse(fs.readFileSync(addressesPath, "utf8"))[NET].purchasePlan;
    });

    it("deploys its own registry, reserve, price module and swap module, and shares only the identity registry", async function () {
      expect(record.kycRegistry).to.equal(await A(kyc));
      expect(record.kycShared).to.equal(true);
      for (const k of ["assetRegistry", "insurancePool", "priceRouter", "swapExecutor", "planAssetSettings", "vaultImplementation", "planFactory", "planLens"]) {
        expect(await ethers.provider.getCode(record[k]), k).to.not.equal("0x");
      }
      expect(await d.template.IDENTITY()).to.equal(await A(kyc));
      expect(await d.template.RESERVE()).to.equal(await A(d.reserve));
      expect(await d.executor.vaults()).to.equal(await A(d.reserve));
      expect(await d.router.registry()).to.equal(await A(d.registry));
    });

    it("lists USDC, cbBTC and WETH in its registry, and nothing else", async function () {
      const listed = await d.registry.getWhitelistedAssets();
      expect(listed.map((a) => a.toLowerCase()).sort()).to.deep.equal([await A(usdc), await A(cbbtc), await A(weth)].map((a) => a.toLowerCase()).sort());
    });

    it("prices each token from its own feed: cbBTC from BTC / USD, checked against its pool within 2%", async function () {
      const s = await d.router.tokenSource(await A(cbbtc));
      expect(s.usd.feed).to.equal(await A(feeds.cbBTC));
      expect(s.checkToken).to.equal(await A(usdc));
      expect(s.checkGapBps).to.equal(200);
      expect((await d.router.tokenSource(await A(usdc))).checkToken).to.equal(await A(weth));
    });

    it("sets the launch plan-wide terms, the policy the partner chose, the 20% maximum rate and the identity requirements", async function () {
      const p = await d.settings.planTerms();
      expect(p.gracePeriod).to.equal(2n * 86400n);
      expect(p.lateFee).to.equal(USDC(10));
      expect(p.inKindWait).to.equal(7n * 86400n);
      expect(p.protocolFeeBps).to.equal(0n);
      expect(await d.settings.instalmentCount()).to.equal(3);
      expect(await d.settings.revokedPolicy()).to.equal(1);
      expect(await d.factory.maxAprBps()).to.equal(2000n);
      expect(await d.factory.requiredBuyerClaims()).to.equal(7n);
      expect(await d.factory.requiredLenderClaims()).to.equal(2n);
      expect(await d.factory.treasury()).to.equal(keeper.address);
    });

    it("announces what must wait: outage detection off, draws until empty, the reserve wiring, the aggregator", async function () {
      const labels = (readPending()[NET] || []).map((p) => p.label).join("\n");
      expect(labels).to.match(/outage detection OFF/);
      expect(labels).to.match(/reserve pays draws in order until empty/);
      expect(labels).to.match(/setVaultFactory/);
      expect(labels).to.match(/aggregator Test aggregator/);
      expect(await d.reserve.vaultFactory()).to.equal(ethers.ZeroAddress);
    });

    it("writes the record: tokens, pools, prices, terms, launch values and the audit status", function () {
      expect(record.tokens.cbBTC).to.equal(chain.assets[0].address);
      expect(record.prices.cbBTC).to.include({ description: "BTC / USD", checkToken: "USDC", checkGapBps: 200 });
      expect(record.assetTerms.WETH.downPaymentBps).to.equal(2500);
      expect(record.launch.revokedPolicy).to.equal("default-pay-surplus");
      expect(record.auditStatus).to.match(/Audited by Zealynx — fixes under verification, final report pending/);
      expect(record.auditStatus).to.match(/NOT AUDITED/);
    });

    it("after the delay, the announcements execute; then the pools are named and the assets announced for listing", async function () {
      await time.increase(DELAY + 1);
      await refreshFeeds();
      const done = await executePending();
      expect(done.length).to.be.at.least(4);
      expect(await d.reserve.vaultFactory()).to.equal(await A(d.factory));
      expect(await d.reserve.maxDrawShareBps()).to.equal(10000n);
      expect(await d.registry.outageGapThreshold()).to.equal(0n);

      const first = await listPurchasePlanAssets({ ethers, deployer, network: NET, record, chain, log: quiet });
      expect(first).to.equal(false);                                  // listing waits on the timelock
      expect(await d.registry.poolFeeTier(await A(cbbtc), await A(usdc))).to.equal(BigInt(FEE));
      expect(await d.settings.isListed(await A(cbbtc))).to.equal(false);

      await time.increase(DELAY + 1);
      await refreshFeeds();
      const second = await listPurchasePlanAssets({ ethers, deployer, network: NET, record, chain, log: quiet });
      expect(second).to.equal(true);
      expect((await d.settings.assetTerms(await A(cbbtc))).downPaymentBps).to.equal(1500n);
      expect((await d.settings.assetTerms(await A(weth))).downPaymentBps).to.equal(2500n);
      const p = readPending(); p[NET] = []; writePending(p);
    });

    it("each listing was announced by the hash of the exact call, as the tools expect", async function () {
      const t = { listed: true, ...chain.assets[0].terms };
      const id = await d.settings.assetTermsId(await A(cbbtc), t);
      expect(id).to.equal(ethers.keccak256(d.settings.interface.encodeFunctionData("setAssetTerms", [await A(cbbtc), t])));
    });
  });

  // ------------------------------------------------------------------
  describe("Plans through the real pools", function () {
    let offerId;
    async function startPlan(price) {
      const tx = await d.factory.connect(buyer).startPlan(offerId, price, POOL, 1n);
      const rc = await tx.wait();
      const ev = rc.logs.map((l) => { try { return d.factory.interface.parseLog(l); } catch { return null; } }).find((e) => e && e.name === "PlanCreated");
      const v = await ethers.getContractAt("PurchasePlanVault", ev.args.vault);
      await usdc.connect(buyer).approve(v, ethers.MaxUint256);
      return v;
    }

    before(async function () {
      await usdc.mint(deployer.address, USDC(1_000_000));
      await usdc.approve(d.reserve, ethers.MaxUint256);
      await d.reserve.fund(usdc, USDC(100_000));
      for (const s of [buyer, lender]) await usdc.mint(s.address, USDC(200_000));
      await usdc.connect(buyer).approve(d.factory, ethers.MaxUint256);
      await usdc.connect(lender).approve(d.factory, USDC(50_000));
      await refreshFeeds();
      const tx = await d.factory.connect(lender).postOffer(cbbtc, 1200, USDC(1_000), USDC(42_500), USDC(50_000), 30 * 86400, true);
      offerId = d.factory.interface.parseLog((await tx.wait()).logs.find((l) => l.address === d.factory.target)).args.id;
    });

    it("a cbBTC that trades more than 2% away from the bitcoin feed is refused: nothing is bought", async function () {
      await refreshFeeds();
      const tx = await d.factory.connect(lender).postOffer(cbbtc, 1200, USDC(1_000), USDC(8_500), USDC(8_500), 86400, false);
      const fresh = d.factory.interface.parseLog((await tx.wait()).logs.find((l) => l.address === d.factory.target)).args.id;
      await feeds.cbBTC.setAnswer(BigInt(PRICES.cbBTC) * 103n * 10n ** 6n);      // the feed 3% above the pool
      await expectRejects(d.factory.connect(buyer).startPlan(fresh, USDC(10_000), POOL, 1n), /Price unavailable/);
      await feeds.cbBTC.setAnswer(BigInt(PRICES.cbBTC) * 10n ** 8n);
    });

    it("a $10,000 bitcoin plan: bought through the cbBTC/USDC pool within 1% of the BTC feed, paid in full, delivered", async function () {
      await refreshFeeds();
      const v = await startPlan(USDC(10_000));
      const held = await v.assetHeld();
      // $10,000 at $60,000 is 0.16667 cbBTC; the pool's 0.05% fee and a little price impact.
      expect(held).to.be.closeTo(16_666_666n, 20_000n);
      const view = await d.lens.plan(v);
      expect(view.priced).to.equal(true);
      expect(view.holdingValue).to.be.closeTo(USDC(10_000), USDC(15));

      for (let i = 1; i <= 3; i++) {
        await time.increaseTo(await v.dueDate(i));
        await v.connect(buyer).payInstalment();
      }
      expect(await cbbtc.balanceOf(buyer.address)).to.equal(held);
      expect(await v.state()).to.equal(2);
    });

    it("a defaulted plan: sold through the real pool at the market, the lender paid, the buyer gets the surplus", async function () {
      await refreshFeeds();
      const v = await startPlan(USDC(10_000));
      await time.increaseTo((await v.startedAt()) + 9n * 86400n + 1n);
      await refreshFeeds();
      const l0 = await usdc.balanceOf(lender.address);
      const b0 = await usdc.balanceOf(buyer.address);
      await v.connect(lender).sell(POOL, 0);
      const s = await v.sale();
      expect(s.soldFor).to.be.closeTo(USDC(10_000), USDC(20));          // two 0.05% pool fees and impact
      expect((await usdc.balanceOf(lender.address)) - l0).to.equal(s.owedToLender);
      expect((await usdc.balanceOf(buyer.address)) - b0).to.equal(s.soldFor - s.owedToLender);
      expect(s.reserveDrawn).to.equal(0n);
    });

    it("the lens and the reserve agree: the reserve has headroom, and its balance holds the fees", async function () {
      const r = await d.lens.reserveStatus(d.factory);
      expect(r.balance).to.equal(USDC(100_000) + USDC(50) * 2n);
      expect(r.headroom).to.be.greaterThan(0n);
    });
  });
});
