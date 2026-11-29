/**
 * Read-only survey of Stock Token liquidity on Robinhood Chain, for
 * aggregator build step 3b (the Uniswap V4 fallback). Sends nothing; needs no key.
 *
 * WHY. Every token the routed product lists needs a FALLBACK POOL: the one
 * pool every exit is proved against, that keepers sell through, and that any
 * chosen route must beat (decision 1, 26 Nov 2026). Most Stock Token liquidity
 * on Robinhood Chain sits in Uniswap V4 (about 73% by public reports, V3 about
 * 26%), and many V4 pools carry "hooks": contracts that run inside every swap
 * and can change its price, take a fee, or refuse it. Before writing a V4
 * fallback we need facts: which pools exist, how deep they are, and what their
 * hooks are allowed to do.
 *
 * FOR EACH STOCK TOKEN against WETH, USDG and native ETH:
 *   1. Uniswap V3 pools at the four standard fees: depth, price history slots
 *      (our audited TWAP checks need more than 1,800), and the output of real
 *      sell quotes of $1k, $10k, $50k and $100k through QuoterV2.
 *   2. Uniswap V4 pools WITHOUT hooks at the standard fee and tick-spacing
 *      pairs, found by computing their pool ids: depth and the same quotes
 *      through V4Quoter.
 *   3. Uniswap V4 pools WITH hooks, found from the PoolManager's Initialize
 *      events: the hook's address and what it is permitted to do (V4 encodes
 *      a hook's permissions in the low 14 bits of its address), whether the
 *      fee is dynamic, whether the hook is an upgradeable proxy, and depth and
 *      quotes as above.
 * Each sell quote is compared with the Chainlink price, so the report shows
 * the real cost of exiting each size, which is what decides whether a pool
 * can be a fallback (the vault's exit floor is the reference price less 2%).
 *
 * BLOCK TIME AND PRICE-HISTORY COVERAGE (added 29 Nov 2026). The audited
 * pool-history rule (KRAIT-004) asks for more than 1,800 history slots for a
 * 30-minute average, which assumes at most one price record per second.
 * Uniswap V3 writes at most one record per block, and Robinhood Chain makes
 * blocks far faster than one a second. Someone trading in every block could
 * then cycle a pool's whole history in minutes, the 30-minute average would
 * fail, and the token's price would become unreadable (the KRAIT-004 attack
 * again). So the survey measures:
 *   - the chain's real time per block (over the last 100,000 blocks, and the
 *     last 1,000);
 *   - for each V3 pool, how far back its history reaches now, and how far it
 *     would reach if someone traded in every block (slots x time per block);
 *   - the slots each pool would need for 30 minutes at the fastest measured
 *     block time, with a margin.
 * The WETH/USDG pools are surveyed too: WETH is a holding, and USDG's market
 * check reads the WETH/USDG pool.
 *
 * ADDRESSES. Uniswap's from developers.uniswap.org (v3 and v4 deployment
 * pages, Robinhood Chain); WETH and USDG from 1inch's Robinhood Chain help
 * page; Stock Tokens and feeds are the candidates already checked by
 * check-robinhood-feeds.js. The script confirms each has code and reports
 * anything that does not answer as expected. Production addresses must still
 * be confirmed from official documentation.
 *
 * Usage (reads ROBINHOOD_MAINNET_RPC_URL from .env.robinhoodMainnet, as
 * check-robinhood-feeds.js does; the public RPC otherwise):
 *   node scripts/survey-robinhood-v4.js
 * Options (PowerShell: $env:NAME="value" first):
 *   TOKENS=NVDA,TSLA      only these tickers
 *   FROM_BLOCK=0          where the hooked-pool search starts (default: chain start)
 *   MAX_LOG_SEARCHES=400  the most log searches the hooked-pool search may use (0 skips it)
 *   CHUNK_BLOCKS=5000000  blocks per log search to start with (it shrinks if the RPC refuses)
 *   TIMEOUT_S=30          seconds before any single request is given up
 *   OUT=path.json         also write the full results as JSON
 *
 * It prints its progress as it goes. The hooked-pool search looks for all the
 * tokens at once, in batches of blocks, and reports how far it has got; if it
 * stops early the rest of the report is still valid and says so.
 */

const fs = require("fs");
const path = require("path");
const { ethers } = require("ethers");

const CHAIN_ID = 4663n;

const UNI = {
  v3Factory: "0x1f7d7550b1b028f7571e69a784071f0205fd2efa",
  v3Quoter: "0x33e885ed0ec9bf04ecfb19341582aadcb4c8a9e7",
  v3SwapRouter02: "0xcaf681a66d020601342297493863e78c959e5cb2",
  v4PoolManager: "0x8366a39cc670b4001a1121b8f6a443a643e40951",
  v4StateView: "0xf3334192d15450cdd385c8b70e03f9a6bd9e673b",
  v4Quoter: "0x8dc178efb8111bb0973dd9d722ebeff267c98f94",
};
const QUOTES = {
  WETH: "0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73",
  USDG: "0x5fc5360d0400a0fd4f2af552add042d716f1d168",
  ETH: ethers.ZeroAddress,          // native ETH: V4 only
};
// Candidates, as checked by check-robinhood-feeds.js.
const STOCKS = [
  { ticker: "NVDA", feed: "0x379EC4f7C378F34a1B47E4F3cbeBCbAC3E8E9F15", token: "0xd0601CE157Db5bdC3162BbaC2a2C8aF5320D9EEC" },
  { ticker: "TSLA", feed: "0x4A1166a659A55625345e9515b32adECea5547C38", token: "0x322F0929c4625eD5bAd873c95208D54E1c003b2d" },
  { ticker: "AMZN", feed: "0xD5a1508ceD74c084eBf3cBe853e2C968fB2a651C", token: "0x12f190a9F9d7D37a250758b26824B97CE941bF54" },
  { ticker: "AMD",  feed: "0x943A29E7ae51A4798823ca9eEd2ed533B2A22C72", token: "0x86923f96303D656E4aa86D9d42D1e57ad2023fdC" },
  { ticker: "PLTR", feed: "0x820ABedFF239034956B7A9d2F0a331f9F075eB4c", token: "0x894E1EC2D74FFE5AEF8Dc8A9e84686acCB964F2A" },
];
const V3_FEES = [100, 500, 3000, 10000];
const V4_STANDARD = [[100, 1], [500, 10], [3000, 60], [10000, 200]];   // fee, tick spacing
const SIZES_USD = [1_000, 10_000, 50_000, 100_000];
const DYNAMIC_FEE_FLAG = 0x800000;
const EIP1967_IMPL = "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc";

// Uniswap V4 Hooks.sol: the permission each low address bit grants.
const HOOK_FLAGS = [
  [13, "beforeInitialize"], [12, "afterInitialize"], [11, "beforeAddLiquidity"], [10, "afterAddLiquidity"],
  [9, "beforeRemoveLiquidity"], [8, "afterRemoveLiquidity"], [7, "beforeSwap"], [6, "afterSwap"],
  [5, "beforeDonate"], [4, "afterDonate"], [3, "beforeSwapReturnsDelta"], [2, "afterSwapReturnsDelta"],
  [1, "afterAddLiquidityReturnsDelta"], [0, "afterRemoveLiquidityReturnsDelta"],
];
const SWAP_FLAGS = ["beforeSwap", "afterSwap", "beforeSwapReturnsDelta", "afterSwapReturnsDelta"];
const TAKE_FLAGS = ["beforeSwapReturnsDelta", "afterSwapReturnsDelta"];

const ERC20 = ["function symbol() view returns (string)", "function decimals() view returns (uint8)", "function balanceOf(address) view returns (uint256)"];
const FEED = ["function description() view returns (string)", "function decimals() view returns (uint8)",
  "function latestRoundData() view returns (uint80, int256, uint256, uint256, uint80)"];
const V3_FACTORY = ["function getPool(address,address,uint24) view returns (address)"];
const V3_POOL = ["function liquidity() view returns (uint128)",
  "function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16 observationIndex, uint16 observationCardinality, uint16 observationCardinalityNext, uint8 feeProtocol, bool unlocked)",
  "function observations(uint256) view returns (uint32 blockTimestamp, int56 tickCumulative, uint160 secondsPerLiquidityCumulativeX128, bool initialized)"];
const TWAP_WINDOW = 1800;            // AssetRegistry.twapWindow at launch (30 minutes)
const HISTORY_MARGIN = 1.25;         // slots needed = 30 minutes / fastest block time, plus 25%
const V3_QUOTER = ["function quoteExactInputSingle((address tokenIn, address tokenOut, uint256 amountIn, uint24 fee, uint160 sqrtPriceLimitX96)) returns (uint256 amountOut, uint160, uint32, uint256)"];
const V4_STATE = ["function getSlot0(bytes32) view returns (uint160 sqrtPriceX96, int24 tick, uint24 protocolFee, uint24 lpFee)",
  "function getLiquidity(bytes32) view returns (uint128)"];
const V4_QUOTER = ["function quoteExactInputSingle(((address currency0, address currency1, uint24 fee, int24 tickSpacing, address hooks) poolKey, bool zeroForOne, uint128 exactAmount, bytes hookData)) returns (uint256 amountOut, uint256 gasEstimate)"];
const V4_INIT = new ethers.Interface(["event Initialize(bytes32 indexed id, address indexed currency0, address indexed currency1, uint24 fee, int24 tickSpacing, address hooks, uint160 sqrtPriceX96, int24 tick)"]);

/** Uniswap V4 PoolId: keccak256(abi.encode(PoolKey)). */
function poolId(key) {
  return ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(
    ["address", "address", "uint24", "int24", "address"], [key.currency0, key.currency1, key.fee, key.tickSpacing, key.hooks]));
}

/** Dollars per WETH (1e18 scale) from a WETH/USDG pool's sqrtPriceX96, USDG counted as $1. */
function wethUsdFromSqrt(sqrtPriceX96, weth, usdg) {
  const Q192 = 2n ** 192n;
  const wethIs0 = BigInt(weth.address) < BigInt(usdg.address);
  const [d0, d1] = wethIs0 ? [weth.decimals, usdg.decimals] : [usdg.decimals, weth.decimals];
  // token1 per token0, 1e18 scale, decimals applied
  const p = (sqrtPriceX96 * sqrtPriceX96 * 10n ** 18n * 10n ** BigInt(d0)) / (Q192 * 10n ** BigInt(d1));
  return wethIs0 ? p : (10n ** 36n) / p;
}

/** A V4 pool key with the currencies in V4's order (lower address first). */
function sortedKey(a, b, fee, tickSpacing, hooks = ethers.ZeroAddress) {
  const [c0, c1] = BigInt(a) < BigInt(b) ? [a, b] : [b, a];
  return { currency0: ethers.getAddress(c0), currency1: ethers.getAddress(c1), fee, tickSpacing, hooks: ethers.getAddress(hooks) };
}

/** The permissions a V4 hook address grants, and a plain-words risk class. */
function hookPermissions(hooks) {
  if (BigInt(hooks) === 0n) return { flags: [], cls: "no hook" };
  const bits = Number(BigInt(hooks) & 0x3fffn);
  const flags = HOOK_FLAGS.filter(([b]) => bits & (1 << b)).map(([, n]) => n);
  const cls = flags.some((f) => TAKE_FLAGS.includes(f)) ? "CAN CHANGE SWAP AMOUNTS (may take a cut or alter the price)"
    : flags.some((f) => SWAP_FLAGS.includes(f)) ? "runs on every swap (can refuse a swap; cannot change its amounts)"
      : flags.length ? "liquidity or setup only (does not run on swaps)" : "no permissions";
  return { flags, cls };
}

let TIMEOUT_MS = 30_000;
function setRequestTimeout(ms) { TIMEOUT_MS = ms; }

/** Runs fn, giving up after TIMEOUT_MS. */
function withTimeout(fn) {
  let timer;
  return Promise.race([
    Promise.resolve().then(fn),
    new Promise((_, rej) => { timer = setTimeout(() => rej(new Error(`no answer within ${TIMEOUT_MS / 1000} s`)), TIMEOUT_MS); }),
  ]).finally(() => clearTimeout(timer));
}

async function tryCall(fn) { try { return await withTimeout(fn); } catch { return undefined; } }

/** Dollar value per whole token from a Chainlink feed (1e18 scale), or undefined. */
async function feedUsd(provider, feed) {
  const f = new ethers.Contract(feed, FEED, provider);
  const [d, r] = [await tryCall(() => f.decimals()), await tryCall(() => f.latestRoundData())];
  if (d === undefined || !r || r[1] <= 0n) return undefined;
  return { usd: BigInt(r[1]) * 10n ** (18n - BigInt(d)), updatedAt: Number(r[3]), description: await tryCall(() => f.description()) };
}

/** Sell quotes of each dollar size: { usd, amountIn, amountOut, outUsd, costPct } or { usd, failed }. */
async function sellQuotes(quoteFn, stock, quote, quotePriceUsd) {
  const out = [];
  for (const usd of SIZES_USD) {
    const amountIn = (BigInt(usd) * 10n ** 18n * 10n ** BigInt(stock.decimals)) / stock.priceUsd;
    const amountOut = await tryCall(() => quoteFn(amountIn));
    if (amountOut === undefined) { out.push({ usd, failed: true }); continue; }
    if (quotePriceUsd === undefined) { out.push({ usd, amountIn: amountIn.toString(), amountOut: amountOut.toString() }); continue; }
    const outUsd = Number(ethers.formatUnits((amountOut * quotePriceUsd) / 10n ** BigInt(quote.decimals), 18));
    out.push({ usd, amountIn: amountIn.toString(), amountOut: amountOut.toString(), outUsd, costPct: (1 - outUsd / usd) * 100 });
  }
  return out;
}

/**
 * PoolManager Initialize events naming any of `tokens` as either currency,
 * searched in batches of blocks. The batch shrinks when the RPC refuses or
 * times out, and grows back after successes. Returns what it found, how far it
 * got, and why it stopped if it did not finish.
 */
async function findV4Pools(provider, tokens, fromBlock, toBlock, { maxSearches, chunk = 5_000_000, minChunk = 10_000, log = () => {} }) {
  const id = V4_INIT.getEvent("Initialize").topicHash;
  const list = tokens.map((t) => ethers.zeroPadValue(t, 32));
  const found = [];
  let searches = 0, reached = { 0: fromBlock - 1, 1: fromBlock - 1 }, stopped;
  const total = toBlock - fromBlock + 1;
  for (const [pos, topics] of [[0, [id, null, list]], [1, [id, null, null, list]]]) {
    let size = chunk, lastPct = -1;
    for (let start = fromBlock; start <= toBlock;) {
      if (searches >= maxSearches) { stopped = `search budget of ${maxSearches} used up`; break; }
      const end = Math.min(toBlock, start + size - 1);
      searches++;
      try {
        const logs = await withTimeout(() => provider.getLogs({ address: UNI.v4PoolManager, topics, fromBlock: start, toBlock: end }));
        for (const lg of logs) found.push(V4_INIT.parseLog(lg).args);
        reached[pos] = end;
        start = end + 1;
        size = Math.min(chunk, size * 2);
        const pct = Math.floor(((end - fromBlock + 1) / total) * 100);
        if (pct >= lastPct + 10 || end === toBlock) {
          log(`  hooked-pool search, ${pos === 0 ? "first" : "second"} pass: ${pct}% of the chain (block ${end}), ${found.length} pool(s) so far, ${searches} searches`);
          lastPct = pct;
        }
      } catch (e) {
        if (size <= minChunk) { stopped = `the RPC refused even ${minChunk.toLocaleString("en-AU")} blocks: ${e.shortMessage || e.message}`; break; }
        size = Math.max(minChunk, Math.floor(size / 4));
      }
    }
    if (stopped) break;
  }
  return { found, searches, covered: !stopped, stopped, reachedBlock: Math.min(reached[0], reached[1]) };
}

/**
 * The chain's real time per block: the average over the last `span` blocks
 * and over the last `recent` blocks. The faster (smaller) of the two is the
 * one that matters for price history.
 */
async function measureBlockTime(provider, latest, { span = 100_000, recent = 1_000 } = {}) {
  const ts = async (n) => Number((await withTimeout(() => provider.getBlock(n))).timestamp);
  const now = await ts(latest);
  const per = async (k) => {
    const n = Math.max(0, latest - k);
    const blocks = latest - n;
    return blocks > 0 ? (now - (await ts(n))) / blocks : undefined;
  };
  const avg = await per(span), rec = await per(recent);
  const fastest = [avg, rec].filter((x) => x !== undefined && x > 0).reduce((m, x) => Math.min(m, x), Infinity);
  return { latest, now, spanBlocks: span, avgSeconds: avg, recentBlocks: recent, recentSeconds: rec, fastestSeconds: Number.isFinite(fastest) ? fastest : undefined };
}

/**
 * What a V3 pool's price history covers: how far back it reaches now, how far
 * it would reach if someone traded in every block, and the slots needed for
 * the 30-minute average at the fastest block time.
 */
function historyVerdict({ slots, oldestAgeSeconds, blockSeconds, window = TWAP_WINDOW, margin = HISTORY_MARGIN }) {
  const worstCaseSeconds = blockSeconds ? slots * blockSeconds : undefined;
  const slotsNeeded = blockSeconds ? Math.ceil((window / blockSeconds) * margin) + 1 : undefined;
  const nowOk = oldestAgeSeconds === undefined ? undefined : oldestAgeSeconds >= window;
  const worstOk = worstCaseSeconds === undefined ? undefined : worstCaseSeconds >= window * margin;
  return { slots, oldestAgeSeconds, worstCaseSeconds, slotsNeeded, nowOk, worstOk, growBy: slotsNeeded && slots < slotsNeeded ? slotsNeeded - slots : 0 };
}

/** Reads a V3 pool's oldest live history record and returns the verdict. */
async function poolHistory(pool, s0, nowTs, blockSeconds) {
  if (!s0) return undefined;
  const card = Number(s0.observationCardinality);
  let o = await tryCall(() => pool.observations((Number(s0.observationIndex) + 1) % card));
  if (!o || !o.initialized) o = await tryCall(() => pool.observations(0));   // the ring has not wrapped yet
  const oldestAgeSeconds = o && o.initialized ? nowTs - Number(o.blockTimestamp) : undefined;
  return historyVerdict({ slots: card, oldestAgeSeconds, blockSeconds });
}

async function survey({ provider, tickers, fromBlock = 0, maxLogSearches = 400, chunk = 5_000_000, timeoutS = 30, log = console.log }) {
  TIMEOUT_MS = timeoutS * 1000;
  const chainId = BigInt(await withTimeout(() => provider.send("eth_chainId", [])));
  if (chainId !== CHAIN_ID) throw new Error(`Connected to chain ${chainId}, not Robinhood Chain (${CHAIN_ID}).`);
  const latest = await withTimeout(() => provider.getBlockNumber());
  log(`Connected to Robinhood Chain at block ${latest}. Measuring block time…`);
  let blockTime;
  try { blockTime = await measureBlockTime(provider, latest); }
  catch (e) { blockTime = { error: e.message }; }
  const bs = blockTime.fastestSeconds;
  log(bs ? `  ${blockTime.avgSeconds?.toFixed(3)} s per block over the last ${blockTime.spanBlocks.toLocaleString()} blocks; ${blockTime.recentSeconds?.toFixed(3)} s over the last ${blockTime.recentBlocks.toLocaleString()}.`
    : `  could not measure (${blockTime.error || "no data"}); history coverage will show the current reach only.`);
  log("Checking the Uniswap and quote-token addresses…");
  const problems = [];
  for (const [name, a] of Object.entries(UNI)) {
    if ((await provider.getCode(a)) === "0x") problems.push(`${name} ${a} has no code`);
  }
  const quotes = {};
  for (const [name, a] of Object.entries(QUOTES)) {
    if (a === ethers.ZeroAddress) { quotes[name] = { name, address: a, decimals: 18 }; continue; }
    const t = new ethers.Contract(a, ERC20, provider);
    const sym = await tryCall(() => t.symbol());
    if (sym === undefined) { problems.push(`${name} ${a} does not answer as a token`); continue; }
    quotes[name] = { name, address: ethers.getAddress(a), symbol: sym, decimals: Number(await t.decimals()) };
  }
  // Dollar prices of the quote tokens, for this survey only: USDG as $1; ETH from ETH_USD if given,
  // otherwise from the deepest Uniswap V3 WETH/USDG pool's current price.
  let ethUsd = process.env.ETH_USD ? BigInt(Math.round(Number(process.env.ETH_USD) * 1e6)) * 10n ** 12n : undefined;
  let ethSource = ethUsd ? "ETH_USD as given" : undefined;
  if (!ethUsd && quotes.WETH && quotes.USDG) {
    const f3 = new ethers.Contract(UNI.v3Factory, V3_FACTORY, provider);
    let best;
    for (const fee of V3_FEES) {
      const a = await tryCall(() => f3.getPool(quotes.WETH.address, quotes.USDG.address, fee));
      if (!a || a === ethers.ZeroAddress) continue;
      const pl = new ethers.Contract(a, V3_POOL, provider);
      const [l, s0] = [await tryCall(() => pl.liquidity()), await tryCall(() => pl.slot0())];
      if (l !== undefined && s0 && (!best || l > best.l)) best = { l, sqrt: s0.sqrtPriceX96, fee, a };
    }
    if (best) {
      ethUsd = wethUsdFromSqrt(best.sqrt, quotes.WETH, quotes.USDG);
      ethSource = `Uniswap V3 WETH/USDG ${best.fee / 1e4}% pool ${best.a}`;
    }
  }
  const quoteUsd = { USDG: 10n ** 18n, WETH: ethUsd, ETH: ethUsd };

  // WETH/USDG: WETH is a holding, and USDG's market check reads this pool.
  const wethPools = [];
  if (quotes.WETH && quotes.USDG) {
    log("WETH/USDG: reading its pools, their history, and quoting WETH sales…");
    const f3 = new ethers.Contract(UNI.v3Factory, V3_FACTORY, provider);
    const q3 = new ethers.Contract(UNI.v3Quoter, V3_QUOTER, provider);
    const wethAsStock = { ...quotes.WETH, token: quotes.WETH.address, ticker: "WETH", priceUsd: ethUsd };
    for (const fee of V3_FEES) {
      const a = await tryCall(() => f3.getPool(quotes.WETH.address, quotes.USDG.address, fee));
      if (!a || a === ethers.ZeroAddress) continue;
      const pool = new ethers.Contract(a, V3_POOL, provider);
      const [liq, s0] = [await tryCall(() => pool.liquidity()), await tryCall(() => pool.slot0())];
      const history = await poolHistory(pool, s0, blockTime.now ?? Math.floor(Date.now() / 1000), bs);
      const quotesOut = ethUsd ? await sellQuotes((amt) => q3.quoteExactInputSingle.staticCall({ tokenIn: quotes.WETH.address, tokenOut: quotes.USDG.address, amountIn: amt, fee, sqrtPriceLimitX96: 0 }).then((r) => r[0]),
        wethAsStock, quotes.USDG, quoteUsd.USDG) : [];
      wethPools.push({ version: "V3", quote: "USDG", fee, address: a, liquidity: liq?.toString(), historySlots: s0 ? Number(s0.observationCardinality) : undefined, history, quotes: quotesOut });
    }
  }

  const v3f = new ethers.Contract(UNI.v3Factory, V3_FACTORY, provider);
  const v3q = new ethers.Contract(UNI.v3Quoter, V3_QUOTER, provider);
  const v4s = new ethers.Contract(UNI.v4StateView, V4_STATE, provider);
  const v4q = new ethers.Contract(UNI.v4Quoter, V4_QUOTER, provider);
  const chosen = STOCKS.filter((x) => !tickers || tickers.includes(x.ticker));
  let search = { found: [], searches: 0, covered: false, stopped: "skipped (MAX_LOG_SEARCHES=0)" };
  if (maxLogSearches > 0) {
    log(`Searching the whole chain for V4 pools (with or without hooks) holding ${chosen.map((x) => x.ticker).join(", ")}…`);
    try { search = await findV4Pools(provider, chosen.map((x) => x.token), fromBlock, latest, { maxSearches: maxLogSearches, chunk, log }); }
    catch (e) { search = { ...search, stopped: e.message }; }
    log(search.covered ? `  done: ${search.found.length} V4 pool(s) found in ${search.searches} searches.` : `  stopped early (${search.stopped}); reached block ${search.reachedBlock}. Continuing with what was found.`);
  }

  const results = [];
  for (const s of chosen) {
    log(`${s.ticker}: reading its pools and quoting sales…`);
    const t = new ethers.Contract(s.token, ERC20, provider);
    const stock = { ...s, symbol: await tryCall(() => t.symbol()), decimals: Number((await tryCall(() => t.decimals())) ?? 18) };
    const f = await feedUsd(provider, s.feed);
    if (!f) { problems.push(`${s.ticker}: feed ${s.feed} unreadable; skipped`); continue; }
    stock.priceUsd = f.usd; stock.feedDescription = f.description; stock.feedAgeHours = (Math.floor(Date.now() / 1000) - f.updatedAt) / 3600;
    const pools = [];

    // 1. V3.
    for (const qn of ["WETH", "USDG"]) {
      const q = quotes[qn]; if (!q) continue;
      for (const fee of V3_FEES) {
        const addr = await tryCall(() => v3f.getPool(s.token, q.address, fee));
        if (!addr || addr === ethers.ZeroAddress) continue;
        const pool = new ethers.Contract(addr, V3_POOL, provider);
        const [liq, s0] = [await tryCall(() => pool.liquidity()), await tryCall(() => pool.slot0())];
        const history = await poolHistory(pool, s0, blockTime.now ?? Math.floor(Date.now() / 1000), bs);
        const quotesOut = await sellQuotes((amt) => v3q.quoteExactInputSingle.staticCall({ tokenIn: s.token, tokenOut: q.address, amountIn: amt, fee, sqrtPriceLimitX96: 0 }).then((r) => r[0]),
          stock, q, quoteUsd[qn]);
        pools.push({ version: "V3", quote: qn, fee, address: addr, liquidity: liq?.toString(), historySlots: s0 ? Number(s0.observationCardinality) : undefined, history, hooks: null, hookClass: "no hook (V3)", quotes: quotesOut });
      }
    }

    // 2 and 3. V4: standard hookless keys, then every key found in Initialize events.
    const keys = [];
    for (const qn of ["WETH", "USDG", "ETH"]) {
      const q = quotes[qn]; if (!q) continue;
      for (const [fee, ts] of V4_STANDARD) keys.push({ qn, key: sortedKey(s.token, q.address, fee, ts) });
    }
    for (const a of search.found.filter((x) => BigInt(x.currency0) === BigInt(s.token) || BigInt(x.currency1) === BigInt(s.token))) {
      const other = BigInt(a.currency0) === BigInt(s.token) ? a.currency1 : a.currency0;
      const qn = Object.keys(quotes).find((n) => BigInt(quotes[n].address) === BigInt(other)) || `other ${other}`;
      const key = { currency0: a.currency0, currency1: a.currency1, fee: Number(a.fee), tickSpacing: Number(a.tickSpacing), hooks: a.hooks };
      if (!keys.some((k) => poolId(k.key) === poolId(key))) keys.push({ qn, key });
    }
    for (const { qn, key } of keys) {
      const id = poolId(key);
      const s0 = await tryCall(() => v4s.getSlot0(id));
      if (!s0 || s0.sqrtPriceX96 === 0n) continue;                     // not initialised
      const liq = await tryCall(() => v4s.getLiquidity(id));
      const perm = hookPermissions(key.hooks);
      let upgradeable;
      if (BigInt(key.hooks) !== 0n) {
        const impl = await tryCall(() => provider.getStorage(key.hooks, EIP1967_IMPL));
        upgradeable = impl !== undefined && BigInt(impl) !== 0n;
      }
      const zeroForOne = BigInt(key.currency0) === BigInt(s.token);
      const q = quotes[qn];
      const quotesOut = q ? await sellQuotes((amt) => v4q.quoteExactInputSingle.staticCall({ poolKey: key, zeroForOne, exactAmount: amt, hookData: "0x" }).then((r) => r[0]),
        stock, q, quoteUsd[qn]) : [];
      pools.push({ version: "V4", quote: qn, fee: key.fee, dynamicFee: (key.fee & DYNAMIC_FEE_FLAG) !== 0, lpFee: Number(s0.lpFee), tickSpacing: key.tickSpacing,
        poolId: id, liquidity: liq?.toString(), hooks: key.hooks, hookFlags: perm.flags, hookClass: perm.cls, hookUpgradeable: upgradeable, quotes: quotesOut });
    }
    results.push({ ticker: s.ticker, token: s.token, symbol: stock.symbol, priceUsd: Number(ethers.formatUnits(stock.priceUsd, 18)),
      feedAgeHours: stock.feedAgeHours, pools });
  }
  return { block: latest, blockTime, wethPools, logSearch: { searches: search.searches, covered: search.covered, stopped: search.stopped, reachedBlock: search.reachedBlock, fromBlock }, problems, ethUsd: ethUsd ? Number(ethers.formatUnits(ethUsd, 18)) : undefined, ethSource, results };
}

function report(r, log = console.log) {
  log(`\nRobinhood Chain Stock Token liquidity survey (read-only), block ${r.block}`);
  const ls = r.logSearch;
  log(ls.covered ? `Pools with hooks: the whole chain was searched (${ls.searches} searches), so every V4 pool holding these tokens is listed.`
    : `Pools with hooks: search NOT complete (${ls.stopped}${ls.reachedBlock !== undefined ? `; reached block ${ls.reachedBlock}` : ""}). V4 pools WITH hooks may be missing below; pools without hooks are all listed.`);
  log(r.ethUsd ? `ETH valued at $${r.ethUsd.toFixed(2)} (${r.ethSource}); USDG at $1.` : "ETH price unknown: WETH and ETH sales are shown as amounts only (set $env:ETH_USD to give one).");
  const bt = r.blockTime || {};
  if (bt.fastestSeconds) {
    const need = historyVerdict({ slots: 0, blockSeconds: bt.fastestSeconds }).slotsNeeded;
    log(`Block time: ${bt.avgSeconds?.toFixed(3)} s average over ${bt.spanBlocks.toLocaleString()} blocks, ${bt.recentSeconds?.toFixed(3)} s over the last ${bt.recentBlocks.toLocaleString()}. ` +
      `A 30-minute price average safe against trading in every block needs ${need.toLocaleString()} history slots per pool (with a 25% margin); the audited rule asks for 1,801.`);
  } else {
    log(`Block time: not measured (${bt.error || "no data"}).`);
  }
  for (const p of r.problems) log(`PROBLEM  ${p}`);
  const historyLine = (h) => {
    if (!h) return "     history: unreadable";
    const m = (x) => (x === undefined ? "?" : x >= 7200 ? `${(x / 3600).toFixed(1)} h` : `${(x / 60).toFixed(1)} min`);
    return `     history: reaches back ${m(h.oldestAgeSeconds)} now${h.nowOk === false ? " (LESS THAN 30 MIN: the price cannot be read now)" : ""}; ` +
      `if traded every block, ${m(h.worstCaseSeconds)}` +
      (h.worstOk === false ? `  ->  TOO SHORT: grow to ${h.slotsNeeded.toLocaleString()} slots (+${h.growBy.toLocaleString()})` : h.worstOk ? "  ->  OK" : "");
  };
  if (r.wethPools && r.wethPools.length) {
    log("\n=== WETH/USDG (WETH is a holding; USDG's market check reads this pool) ===");
    for (const p of r.wethPools) {
      log(`  V3 WETH/USDG  ${p.fee / 1e4}%  liquidity ${p.liquidity}  history ${p.historySlots} slots`);
      log(historyLine(p.history));
      if (p.quotes.length) log("     sell " + p.quotes.map((q) => q.failed ? `$${q.usd / 1000}k: no quote`
        : q.outUsd !== undefined && !Number.isNaN(q.costPct) ? `$${q.usd / 1000}k: cost ${q.costPct.toFixed(2)}%` : `$${q.usd / 1000}k: out ${q.amountOut}`).join("  |  "));
    }
  }
  for (const t of r.results) {
    log(`\n=== ${t.ticker} (${t.symbol}) at $${t.priceUsd.toFixed(2)}; feed updated ${t.feedAgeHours.toFixed(1)} h ago ===`);
    if (t.pools.length === 0) { log("  no pools found"); continue; }
    for (const p of t.pools) {
      const feeTxt = p.version === "V4" ? (p.dynamicFee ? `dynamic fee (now ${p.lpFee / 1e4}%)` : `${p.fee / 1e4}%`) : `${p.fee / 1e4}%`;
      log(`  ${p.version} ${t.ticker}/${p.quote}  ${feeTxt}  liquidity ${p.liquidity}` +
        (p.version === "V3" ? `  history ${p.historySlots} slots` : `  pool ${p.poolId.slice(0, 10)}…`));
      if (p.version === "V3") log(historyLine(p.history));
      if (p.version === "V4") {
        log(`     hook: ${BigInt(p.hooks) === 0n ? "none" : p.hooks}  ->  ${p.hookClass}` +
          (p.hookFlags.length ? `  [${p.hookFlags.join(", ")}]` : "") + (p.hookUpgradeable ? "  UPGRADEABLE PROXY" : ""));
      }
      log("     sell " + p.quotes.map((q) => q.failed ? `$${q.usd / 1000}k: no quote`
        : q.outUsd !== undefined && !Number.isNaN(q.costPct) ? `$${q.usd / 1000}k: cost ${q.costPct.toFixed(2)}%` : `$${q.usd / 1000}k: out ${q.amountOut}`).join("  |  "));
    }
  }
  log("\nCost = how far below the Chainlink price a sale of that size comes out (fees and price impact). The vault's exit floor is the reference price less 2%.");
}

async function main() {
  const root = path.join(__dirname, "..");
  require("dotenv").config({ path: path.join(root, ".env.robinhoodMainnet") });
  const rpc = process.env.ROBINHOOD_MAINNET_RPC_URL || "https://rpc.mainnet.chain.robinhood.com";
  // staticNetwork: no repeated network lookups. The chain is checked once, by eth_chainId, inside survey().
  const provider = new ethers.JsonRpcProvider(rpc, Number(CHAIN_ID), { staticNetwork: true });
  const r = await survey({
    provider,
    tickers: process.env.TOKENS ? process.env.TOKENS.split(",").map((x) => x.trim().toUpperCase()) : undefined,
    fromBlock: Number(process.env.FROM_BLOCK || 0),
    maxLogSearches: Number(process.env.MAX_LOG_SEARCHES ?? 400),
    chunk: Number(process.env.CHUNK_BLOCKS || 5_000_000),
    timeoutS: Number(process.env.TIMEOUT_S || 30),
  });
  report(r);
  if (process.env.OUT) { fs.writeFileSync(process.env.OUT, JSON.stringify(r, null, 2)); console.log(`\nFull results written to ${process.env.OUT}`); }
}

if (require.main === module) {
  main().catch((e) => { console.error(e.shortMessage || e.message); process.exitCode = 1; });
}

module.exports = { survey, report, findV4Pools, setRequestTimeout, poolId, sortedKey, hookPermissions, wethUsdFromSqrt, measureBlockTime, historyVerdict, poolHistory, UNI, QUOTES, STOCKS };
