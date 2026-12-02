/**
 * Shared test set-up for the Purchase Plan scripts (build step 6b-2):
 * a Purchase Plan deployed and listed by the real deploy-purchase-plan.js,
 * over real Uniswap V3 pools, ready for plans.
 *
 * Real: Uniswap V3 (factory, cbBTC/USDC and WETH/USDC pools at 0.05%, about
 * $50M each side, with 30 minutes of price history, SwapRouter02, QuoterV2),
 * the audited registry, reserve and identity registry, and every Purchase
 * Plan contract. Stand-ins: the tokens (6, 8 and 18 decimals, as the real
 * ones), the Chainlink feeds and an aggregator.
 *
 * Used by test/CheckPurchasePlanConfig.test.js and
 * test/TimelockWatchPurchasePlan.test.js. (DeployPurchasePlan.test.js keeps
 * its own copy, because it tests each phase of the deployment as it goes.)
 */
const fs = require("fs");
const os = require("os");
const path = require("path");
const { time } = require("@nomicfoundation/hardhat-toolbox/network-helpers");
const { deployPurchasePlan, listPurchasePlanAssets } = require("../../scripts/deploy-purchase-plan");
const { growPoolHistory } = require("../../scripts/grow-pool-history");
const { readPending, writePending } = require("../../scripts/lib/timelock");

const FACTORY_ARTIFACT = require("@uniswap/v3-core/artifacts/contracts/UniswapV3Factory.sol/UniswapV3Factory.json");
const POOL_ARTIFACT = require("@uniswap/v3-core/artifacts/contracts/UniswapV3Pool.sol/UniswapV3Pool.json");
const ROUTER_ARTIFACT = require("@uniswap/swap-router-contracts/artifacts/contracts/SwapRouter02.sol/SwapRouter02.json");
const QUOTER_ARTIFACT = require("@uniswap/v3-periphery/artifacts/contracts/lens/QuoterV2.sol/QuoterV2.json");

const H = 3600;
const FEE = 500;
const PRICES = { WETH: 3000, cbBTC: 60000 };

function isqrt(n) { if (n < 2n) return n; let x = n, y = (x + 1n) / 2n; while (y < x) { x = y; y = (x + n / x) / 2n; } return x; }

/**
 * Builds everything and runs both phases of the deployment, executing what
 * each announces. Options: network (default "hardhat"), delay (default 1
 * hour), withQuoter (default true), record (an existing network entry to
 * merge into, e.g. a carry deployment's), poolUsd (each pool side, default
 * $50M), keepPending (leave the deployment's announcements unexecuted),
 * extraAggregators (more approved routes, e.g. a stand-in Bebop router).
 */
async function setupPurchasePlan({ ethers, deployer, buyer, lender, network = "hardhat", delay = H, withQuoter = true,
  record = null, poolUsd = 50_000_000, keepPending = false, extraAggregators = [] } = {}) {
  const USDC = (x) => ethers.parseUnits(String(x), 6);
  const A = (c) => c.getAddress();
  const quiet = () => {};
  const addressesPath = path.join(os.tmpdir(), `covenza-addresses-ppsetup-${Date.now()}-${Math.floor(Math.random() * 1e6)}.json`);
  if (record) fs.writeFileSync(addressesPath, JSON.stringify({ [network]: record }, null, 2));
  const pending = readPending(); delete pending[network]; writePending(pending);

  const Mock = await ethers.getContractFactory("MockERC20");
  const usdc = await Mock.deploy("Test USDC", "tUSDC", 6);
  const weth = await Mock.deploy("Test WETH", "tWETH", 18);
  const cbbtc = await Mock.deploy("Test cbBTC", "tcbBTC", 8);

  const uniFactory = await new ethers.ContractFactory(FACTORY_ARTIFACT.abi, FACTORY_ARTIFACT.bytecode, deployer).deploy();
  const swapRouter = await new ethers.ContractFactory(ROUTER_ARTIFACT.abi, ROUTER_ARTIFACT.bytecode, deployer)
    .deploy(ethers.ZeroAddress, await A(uniFactory), ethers.ZeroAddress, await A(weth));
  const quoter = withQuoter
    ? await new ethers.ContractFactory(QUOTER_ARTIFACT.abi, QUOTER_ARTIFACT.bytecode, deployer).deploy(await A(uniFactory), await A(weth))
    : null;
  const lp = await (await ethers.getContractFactory("UniswapLiquidityHelper")).deploy();
  for (const t of [usdc, weth, cbbtc]) await t.mint(await A(lp), 10n ** 33n);

  const pools = {};
  async function makePool(symbol, token, decimals, usd) {
    const [t, u] = [await A(token), await A(usdc)];
    await (await uniFactory.createPool(t, u, FEE)).wait();
    const pool = new ethers.Contract(await uniFactory.getPool(t, u, FEE), POOL_ARTIFACT.abi, deployer);
    const num = BigInt(usd) * 10n ** 6n, den = 10n ** BigInt(decimals);
    const tIs0 = BigInt(t) < BigInt(u);
    const Q192 = 2n ** 192n;
    await (await pool.initialize(tIs0 ? isqrt((num * Q192) / den) : isqrt((den * Q192) / num))).wait();
    const xRaw = (BigInt(poolUsd) * 10n ** BigInt(decimals)) / BigInt(usd), yRaw = BigInt(poolUsd) * 10n ** 6n;
    await (await lp.addFullRangeLiquidity(await pool.getAddress(), isqrt(xRaw * yRaw))).wait();
    await growPoolHistory({ ethers, signer: deployer, pool: await pool.getAddress(), target: 1801, step: 600 });
    await (await lp.addFullRangeLiquidity(await pool.getAddress(), 1000n)).wait();
    pools[symbol] = pool;
  }
  await makePool("WETH", weth, 18, PRICES.WETH);
  await makePool("cbBTC", cbbtc, 8, PRICES.cbBTC);
  await time.increase(1860);   // 30 minutes of history (KRAIT-004)

  const Feed = await ethers.getContractFactory("MockDescribedFeed");
  const feeds = {
    USDC: await Feed.deploy(8, 1n * 10n ** 8n, "USDC / USD"),
    WETH: await Feed.deploy(8, BigInt(PRICES.WETH) * 10n ** 8n, "ETH / USD"),
    cbBTC: await Feed.deploy(8, BigInt(PRICES.cbBTC) * 10n ** 8n, "BTC / USD"),
  };
  const refreshFeeds = async () => { for (const f of Object.values(feeds)) await f.setAnswer(await f.answer()); };
  const agg = await (await ethers.getContractFactory("MockAggregator")).deploy();

  let kyc;
  if (record && record.kycRegistry) kyc = await ethers.getContractAt("KYCRegistry", record.kycRegistry, deployer);
  else kyc = await (await ethers.getContractFactory("KYCRegistry")).deploy(deployer.address, deployer.address, 0);
  if (buyer) await kyc.verify(buyer.address, 7, ethers.id(`buyer case ${Date.now()}`));
  if (lender) await kyc.verify(lender.address, 2, ethers.id(`lender case ${Date.now()}`));

  const terms = (down, fee) => ({ downPaymentBps: down, protectionFeeBps: fee, reserveLimitBps: 1000,
    maxPlanValue: USDC(50_000), openPlanCap: USDC(500_000) });
  const chain = {
    chainId: (await ethers.provider.getNetwork()).chainId,
    uniswapFactory: await A(uniFactory), swapRouter02: await A(swapRouter),
    quoterV2: quoter ? await A(quoter) : undefined,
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
      functions: [ethers.id("swap(address,address,uint256)").slice(0, 10)] }, ...extraAggregators],
  };

  async function executePending() {
    const all = readPending();
    const done = [];
    for (const p of all[network] || []) { await (await deployer.sendTransaction({ to: p.target, data: p.data })).wait(); done.push(p.label); }
    all[network] = [];
    writePending(all);
    return done;
  }

  const d = await deployPurchasePlan({ ethers, deployer, network, chain, treasury: deployer.address, kycRegistry: await A(kyc),
    revokedPolicy: "default-pay-surplus", timelockDelay: delay, addressesPath, log: quiet });
  const readRecord = () => JSON.parse(fs.readFileSync(addressesPath, "utf8"))[network];
  if (!keepPending) {
    await time.increase(delay + 1); await refreshFeeds(); await executePending();
    await listPurchasePlanAssets({ ethers, deployer, network, record: readRecord().purchasePlan, chain, log: quiet });
    await time.increase(delay + 1); await refreshFeeds();
    await listPurchasePlanAssets({ ethers, deployer, network, record: readRecord().purchasePlan, chain, log: quiet });
  }

  return { usdc, weth, cbbtc, feeds, agg, kyc, quoter, uniFactory, swapRouter, pools, chain, d, addressesPath,
    readRecord, refreshFeeds, executePending, USDC, FEE, PRICES,
    cleanup() {
      const p = readPending(); delete p[network]; writePending(p);
      if (fs.existsSync(addressesPath)) fs.unlinkSync(addressesPath);
    } };
}

module.exports = { setupPurchasePlan };
