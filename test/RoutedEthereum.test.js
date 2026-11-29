const { expect } = require("chai");
const { time } = require("@nomicfoundation/hardhat-toolbox/network-helpers");
const { ethers, network } = require("hardhat");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { deployRouted, ETHEREUM_ROUTED } = require("../scripts/deploy-routed");
const { approvePool } = require("../scripts/deploy-ethereum-carry");
const { inspectPool, growPoolHistory } = require("../scripts/grow-pool-history");
const { readPending, writePending } = require("../scripts/lib/timelock");

/**
 * Aggregator build step 4c (NOT AUDITED code): a whole routed loan on a fork
 * of Ethereum mainnet at the latest block. Real everything:
 *   - scripts/deploy-routed.js with the built-in Ethereum configuration: the
 *     real Chainlink ETH/USD and stETH/ETH feeds (checked by description and
 *     age), wstETH's real stEthPerToken(), the real Uniswap V3 wstETH/WETH
 *     0.01% pool and SwapRouter02, and KyberSwap's and 1inch's real routers;
 *   - a LIVE KyberSwap route, fetched from KyberSwap's public API for this
 *     block and built for our SwapExecutor;
 *   - a LIVE 1inch route the same way, when ONEINCH_API_KEY is given for the
 *     run (1inch's API needs a key from a free 1inch Business account;
 *     without one that purchase is skipped and the report says so);
 *   - the RoutedVaultLens figures checked against the real pool.
 *
 * Nothing is sent to the real chain.
 *
 * Opt-in:  ETHEREUM_MAINNET_RPC_URL in .env, and FORK_ETHEREUM=1 for the run.
 * Needs internet access to aggregator-api.kyberswap.com (no account needed)
 * and, for the 1inch purchase, api.1inch.com with $env:ONEINCH_API_KEY="…".
 *
 * Two limits, on purpose:
 *   - The loan is closed early by the borrower rather than run for 90 days,
 *     and the timelock is zero. Jumping days ahead would leave the real
 *     Chainlink prices too old to use. The full term and the 2-day timelock
 *     are covered by test/DeployRouted.test.js and the carry rehearsal.
 *   - The real pool's price history must first be extended (as in the other
 *     Ethereum fork tests), then 31 minutes pass so the 30-minute average is
 *     live. The KyberSwap route is built after that wait, with a deadline an
 *     hour ahead.
 */
const RPC = process.env.ETHEREUM_MAINNET_RPC_URL;
const ENABLED = !!RPC && process.env.FORK_ETHEREUM === "1";
const E = ethers.parseEther;
const F = (x, dp = 6) => Number(ethers.formatEther(x)).toFixed(dp);
const NET = "hardhat";

const KYBER_API = "https://aggregator-api.kyberswap.com/ethereum/api/v1";
const KYBER_ROUTER = ETHEREUM_ROUTED.aggregators[0].target;
const ONEINCH_API = "https://api.1inch.com/swap/v6.1/1";
const ONEINCH_ROUTER = ETHEREUM_ROUTED.aggregators.find((a) => a.name === "1inch").target;
const ONEINCH_KEY = process.env.ONEINCH_API_KEY;

/** A 1inch route built for our SwapExecutor: it calls the router and receives the output. */
async function oneinchRoute(tokenIn, tokenOut, amountIn, executor) {
  const q = new URLSearchParams({ src: tokenIn, dst: tokenOut, amount: amountIn, from: executor, receiver: executor,
    slippage: "0.5", disableEstimate: "true", compatibility: "true" });
  const r = await fetch(`${ONEINCH_API}/swap?${q}`, { headers: { authorization: `Bearer ${ONEINCH_KEY}`, accept: "application/json" } });
  const j = await r.json();
  if (!j.tx || !j.tx.data) throw new Error(`1inch swap build failed (HTTP ${r.status}): ${JSON.stringify(j).slice(0, 200)}`);
  return { router: j.tx.to, data: j.tx.data, quotedOut: BigInt(j.dstAmount) };
}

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

(ENABLED ? describe : describe.skip)("Routed product on an Ethereum mainnet fork: deploy, a live KyberSwap purchase, an early close through the real pool", function () {
  this.timeout(1_800_000);
  const P = E("10"), D = E("1.25"), APR = 200, TERM = 90;
  let deployer, lender, borrower, d, lens, vault, weth, wst, addressesPath;
  const report = [];
  const erc20 = (a, r) => new ethers.Contract(a, [
    "function balanceOf(address) view returns (uint256)", "function transfer(address,uint256) returns (bool)",
    "function approve(address,uint256) returns (bool)", "function allowance(address,address) view returns (uint256)",
    "function deposit() payable"], r || deployer);

  before(async function () {
    await network.provider.request({ method: "hardhat_reset", params: [{ forking: { jsonRpcUrl: RPC } }] });
    [deployer, lender, borrower] = await ethers.getSigners();
    addressesPath = path.join(os.tmpdir(), `covenza-routed-fork-${Date.now()}.json`);
    weth = erc20(ETHEREUM_ROUTED.weth); wst = erc20(ETHEREUM_ROUTED.wstETH);
    report.push(`Fork of Ethereum mainnet at block ${await ethers.provider.getBlockNumber()}`);
  });

  after(async function () {
    console.log("\n      " + report.join("\n      ") + "\n");
    const all = readPending(); delete all[NET]; writePending(all);
    if (addressesPath && fs.existsSync(addressesPath)) fs.unlinkSync(addressesPath);
    await network.provider.request({ method: "hardhat_reset", params: [] });
  });

  it("deploys with the built-in Ethereum configuration: real feeds checked by description and age, KyberSwap and 1inch approved", async function () {
    const kyc = await (await ethers.getContractFactory("KYCRegistry")).deploy(deployer.address, deployer.address, 0);
    for (const s of [lender, borrower]) await kyc.verify(s.address, 7, ethers.id("case"));
    const logs = [];
    d = await deployRouted({ ethers, deployer, network: NET, chain: ETHEREUM_ROUTED, treasury: deployer.address,
      kycRegistry: await kyc.getAddress(), timelockDelay: 0, protocolFeeBps: 0, addressesPath, log: (m) => logs.push(m) });
    lens = d.lens;
    const [approved, spender, fns] = await d.executor.aggregator(KYBER_ROUTER);
    expect(approved).to.equal(true);
    expect(spender).to.equal(KYBER_ROUTER);
    expect(fns).to.deep.equal(["0xe21fd0e9"]);
    const [approved1, spender1, fns1] = await d.executor.aggregator(ONEINCH_ROUTER);
    expect(approved1).to.equal(true);
    expect(spender1).to.equal(ONEINCH_ROUTER);
    expect(fns1).to.deep.equal(["0x07ed2379"]);
    expect(d.named).to.equal(false);   // the real pool's history is too short until extended (KRAIT-004)
    const rec = JSON.parse(fs.readFileSync(addressesPath, "utf8"))[NET].routed;
    report.push(`Feeds as deployed: ETH/USD ${rec.prices.wethUsd.feed} (age limit ${rec.prices.wethUsd.maxAge}s, bounds ${rec.prices.wethUsd.minAnswer}..${rec.prices.wethUsd.maxAnswer}); ` +
      `stETH/ETH ${rec.prices.pairCheck.feed} (age limit ${rec.prices.pairCheck.maxAge}s)`);
  });

  it("extends the real pool's history, waits 31 minutes, approves the pool, and prices wstETH within 0.5% of the market feed x rate", async function () {
    const cfg = { factory: ETHEREUM_ROUTED.uniswapFactory, tokenA: ETHEREUM_ROUTED.wstETH, tokenB: ETHEREUM_ROUTED.weth, fee: ETHEREUM_ROUTED.poolFee, window: 1800 };
    let r = await inspectPool({ ethers, ...cfg });
    await growPoolHistory({ ethers, signer: deployer, pool: r.pool, target: r.target });
    r = await inspectPool({ ethers, ...cfg });
    // Stand in for the market's trades until the new slots switch on.
    const lp = await (await ethers.getContractFactory("UniswapLiquidityHelper", deployer)).deploy();
    await weth.deposit({ value: E("2") });
    await weth.transfer(await lp.getAddress(), E("2"));
    await deployer.sendTransaction({ to: ETHEREUM_ROUTED.wstETH, value: E("2") });
    await wst.transfer(await lp.getAddress(), await wst.balanceOf(deployer.address));
    const pool = new ethers.Contract(r.pool, ["function slot0() view returns (uint160, int24 tick, uint16, uint16, uint16, uint8, bool)"], deployer);
    for (let i = 0; i < r.entriesToSwitchOn; i++) {
      const tick = Number((await pool.slot0()).tick);
      await lp.addRangeLiquidity(r.pool, tick - 10, tick + 10, 1000n);
    }
    await time.increase(1860);
    expect(await approvePool({ ethers, deployer, network: NET, registry: d.registry, chain: ETHEREUM_ROUTED, log: () => {} })).to.equal(true);

    const [ok, out] = await d.router.quote(ETHEREUM_ROUTED.wstETH, ETHEREUM_ROUTED.weth, E("1"));
    expect(ok, "wstETH should be readable once the pool is approved").to.equal(true);
    const feed = new ethers.Contract(ETHEREUM_ROUTED.pairCheckFeed.feed, ["function latestRoundData() view returns (uint80, int256, uint256, uint256, uint80)"], deployer);
    const [, steth] = await feed.latestRoundData();
    const rate = await new ethers.Contract(ETHEREUM_ROUTED.wstETH, ["function stEthPerToken() view returns (uint256)"], deployer).stEthPerToken();
    const check = Number(ethers.formatEther(steth)) * Number(ethers.formatEther(rate));
    const gap = Math.abs(Number(ethers.formatEther(out)) - check) / check * 100;
    report.push(`Reference price: 1 wstETH = ${F(out)} WETH; market feed x rate ${check.toFixed(6)}; gap ${gap.toFixed(3)}% (limit 0.5%)`);
    expect(gap).to.be.lessThan(0.5);
    const cap = await d.router.maxPosition(ETHEREUM_ROUTED.wstETH, ETHEREUM_ROUTED.weth);
    report.push(`Size cap $1,000,000 = ${F(cap, 2)} WETH at the real ETH/USD price`);
  });

  it("opens a 10 WETH loan with the 12.5% deposit; the routed reserve is funded", async function () {
    await weth.connect(deployer).deposit({ value: E("20") });
    await weth.approve(await d.reserve.getAddress(), E("20"));
    await d.reserve.fund(ETHEREUM_ROUTED.weth, E("20"));
    await erc20(ETHEREUM_ROUTED.weth, lender).deposit({ value: P });
    await erc20(ETHEREUM_ROUTED.weth, lender).approve(await d.factory.getAddress(), P);
    await d.factory.connect(lender).deployVaultWithTier(ETHEREUM_ROUTED.weth, borrower.address, P, APR, TERM, false, D, ethers.ZeroAddress, 0);
    vault = await ethers.getContractAt("RoutedVault", await d.factory.allVaults(0));
    const premium = await vault.insurancePremium();
    const bw = erc20(ETHEREUM_ROUTED.weth, borrower);
    await bw.deposit({ value: D + premium });
    await bw.approve(await vault.getAddress(), D + premium);
    await vault.connect(borrower).payDeposit();
    expect(await d.reserve.isRegisteredVault(await vault.getAddress())).to.equal(true);
    report.push(`Loan: 10 WETH at 2% for 90 days; deposit 1.25 WETH, premium ${F(premium)} WETH`);
  });

  it("buys a little wstETH through a LIVE 1inch route (general swap function only), leaving no approval behind", async function () {
    if (!ONEINCH_KEY) {
      report.push("1inch purchase SKIPPED: no ONEINCH_API_KEY for this run.");
      this.skip();
    }
    const amount = E("0.5");
    const route = await oneinchRoute(ETHEREUM_ROUTED.weth, ETHEREUM_ROUTED.wstETH, amount.toString(), await d.executor.getAddress());
    expect(route.router.toLowerCase(), "1inch should route through its AggregationRouterV6").to.equal(ONEINCH_ROUTER.toLowerCase());
    expect(route.data.slice(0, 10), "1inch returned a shortcut function, not its general swap: add it only after review")
      .to.equal("0x07ed2379");
    const before = await vault.heldAmount(ETHEREUM_ROUTED.wstETH);
    await expect(vault.connect(borrower).swap(ETHEREUM_ROUTED.wstETH, amount, 1n, { target: ONEINCH_ROUTER, data: route.data }))
      .to.emit(vault, "RouteUsed").withArgs(ETHEREUM_ROUTED.weth, ETHEREUM_ROUTED.wstETH, ONEINCH_ROUTER);
    const got = (await vault.heldAmount(ETHEREUM_ROUTED.wstETH)) - before;
    expect(got).to.be.greaterThan(0n);
    expect(await weth.allowance(await d.executor.getAddress(), ONEINCH_ROUTER)).to.equal(0n);
    expect(await wst.balanceOf(await d.executor.getAddress())).to.equal(0n);
    report.push(`1inch route (function 0x07ed2379): ${F(amount)} WETH -> ${F(got)} wstETH (1inch quoted ${F(route.quotedOut)}); approval back to zero`);
  });

  it("buys wstETH through a LIVE KyberSwap route, inside the 1% entry limit and the full-exit check through the real pool", async function () {
    const [amount, reason] = await lens.maxBuy(await vault.getAddress(), ETHEREUM_ROUTED.wstETH, 50);   // 0.5% margin
    expect(reason).to.equal(0n);
    const [, poolOut] = await lens.quoteBuy.staticCall(await vault.getAddress(), ETHEREUM_ROUTED.wstETH, amount);
    const deadline = (await time.latest()) + 3600;
    const route = await kyberRoute(ETHEREUM_ROUTED.weth, ETHEREUM_ROUTED.wstETH, amount.toString(), await d.executor.getAddress(), deadline);
    expect(route.router.toLowerCase()).to.equal(KYBER_ROUTER.toLowerCase());
    expect(route.data.slice(0, 10)).to.equal("0xe21fd0e9");

    await expect(vault.connect(borrower).swap(ETHEREUM_ROUTED.wstETH, amount, 1n, { target: KYBER_ROUTER, data: route.data }))
      .to.emit(vault, "RouteUsed").withArgs(ETHEREUM_ROUTED.weth, ETHEREUM_ROUTED.wstETH, KYBER_ROUTER);
    const held = await vault.heldAmount(ETHEREUM_ROUTED.wstETH);
    expect(held).to.be.greaterThan(0n);
    expect(await wst.balanceOf(await d.executor.getAddress())).to.equal(0n);
    expect(await weth.balanceOf(await d.executor.getAddress())).to.equal(0n);
    expect(await weth.allowance(await d.executor.getAddress(), KYBER_ROUTER)).to.equal(0n);
    report.push(`Bought with ${F(amount)} WETH (lens maxBuy, 0.5% margin): KyberSwap delivered ${F(held)} wstETH ` +
      `(KyberSwap quoted ${F(route.quotedOut)}; the real pool alone would have paid ${F(poolOut)})`);
    report.push("Executor left holding nothing; its approval to KyberSwap is back to zero.");
  });

  it("the lens agrees with the real pool: the holding's value, and a sale quote equal to what settlement receives", async function () {
    const [h] = await lens.holdings(await vault.getAddress());
    const [, ref] = await d.router.quote(ETHEREUM_ROUTED.wstETH, ETHEREUM_ROUTED.weth, h.amount);
    expect(h.priced).to.equal(true);
    expect(h.value).to.equal(ref);
    const b = await lens.budgets(await vault.getAddress());
    report.push(`Holding worth ${F(h.value)} WETH at the reference price; exposure room ${F(b.exposureRoom)}, loss room ${F(b.lossRoom)} WETH`);
    const s = await lens.settleStatus(await vault.getAddress());
    expect(s.beforeDeadline).to.equal(true);
    expect(s.keeperMayNow).to.equal(false);
  });

  it("the borrower closes early: the real pool takes the whole holding, the lender gets principal plus interest so far, the reserve pays nothing", async function () {
    const v = await vault.getAddress();
    const [filled, out, floorOut] = await lens.quoteSell.staticCall(v, ETHEREUM_ROUTED.wstETH, 0);
    expect(filled).to.equal(true);
    expect(out).to.be.greaterThan(floorOut);
    const cash = await weth.balanceOf(v);
    const reserveBefore = await weth.balanceOf(await d.reserve.getAddress());
    await vault.connect(borrower).settle([], []);
    const returned = await vault.settledTotalReturned();
    expect(returned).to.equal(cash + out);
    const lenderPaid = await vault.settledLenderPayout();
    const fee = await vault.settledFee();
    expect(lenderPaid).to.equal(P + fee);
    expect(await vault.settledInsuranceDraw()).to.equal(0n);
    expect(await weth.balanceOf(await d.reserve.getAddress())).to.equal(reserveBefore);
    expect(await wst.balanceOf(v)).to.equal(0n);
    expect(await vault.isSettled()).to.equal(true);
    report.push(`Early close through the real pool: lens quoted ${F(out)} WETH, the vault received exactly that (floor ${F(floorOut)}). ` +
      `Returned ${F(returned)}; lender ${F(lenderPaid)} (interest ${F(fee)}); borrower ${F(await vault.settledBorrowerPayout())}; reserve 0`);
  });
});
