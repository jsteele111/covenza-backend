/**
 * Measures how large a Purchase Plan each asset's pool can carry (Purchase
 * Plan build step 7; listing standard 4, "Exit depth"). READ-ONLY: it sends
 * nothing and needs no signing key. Uses Uniswap's QuoterV2, which works out
 * a trade without making it.
 *
 * For each asset it finds the LARGEST PLAN (in the loan currency) for which:
 *   - selling TEN TIMES that plan's worth of the asset into the approved pool
 *     costs no more than 2% against the Chainlink price (listing standard 4),
 *     and
 *   - buying one plan's worth moves the price no more than 1% (the entry
 *     limit every purchase is held to).
 * Both are measured against Chainlink, so a pool trading away from the feed
 * counts against it, as it would at a sale.
 *
 * Then, by the decisions of 1 December 2026:
 *   - recommended largest plan = HALF the measured figure, rounded down to a
 *     whole $5,000, so the test still passes if the pool loses half its depth.
 *     "Half" is taken as 49%: the pool's fee does not halve with its depth, so
 *     a pool at half depth carries slightly LESS than half (found by
 *     test/MeasurePlanExitDepth.test.js: $100,0xx measured, $49,974 at half
 *     depth, so a plain half rounded to $50,000 would have failed);
 *   - recommended cap on open plans in the asset = 10 x the recommended
 *     largest plan: the amount the test shows can be sold within 2% if every
 *     open plan defaulted together.
 * Below $5,000 the pool is too thin for the listing standard: do not list.
 *
 * The figures are for one moment's depth. Run it again before every listing
 * and whenever a pool's depth changes, and record the result in the listing
 * memo. It does not change any setting: the figures go into
 * deploy-purchase-plan.js (or a setAssetTerms through the timelock) only once
 * Jamie has approved them.
 *
 * Usage (plain node; see main() below):
 *   node scripts/measure-plan-exit-depth.js                  Ethereum, Base and Arbitrum
 *   node scripts/measure-plan-exit-depth.js base             one chain
 */
const { ETHEREUM_PURCHASE_PLAN } = require("./deploy-purchase-plan");

const EXIT_MULTIPLE = 10n;
const EXIT_MAX_COST_BPS = 200n;     // 2%
const ENTRY_MAX_IMPACT_BPS = 100n;  // 1%
const STEP_USD = 5000n;             // recommendations in whole $5,000
const MIN_USD = 1000n;              // search from $1,000 ...
const MAX_USD = 10_000_000n;        // ... to $10,000,000 a plan
const BPS = 10000n;

const FEED_ABI = [
  "function decimals() view returns (uint8)",
  "function description() view returns (string)",
  "function latestRoundData() view returns (uint80, int256 answer, uint256, uint256 updatedAt, uint80)",
];
const QUOTER_ABI = [
  "function quoteExactInputSingle(tuple(address tokenIn, address tokenOut, uint256 amountIn, uint24 fee, uint160 sqrtPriceLimitX96) params) returns (uint256 amountOut, uint160 sqrtPriceX96After, uint32 initializedTicksCrossed, uint256 gasEstimate)",
];

/** A feed's price, as [answer, decimals]; refuses a non-positive or stale answer. */
async function readFeed(ethers, runner, feed, maxAge) {
  const f = new ethers.Contract(feed.feed || feed, FEED_ABI, runner);
  const [, answer, , updatedAt] = await f.latestRoundData();
  const dec = Number(await f.decimals());
  if (answer <= 0n) throw new Error(`feed ${feed.feed || feed} answers ${answer}`);
  if (feed.description) {
    const d = await f.description();
    if (d !== feed.description) throw new Error(`feed ${feed.feed} calls itself "${d}", expected "${feed.description}": wrong address`);
  }
  const provider = runner.provider || runner;
  const now = (await provider.getBlock("latest")).timestamp;
  if (maxAge && now - Number(updatedAt) > maxAge) throw new Error(`feed ${feed.feed || feed} is ${now - Number(updatedAt)}s old, over its ${maxAge}s limit`);
  return { answer, dec };
}

/**
 * Measures one asset. `loan` and `asset` are entries shaped as in
 * ETHEREUM_PURCHASE_PLAN ({ symbol, address, decimals, feed: { feed, maxAge }, poolFee }).
 * Returns figures in the loan currency's units, plus the measurements at the
 * measured and recommended sizes.
 */
async function measureAsset({ ethers, runner, quoter, loan, asset, maxUsd = MAX_USD }) {
  const q = new ethers.Contract(quoter, QUOTER_ABI, runner);
  const lp = await readFeed(ethers, runner, loan.feed, loan.feed.maxAge);
  const ap = await readFeed(ethers, runner, asset.feed, asset.feed.maxAge);
  const laUnit = 10n ** BigInt(loan.decimals), aUnit = 10n ** BigInt(asset.decimals);
  // Value conversions through the two dollar feeds.
  const toAsset = (v) => (v * lp.answer * 10n ** BigInt(ap.dec) * aUnit) / (ap.answer * 10n ** BigInt(lp.dec) * laUnit);
  const toLoan = (a) => (a * ap.answer * 10n ** BigInt(lp.dec) * laUnit) / (lp.answer * 10n ** BigInt(ap.dec) * aUnit);
  // Dollars into the loan currency's units. A dollar token counts one for one;
  // any other (WETH, in the bitcoin/WETH pool scan) is converted at its feed.
  // (Fixed 1 Dec 2026: the scan had read "$1,000" as 1,000 WETH.)
  const dollar = /^USD/.test(loan.symbol);
  const usd = (x) => (dollar ? x * laUnit : (x * laUnit * 10n ** BigInt(lp.dec)) / lp.answer);
  const quote = async (tokenIn, tokenOut, amountIn) => {
    try {
      const [out] = await q.quoteExactInputSingle.staticCall({ tokenIn, tokenOut, amountIn, fee: asset.poolFee, sqrtPriceLimitX96: 0 });
      return out;
    } catch (e) {
      // The quoter refused (no pool, or nothing it can trade): worth nothing.
      // Anything else (the connection failing, a rate limit) is not a
      // measurement: stop and say so, rather than report a pool as thin.
      if (e && (e.code === "CALL_EXCEPTION" || /revert/i.test(String(e.message)))) return 0n;
      throw new Error(`${asset.symbol}: the quote could not be read (${String(e.shortMessage || e.message).slice(0, 160)})`);
    }
  };
  const costBps = (value, got) => (got >= value ? 0n : ((value - got) * BPS) / value);

  /** Exit and entry at a plan of `v` (loan-currency units). */
  async function at(v) {
    const sellValue = v * EXIT_MULTIPLE;
    const out = await quote(asset.address, loan.address, toAsset(sellValue));
    const bought = await quote(loan.address, asset.address, v);
    const exitBps = costBps(sellValue, out);
    const entryBps = costBps(v, toLoan(bought));
    return { plan: v, exitBps, entryBps, ok: exitBps <= EXIT_MAX_COST_BPS && entryBps <= ENTRY_MAX_IMPACT_BPS };
  }

  // Largest whole-dollar plan that passes: both costs only grow with size.
  // Doubles up from $1,000 until a size fails, then halves the gap: so it
  // never asks the pool for a trade far beyond its depth (on a copy of the
  // chain, every tick such a trade crosses is fetched from the connection).
  let lo = 0n, hi = 0n;
  const first = await at(usd(MIN_USD));
  if (first.ok) {
    lo = MIN_USD;
    const cap = BigInt(maxUsd);
    for (let next = MIN_USD * 2n; ; next *= 2n) {
      if (next >= cap) { hi = (await at(usd(cap))).ok ? 0n : cap; if (hi === 0n) lo = cap; break; }
      if ((await at(usd(next))).ok) lo = next; else { hi = next; break; }
    }
    while (hi > 0n && hi - lo > 100n) {   // to the nearest $100
      const mid = (lo + hi) / 2n;
      if ((await at(usd(mid))).ok) lo = mid; else hi = mid;
    }
  }
  const measured = usd(lo);
  const recUsd = (((lo * 49n) / 100n) / STEP_USD) * STEP_USD;
  const recommended = usd(recUsd);
  return {
    symbol: asset.symbol,
    fee: asset.poolFee,
    baseline: first,   // a $1,000 plan: mostly the pool's gap from Chainlink plus its fee
    measured,
    atMeasured: measured > 0n ? await at(measured) : first,
    recommended,
    atRecommended: recommended > 0n ? await at(recommended) : null,
    cap: recommended * EXIT_MULTIPLE,
    tooThin: recommended === 0n,
    prices: { asset: ap, loan: lp },
    check: at,   // measures any other size: check(plan) -> { plan, exitBps, entryBps, ok }
  };
}

/**
 * For an asset whose pool fails, a quick look at every Uniswap V3 fee tier for
 * the pair: does a pool exist, how much liquidity is in range, and what a
 * $1,000 plan would cost (selling 10x, and buying). Informational: choosing a
 * different pool is a listing decision.
 */
async function scanFeeTiers({ ethers, runner, quoter, factory, loan, asset, tiers = [100, 500, 3000, 10000] }) {
  const f = new ethers.Contract(factory, ["function getPool(address, address, uint24) view returns (address)"], runner);
  const out = [];
  for (const fee of tiers) {
    const pool = await f.getPool(asset.address, loan.address, fee);
    if (pool === ethers.ZeroAddress) { out.push({ fee, pool: null }); continue; }
    const liquidity = await new ethers.Contract(pool, ["function liquidity() view returns (uint128)"], runner).liquidity();
    const r = await measureAsset({ ethers, runner, quoter, loan, asset: { ...asset, poolFee: fee }, maxUsd: MIN_USD });
    out.push({ fee, pool, liquidity, exitBps: r.baseline.exitBps, entryBps: r.baseline.entryBps });
  }
  return out;
}

/** The fee-tier scan as lines of plain text. */
function describeTiers(symbol, loanSymbol, tiers) {
  const pct = (b) => `${(Number(b) / 100).toFixed(2)}%`;
  return tiers.map((t) => t.pool === null
    ? `  ${symbol}/${loanSymbol} ${t.fee / 10000}%: no pool`
    : `  ${symbol}/${loanSymbol} ${t.fee / 10000}%: pool ${t.pool}, in-range liquidity ${t.liquidity}; a $1,000 plan: selling 10x costs ${pct(t.exitBps)}, buying ${pct(t.entryBps)}`);
}

/** Measures every asset in a Purchase Plan configuration. */
async function measurePlanExitDepth({ ethers, runner, chain = ETHEREUM_PURCHASE_PLAN, quoter, maxUsd }) {
  const qa = quoter || chain.quoterV2;
  if (!qa) throw new Error("No QuoterV2 address in the configuration.");
  const out = [];
  for (const a of chain.assets) out.push(await measureAsset({ ethers, runner, quoter: qa, loan: chain.loanAsset, asset: a, maxUsd }));
  return out;
}

/** The results as lines of plain text. */
function describe(results, loan, ethers) {
  const money = (x) => `$${Number(ethers.formatUnits(x, loan.decimals)).toLocaleString("en-AU", { maximumFractionDigits: 0 })}`;
  const pct = (b) => `${(Number(b) / 100).toFixed(2)}%`;
  const lines = [];
  for (const r of results) {
    if (r.tooThin) {
      lines.push(`${r.symbol}: TOO THIN at the ${r.fee / 10000}% pool. Measured largest plan ${money(r.measured)}; half of it is under $5,000. Do not list.`);
      lines.push(`  even a $1,000 plan: selling 10x costs ${pct(r.baseline.exitBps)}, buying ${pct(r.baseline.entryBps)}`);
      continue;
    }
    lines.push(`${r.symbol}: measured largest plan ${money(r.measured)} at the ${r.fee / 10000}% pool (selling 10x costs ${pct(r.atMeasured.exitBps)}, buying moves the price ${pct(r.atMeasured.entryBps)})`);
    lines.push(`  a $1,000 plan: selling 10x costs ${pct(r.baseline.exitBps)}, buying ${pct(r.baseline.entryBps)} (the pool's gap from Chainlink, plus its fee)`);
    lines.push(`  recommended largest plan ${money(r.recommended)} (half, less the pool fee's share, to a whole $5,000): selling 10x costs ${pct(r.atRecommended.exitBps)}, buying ${pct(r.atRecommended.entryBps)}`);
    lines.push(`  recommended cap on open plans ${money(r.cap)} (10x the largest plan)`);
  }
  return lines;
}

/**
 * Other chains, for the bitcoin survey of 1 December 2026 (read-only). Each
 * lists its USDC, its bitcoin token, WETH, Chainlink feeds and Uniswap V3
 * factory and QuoterV2. Every feed is checked by its description on chain
 * before it is used, so a wrong address stops the run rather than mismeasures.
 *
 * Sources: Base feeds, Chainlink's reference-data-directory list (BTC / USD
 * heartbeat 1200s, USDC / USD 86400s, ETH / USD 1200s); Base and Arbitrum
 * Uniswap V3 factory and QuoterV2, Uniswap's deployment pages. ARBITRUM FEED
 * ADDRESSES ARE NOT YET CONFIRMED against Chainlink's list: the description
 * check guards this survey; confirm them (check-official-addresses.js) before
 * any deployment.
 */
const H = 3600;
const SURVEY_CHAINS = {
  // Ethereum's Purchase Plan is ETH only (2 December 2026); cbBTC stays in the
  // survey so its pools are re-measured each time.
  ethereum: { chainId: 1n, rpcEnv: "ETHEREUM_MAINNET_RPC_URL", rpcDefault: null, ...ETHEREUM_PURCHASE_PLAN,
    assets: [
      { symbol: "cbBTC", address: "0xcbB7C0000aB88B473b1f5aFd9ef808440eed33Bf", decimals: 8, poolFee: 500,
        feed: { feed: "0xF4030086522a5bEEa4988F8cA5B36dbC97BeE88c", maxAge: 2 * H, description: "BTC / USD" } },
      ...ETHEREUM_PURCHASE_PLAN.assets,
    ],
    extraPairs: [["cbBTC", "WETH"]] },
  base: {
    chainId: 8453n, rpcEnv: "BASE_MAINNET_RPC_URL", rpcDefault: "https://mainnet.base.org",
    uniswapFactory: "0x33128a8fC17869897dcE68Ed026d694621f6FDfD",
    quoterV2: "0x3d4e44Eb1374240CE5F1B871ab261CD16335B76a",
    loanAsset: { symbol: "USDC", address: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", decimals: 6,
      feed: { feed: "0x458138Fc0D67027E9A6778ef40a6ffC318c69061", maxAge: 25 * H, description: "USDC / USD" } },
    assets: [
      { symbol: "cbBTC", address: "0xcbB7C0000aB88B473b1f5aFd9ef808440eed33Bf", decimals: 8, poolFee: 500,
        feed: { feed: "0x32F587986D3fb47601157c19615d568BeD0BCabc", maxAge: 2 * H, description: "BTC / USD" } },
      { symbol: "WETH", address: "0x4200000000000000000000000000000000000006", decimals: 18, poolFee: 500,
        feed: { feed: "0x50015f8b17fb2C290Dde41fDc246ed0dcEE93a8b", maxAge: 2 * H, description: "ETH / USD" } },
    ],
    extraPairs: [["cbBTC", "WETH"]],
  },
  arbitrum: {
    chainId: 42161n, rpcEnv: "ARBITRUM_MAINNET_RPC_URL", rpcDefault: "https://arb1.arbitrum.io/rpc",
    uniswapFactory: "0x1F98431c8aD98523631AE4a59f267346ea31F984",
    quoterV2: "0x61fFE014bA17989E743c5F6cB21bF9697530B21e",
    loanAsset: { symbol: "USDC", address: "0xaf88d065e77c8cC2239327C5EDb3A432268e5831", decimals: 6,
      feed: { feed: "0x50834F3163758fcC1Df9973b6e91f0F0F0434aD3", maxAge: 25 * H, description: "USDC / USD" } },
    assets: [
      { symbol: "WBTC", address: "0x2f2a2543B76A4166549F7aaB2e75Bef0aefC5B0f", decimals: 8, poolFee: 500,
        feed: { feed: "0xd0C7101eACbB49F3deCcCc166d238410D6D46d57", maxAge: 25 * H, description: "WBTC / USD" } },
      { symbol: "WETH", address: "0x82aF49447D8a07e3bd95BD0d56f35241523fBab1", decimals: 18, poolFee: 500,
        feed: { feed: "0x639Fe6ab55C921f74e7fac1ee960C0B6293ba612", maxAge: 25 * H, description: "ETH / USD" } },
    ],
    extraPairs: [["WBTC", "WETH"]],
  },
};

/** Runs the survey on one chain: the measurement, then every fee tier for each pair. */
async function surveyChain({ ethers, provider, name, chain = SURVEY_CHAINS[name], log = console.log }) {
  const net = await provider.getNetwork();
  if (net.chainId !== chain.chainId) throw new Error(`${name}: connected to chain ${net.chainId}, expected ${chain.chainId}.`);
  const block = await provider.getBlockNumber();
  log(`\n=== ${name.toUpperCase()} (chain ${net.chainId}), block ${block} ===`);
  const results = await measurePlanExitDepth({ ethers, runner: provider, chain });
  for (const l of describe(results, chain.loanAsset, ethers)) log(l);
  log("Uniswap V3 pools, every fee tier:");
  const pairs = [...chain.assets.map((a) => [a.symbol, chain.loanAsset.symbol]), ...(chain.extraPairs || [])];
  const bySym = Object.fromEntries([chain.loanAsset, ...chain.assets].map((t) => [t.symbol, t]));
  for (const [a, b] of pairs) {
    const tiers = await scanFeeTiers({ ethers, runner: provider, quoter: chain.quoterV2, factory: chain.uniswapFactory, loan: bySym[b], asset: bySym[a] });
    for (const l of describeTiers(a, b, tiers)) log(l);
  }
  return results;
}

/**
 * Usage (read-only; no key needed; plain node, not hardhat):
 *   node scripts/measure-plan-exit-depth.js                       Ethereum, Base and Arbitrum
 *   node scripts/measure-plan-exit-depth.js base arbitrum         some of them
 * Connections: ETHEREUM_MAINNET_RPC_URL (needed for Ethereum), and
 * BASE_MAINNET_RPC_URL / ARBITRUM_MAINNET_RPC_URL (optional: the chains'
 * public endpoints are used otherwise), read from .env.
 */
async function main() {
  require("dotenv").config({ path: require("path").join(__dirname, "..", ".env") });
  const { ethers } = require("ethers");
  const names = process.argv.slice(2).length ? process.argv.slice(2) : Object.keys(SURVEY_CHAINS);
  console.log(`Purchase Plan exit depth — ${new Date().toISOString()} (read-only)`);
  console.log("Listing standard 4: selling 10x the largest plan costs no more than 2%; buying one plan moves the price no more than 1%.");
  for (const name of names) {
    const chain = SURVEY_CHAINS[name];
    if (!chain) { console.log(`\n${name}: unknown; choose from ${Object.keys(SURVEY_CHAINS).join(", ")}`); continue; }
    const url = process.env[chain.rpcEnv] || chain.rpcDefault;
    if (!url) { console.log(`\n${name}: SKIPPED, no ${chain.rpcEnv} in .env`); continue; }
    try {
      await surveyChain({ ethers, provider: new ethers.JsonRpcProvider(url), name });
    } catch (e) {
      console.log(`\n${name}: FAILED: ${String(e.shortMessage || e.message).slice(0, 300)}`);
      process.exitCode = 1;
    }
  }
  console.log("\nOne moment's depth. Record it in the listing memo; nothing has been changed.");
}

if (require.main === module) {
  main().catch((e) => { console.error(e.message || e); process.exitCode = 1; });
}

module.exports = { measurePlanExitDepth, measureAsset, describe, scanFeeTiers, describeTiers, surveyChain, SURVEY_CHAINS, EXIT_MULTIPLE, EXIT_MAX_COST_BPS, ENTRY_MAX_IMPACT_BPS, STEP_USD };
