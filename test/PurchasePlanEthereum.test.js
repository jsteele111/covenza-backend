const { expect } = require("chai");
const { time } = require("@nomicfoundation/hardhat-toolbox/network-helpers");
const { ethers, network } = require("hardhat");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { deployPurchasePlan, listPurchasePlanAssets, ETHEREUM_PURCHASE_PLAN } = require("../scripts/deploy-purchase-plan");
const { measurePlanExitDepth, describe: describeDepth } = require("../scripts/measure-plan-exit-depth");
const { checkPurchasePlanConfig, reportPurchasePlan } = require("../scripts/check-purchase-plan-config");
const { inspectPool, growPoolHistory } = require("../scripts/grow-pool-history");
const { readPending, writePending } = require("../scripts/lib/timelock");

/**
 * Purchase Plan build step 7 (NOT AUDITED code): the Purchase Plan on a fork
 * of Ethereum mainnet at the latest block, ETH only (Build Plan v2, design
 * choice 5: no usable cbBTC pool on Ethereum; bitcoin goes on Base).
 *
 * Real: USDC and WETH; the Chainlink USDC / USD and ETH / USD feeds (checked
 * by description and age); the Uniswap V3 WETH/USDC 0.05% pool, SwapRouter02
 * and QuoterV2; KyberSwap's router with a LIVE route from its public API;
 * scripts/deploy-purchase-plan.js with the built-in Ethereum configuration,
 * including the approved sizes (largest plan $65,000, cap $650,000). Nothing
 * is sent to the real chain.
 *
 * In order:
 *   1. measure-plan-exit-depth.js on the real pool: today's figures against
 *      the approved sizes.
 *   2. Deploy (zero timelock: the 2-day delay is covered by the local tests),
 *      extend the real pool's price history, wait 31 minutes, list WETH.
 *   3. Plan A bought through the real pool; plan B through a LIVE KyberSwap
 *      route; check-purchase-plan-config.js passes on the copy.
 *   4. Weeks pass. The real Chainlink prices would go stale once the test
 *      jumps days ahead, so from here each real feed is swapped for a
 *      stand-in that keeps its last real price and keeps it fresh (decision
 *      of 1 Dec 2026). The report says so. Plan A is paid in full and the ETH
 *      delivered; plan B misses its first instalment and a keeper sells it
 *      through the real pool after the grace period.
 *
 * Each part needs the one before: once one fails, the rest are skipped
 * rather than left to wait on slow work.
 *
 * Opt-in:  ETHEREUM_MAINNET_RPC_URL in .env, and FORK_ETHEREUM=1 for the run.
 * Needs internet access to aggregator-api.kyberswap.com (no account needed).
 */
const RPC = process.env.ETHEREUM_MAINNET_RPC_URL;
const ENABLED = !!RPC && process.env.FORK_ETHEREUM === "1";
const NET = "hardhat";
const P = ETHEREUM_PURCHASE_PLAN;
const USDC_ADDR = P.loanAsset.address;
const WETH = P.assets.find((a) => a.symbol === "WETH");
const KYBER_API = "https://aggregator-api.kyberswap.com/ethereum/api/v1";
const KYBER = P.aggregators.find((a) => /kyber/i.test(a.name));
const POOL = { target: ethers.ZeroAddress, data: "0x" };
const PLAN_PRICE = 10_000;   // each test plan, in dollars
const U = (x) => ethers.parseUnits(String(x), 6);
const $ = (x) => `$${Number(ethers.formatUnits(x, 6)).toLocaleString("en-AU", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

async function kyberRoute(tokenIn, tokenOut, amountIn, executor, deadline) {
  const q = await fetch(`${KYBER_API}/routes?tokenIn=${tokenIn}&tokenOut=${tokenOut}&amountIn=${amountIn}`, { headers: { "x-client-id": "covenza-test" } });
  const qj = await q.json();
  if (!qj.data || !qj.data.routeSummary) throw new Error(`KyberSwap quote failed: ${JSON.stringify(qj).slice(0, 200)}`);
  const b = await fetch(`${KYBER_API}/route/build`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-client-id": "covenza-test" },
    body: JSON.stringify({ routeSummary: qj.data.routeSummary, sender: executor, recipient: executor, slippageTolerance: 50, deadline }),
  });
  const bj = await b.json();
  if (!bj.data || !bj.data.data) throw new Error(`KyberSwap build failed: ${JSON.stringify(bj).slice(0, 200)}`);
  return { router: bj.data.routerAddress, data: bj.data.data, quotedOut: BigInt(qj.data.routeSummary.amountOut) };
}

(ENABLED ? describe : describe.skip)("Purchase Plan on an Ethereum mainnet fork, ETH only: exit depth, deploy, the real pool, a live KyberSwap purchase, a full plan and a sale", function () {
  this.timeout(3_600_000);
  let deployer, buyer, lender, keeper, d, record, addressesPath, usdc, weth, depth, offerId;
  let planA, planB;
  const frozen = [];
  const report = [];
  const erc20 = (a, r) => new ethers.Contract(a, [
    "function balanceOf(address) view returns (uint256)", "function transfer(address,uint256) returns (bool)",
    "function approve(address,uint256) returns (bool)", "function allowance(address,address) view returns (uint256)",
    "function deposit() payable"], r || deployer);
  const swapRouter = () => new ethers.Contract(P.swapRouter02, [
    "function exactInputSingle(tuple(address tokenIn, address tokenOut, uint24 fee, address recipient, uint256 amountIn, uint256 amountOutMinimum, uint160 sqrtPriceLimitX96) params) payable returns (uint256 amountOut)"], deployer);
  const planFrom = async (rc) => {
    const ev = rc.logs.filter((l) => l.address === d.factory.target).map((l) => d.factory.interface.parseLog(l)).find((e) => e && e.name === "PlanCreated");
    return ethers.getContractAt("PurchasePlanVault", ev.args.vault);
  };

  /** Buys `tokenOut` with the deployer's `tokenIn` through a real Uniswap pool. */
  async function buy(tokenIn, tokenOut, amountIn, fee) {
    await erc20(tokenIn).approve(P.swapRouter02, amountIn);
    await (await swapRouter().exactInputSingle({ tokenIn, tokenOut, fee, recipient: deployer.address, amountIn, amountOutMinimum: 1n, sqrtPriceLimitX96: 0 })).wait();
  }

  /**
   * Swaps a real Chainlink feed for a stand-in at the same address that keeps
   * the feed's last real price, decimals and description, and stays fresh
   * when refreshed. Used only once the test jumps days ahead.
   */
  async function freezeFeed(addr) {
    const real = new ethers.Contract(addr, ["function latestRoundData() view returns (uint80, int256, uint256, uint256, uint80)",
      "function decimals() view returns (uint8)", "function description() view returns (string)"], deployer);
    const [, answer] = await real.latestRoundData();
    const dec = await real.decimals(), desc = await real.description();
    const mock = await (await ethers.getContractFactory("MockDescribedFeed")).deploy(dec, answer, desc);
    await network.provider.send("hardhat_setCode", [addr, await ethers.provider.getCode(await mock.getAddress())]);
    for (let i = 0; i < 5; i++) {
      const v = await ethers.provider.getStorage(await mock.getAddress(), i);
      await network.provider.send("hardhat_setStorageAt", [addr, ethers.toQuantity(i), v]);
    }
    const f = await ethers.getContractAt("MockDescribedFeed", addr);
    await f.setAnswer(answer);
    frozen.push({ f, answer, desc });
  }
  const refreshFeeds = async () => { for (const x of frozen) await x.f.setAnswer(x.answer); };

  before(async function () {
    await network.provider.request({ method: "hardhat_reset", params: [{ forking: { jsonRpcUrl: RPC } }] });
    [deployer, buyer, lender, keeper] = await ethers.getSigners();
    addressesPath = path.join(os.tmpdir(), `covenza-pp-fork-${Date.now()}.json`);
    usdc = erc20(USDC_ADDR); weth = erc20(WETH.address);
    report.push(`Fork of Ethereum mainnet at block ${await ethers.provider.getBlockNumber()}`);
    // USDC for the test, bought through the real WETH/USDC 0.3% pool: NOT the
    // 0.05% pool the Purchase Plan prices from, so its average is untouched.
    await weth.deposit({ value: ethers.parseEther("200") });
    await buy(WETH.address, USDC_ADDR, ethers.parseEther("180"), 3000);
    report.push(`Test funds: 180 WETH sold for ${$(await usdc.balanceOf(deployer.address))} through the WETH/USDC 0.3% pool (not the approved 0.05% pool)`);
  });

  // Each part needs the one before: skip, rather than wait on slow work, once one has failed.
  beforeEach(function () {
    const t = this.currentTest.title;
    const needs = t.startsWith("2.") ? depth : t.startsWith("2b") ? d : t.startsWith("3.") ? d && record && record.listed
      : t.startsWith("3b") ? offerId !== undefined : t.startsWith("3c") ? planA : t.startsWith("4.") ? planA : t.startsWith("4b") ? planB && frozen.length : true;
    if (!needs) { report.push(`SKIPPED (an earlier part failed): ${t.slice(0, 60)}`); this.skip(); }
  });

  after(async function () {
    console.log("\n      " + report.join("\n      ") + "\n");
    const all = readPending(); delete all[NET]; writePending(all);
    if (addressesPath && fs.existsSync(addressesPath)) fs.unlinkSync(addressesPath);
    await network.provider.request({ method: "hardhat_reset", params: [] });
  });

  it("1. measures the real WETH/USDC pool against the approved sizes ($65,000 largest plan, $650,000 cap)", async function () {
    depth = await measurePlanExitDepth({ ethers, runner: ethers.provider, chain: P });
    report.push("EXIT DEPTH (real pool, this block):");
    for (const l of describeDepth(depth, P.loanAsset, ethers)) report.push("  " + l);
    const [w] = depth;
    expect(w.tooThin, "the WETH/USDC pool is too thin for the listing standard").to.equal(false);
    const approved = WETH.terms.maxPlanValue;
    const at = await w.check(approved);
    report.push(`  approved largest plan ${$(approved)}: selling 10x costs ${(Number(at.exitBps) / 100).toFixed(2)}%, buying ${(Number(at.entryBps) / 100).toFixed(2)}%` +
      (w.recommended < approved ? `  — TODAY'S RECOMMENDATION ${$(w.recommended)} IS LOWER: re-measure before launch and lower if it persists` : ""));
    expect(at.ok, "selling 10x the approved largest plan must cost no more than 2% (listing standard 4)").to.equal(true);
  });

  it("2. deploys with the built-in Ethereum configuration: real feeds checked by description and age, KyberSwap and 1inch approved", async function () {
    const kyc = await (await ethers.getContractFactory("KYCRegistry")).deploy(deployer.address, deployer.address, 0);
    await kyc.verify(buyer.address, 7, ethers.id("buyer case"));
    await kyc.verify(lender.address, 2, ethers.id("lender case"));
    d = await deployPurchasePlan({ ethers, deployer, network: NET, chain: P, treasury: deployer.address, kycRegistry: await kyc.getAddress(),
      revokedPolicy: "default-pay-surplus", timelockDelay: 0, addressesPath, log: () => {} });
    record = JSON.parse(fs.readFileSync(addressesPath, "utf8"))[NET];
    const pp = record.purchasePlan;
    expect(pp.uniswap.quoterV2).to.equal(P.quoterV2);
    expect(Object.keys(pp.assetTerms)).to.deep.equal(["WETH"]);
    for (const sym of ["USDC", "WETH"]) {
      report.push(`Feed ${sym}: ${pp.prices[sym].description} ${pp.prices[sym].feed} (age limit ${pp.prices[sym].maxAge}s)`);
    }
    const [approved, spender, fns] = await d.executor.aggregator(KYBER.target);
    expect(approved).to.equal(true);
    expect(spender).to.equal(KYBER.spender);
    expect([...fns]).to.deep.equal(KYBER.functions);
    report.push(`Aggregators approved: ${P.aggregators.map((a) => a.name).join(", ")}`);
  });

  it("2b. extends the real pool's price history, waits 31 minutes, names the pool and lists WETH", async function () {
    const lp = await (await ethers.getContractFactory("UniswapLiquidityHelper", deployer)).deploy();
    await usdc.transfer(await lp.getAddress(), U(2_000));
    await weth.transfer(await lp.getAddress(), ethers.parseEther("1"));
    const cfg = { factory: P.uniswapFactory, tokenA: WETH.address, tokenB: USDC_ADDR, fee: WETH.poolFee, window: 1800 };
    let r = await inspectPool({ ethers, ...cfg });
    expect(r.exists, "WETH/USDC 0.05% pool").to.equal(true);
    const slotsBefore = r.cardinality;
    await growPoolHistory({ ethers, signer: deployer, pool: r.pool, target: r.target });
    r = await inspectPool({ ethers, ...cfg });
    // Stand in for the market's trades until the new slots switch on (tick spacing 10 at 0.05%).
    const pool = new ethers.Contract(r.pool, ["function slot0() view returns (uint160, int24 tick, uint16, uint16, uint16, uint8, bool)"], deployer);
    const n = r.entriesToSwitchOn || 0;
    for (let i = 0; i < n; i++) {
      const tick = Number((await pool.slot0()).tick);
      const lower = Math.floor(tick / 10) * 10 - 10;
      await lp.addRangeLiquidity(r.pool, lower, lower + 30, 1000n);
    }
    report.push(`WETH/USDC pool ${r.pool}: ${slotsBefore} history slots, extended to ${Math.max(slotsBefore, r.target)} (${n} stand-in trades to switch them on)`);
    await time.increase(1860);
    const listed = await listPurchasePlanAssets({ ethers, deployer, network: NET, record: record.purchasePlan, chain: P, log: () => {} });
    expect(listed).to.equal(true);
    const t = await d.settings.assetTerms(WETH.address);
    expect(t.listed).to.equal(true);
    expect(t.maxPlanValue).to.equal(U(65_000));
    expect(t.openPlanCap).to.equal(U(650_000));
    const [ok, out] = await d.router.quote(USDC_ADDR, WETH.address, U(1_000));
    expect(ok, "WETH should be readable once listed").to.equal(true);
    report.push(`WETH listed: ${Number(t.downPaymentBps) / 100}% down, largest plan ${$(t.maxPlanValue)}, cap ${$(t.openPlanCap)}; $1,000 buys ${ethers.formatEther(out)} WETH at the reference price`);
    record.listed = true;
  });

  it("3. plan A bought through the real pool, within the 1% entry limit", async function () {
    await usdc.transfer(lender.address, U(50_000));
    await usdc.transfer(buyer.address, U(30_000));
    // The reserve: one largest plan's reserve limit ($6,500, check P5) and $100,000 at the least.
    const need = U(100_000);
    await usdc.approve(await d.reserve.getAddress(), need);
    await d.reserve.fund(USDC_ADDR, need);
    report.push(`Reserve funded with ${$(need)}`);
    await erc20(USDC_ADDR, lender).approve(await d.factory.getAddress(), U(50_000));
    await erc20(USDC_ADDR, buyer).approve(await d.factory.getAddress(), ethers.MaxUint256);

    const price = U(PLAN_PRICE);
    const tx = await d.factory.connect(lender).postOffer(WETH.address, 1200, U(1_000), price, price * 2n, 30 * 86400, false);
    offerId = d.factory.interface.parseLog((await tx.wait()).logs.find((l) => l.address === d.factory.target)).args.id;
    const [down, fee, loan] = await d.factory.quoteStart(WETH.address, price);
    const [, ref] = await d.router.quote(USDC_ADDR, WETH.address, price);
    planA = await planFrom(await (await d.factory.connect(buyer).startPlan(offerId, price, POOL, 1n)).wait());
    const held = await planA.assetHeld();
    expect(held).to.be.at.least((ref * 99n) / 100n);
    report.push(`Plan A ${$(price)} (down ${$(down)}, fee ${$(fee)}, loan ${$(loan)} at 12%): the real pool delivered ${ethers.formatEther(held)} WETH; ` +
      `reference ${ethers.formatEther(ref)} (${(Number((held - ref) * 10000n / ref) / 100).toFixed(2)}% vs reference)`);
  });

  it("3b. plan B bought through a LIVE KyberSwap route, leaving nothing in the swap module", async function () {
    const price = U(PLAN_PRICE);
    const ex = await d.executor.getAddress();
    const route = await kyberRoute(USDC_ADDR, WETH.address, price.toString(), ex, (await time.latest()) + 3600);
    expect(route.router.toLowerCase()).to.equal(KYBER.target.toLowerCase());
    expect(KYBER.functions).to.include(route.data.slice(0, 10));
    const [, ref] = await d.router.quote(USDC_ADDR, WETH.address, price);
    planB = await planFrom(await (await d.factory.connect(buyer).startPlan(offerId, price, { target: KYBER.target, data: route.data }, 1n)).wait());
    const held = await planB.assetHeld();
    expect(held).to.be.greaterThan(0n);
    expect(await weth.balanceOf(ex)).to.equal(0n);
    expect(await usdc.balanceOf(ex)).to.equal(0n);
    expect(await usdc.allowance(ex, KYBER.spender)).to.equal(0n);
    report.push(`Plan B ${$(price)} through KyberSwap: delivered ${ethers.formatEther(held)} WETH (KyberSwap quoted ${ethers.formatEther(route.quotedOut)}; reference ${ethers.formatEther(ref)}). ` +
      "Swap module left holding nothing; its approval back to zero.");
  });

  it("3c. check-purchase-plan-config.js passes on the fork, with the real pool's exit depth", async function () {
    const r = await checkPurchasePlanConfig({ ethers, runner: ethers.provider, record });
    const lines = [];
    reportPurchasePlan(r, (l) => lines.push(l));
    const fails = r.checks.filter((c) => !c.ok);
    expect(fails.map((c) => `${c.id}: ${c.detail}`), lines.join("\n")).to.deep.equal([]);
    report.push(`Config check L4 WETH: ${r.checks.find((c) => c.id === "L4 WETH").detail}`);
    report.push(`Config check: ${r.checks.length} checks, all pass.`);
  });

  it("4. weeks pass (real feeds replaced by stand-ins at their last real price): plan A is paid in full and the ETH delivered", async function () {
    for (const f of [P.loanAsset.feed.feed, WETH.feed.feed]) await freezeFeed(f);
    report.push(`FROM HERE: the Chainlink feeds are stand-ins holding their last real price (${frozen.map((x) => `${x.desc} ${x.answer}`).join(", ")}), so prices stay fresh as days pass.`);
    await erc20(USDC_ADDR, buyer).approve(await planA.getAddress(), ethers.MaxUint256);
    const lenderBefore = await usdc.balanceOf(lender.address);
    const wethBefore = await weth.balanceOf(buyer.address);
    const held = await planA.assetHeld();   // read before payoff: delivery sets it to zero
    let paid = 0n;
    for (let i = 1; i <= 3; i++) {
      await time.increaseTo((await planA.dueDate(i)) - 600n);   // ten minutes before the due date: no late fee
      await refreshFeeds();
      paid += (await planA.nextInstalment()).total;
      await planA.connect(buyer).payInstalment();
    }
    expect(await planA.state()).to.equal(2n);   // PaidOff
    expect(await planA.assetHeld()).to.equal(0n);   // delivered: nothing left in the plan
    expect((await weth.balanceOf(buyer.address)) - wethBefore).to.equal(held);
    expect((await usdc.balanceOf(lender.address)) - lenderBefore).to.equal(paid);
    report.push(`Plan A paid in 3 weekly instalments: buyer paid ${$(paid)} (lender received all of it, ${$(await planA.interestPaid())} interest); ` +
      `${ethers.formatEther(held)} WETH delivered to the buyer.`);
  });

  it("4b. plan B misses its first instalment; after the grace period a keeper sells through the real pool: lender first, then the bounty, the rest to the buyer", async function () {
    const graceEnd = (await planB.dueDate(1)) + 2n * 86400n;
    if (BigInt(await time.latest()) < graceEnd + 5n * 3600n) await time.increaseTo(graceEnd + 5n * 3600n);
    await refreshFeeds();
    const [, ref] = await d.router.quote(WETH.address, USDC_ADDR, await planB.assetHeld());
    const buyerBefore = await usdc.balanceOf(buyer.address), lenderBefore = await usdc.balanceOf(lender.address);
    const keeperBefore = await usdc.balanceOf(keeper.address);
    await planB.connect(keeper).sell(POOL, 1n);
    const s = await planB.sale();
    expect(await planB.state()).to.equal(3n);    // Sold
    expect(s.soldFor).to.be.at.least((ref * 98n) / 100n);
    expect(s.lenderFromSale + s.reserveDrawn).to.equal(s.owedToLender);
    expect(s.reserveDrawn).to.equal(0n);
    expect((await usdc.balanceOf(lender.address)) - lenderBefore).to.equal(s.lenderFromSale);
    expect((await usdc.balanceOf(buyer.address)) - buyerBefore).to.equal(s.buyerReceived);
    expect((await usdc.balanceOf(keeper.address)) - keeperBefore).to.equal(s.bounty);
    expect(s.soldBy).to.equal(keeper.address);
    expect(s.via).to.equal(ethers.ZeroAddress);
    report.push(`Plan B sold by a keeper after grace, through the real pool: ${$(s.soldFor)} (reference ${$(ref)}). ` +
      `Lender ${$(s.lenderFromSale)} (all it was owed), keeper ${$(s.bounty)}, buyer ${$(s.buyerReceived)}, reserve nothing.`);
  });
});
