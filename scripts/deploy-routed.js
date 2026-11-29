/**
 * Deploys the ROUTED product (aggregator build step 4a, NOT AUDITED): loans
 * made from the RoutedVault template, which prices through the PriceRouter and
 * trades through the SwapExecutor (approved aggregators, or the pair's
 * fallback Uniswap pool).
 *
 * WHAT IS SEPARATE AND WHAT IS SHARED (decisions of 28 Nov 2026):
 *
 *   - Its OWN protection reserve (decision 1). A reserve pays only the vaults
 *     of the one factory wired to it, so the unaudited routed code can never
 *     draw on the reserve that protects the audited carry product. A loss in
 *     the routed product stays inside the routed reserve.
 *   - Its OWN AssetRegistry (decision 2), so routed listings, tiers and pool
 *     approvals cannot change anything for the audited product.
 *   - The identity registry is SHARED (decision 2). The factory only reads it,
 *     so a borrower checked once can use both products. On a production
 *     network it must be the KYCRegistry already recorded for the carry
 *     deployment; this script never deploys a second one there.
 *
 * WHAT IS DEPLOYED, in order (each needs the one before):
 *   AssetRegistry -> protection reserve (InsurancePool) -> UniswapTwap library
 *   -> PriceRouter -> SwapExecutor (only vaults registered with THIS reserve
 *   may call it) -> RoutedVault template (router and executor fixed into its
 *   code) -> RoutedVaultLens (read-only, for the website) -> VaultFactory
 *   (the audited factory, unchanged, given the routed template).
 *
 * SETTINGS. The registry gets the same matched-pair settings as the carry
 * deployment (deploy-ethereum-carry.js): WETH and wstETH only, the 12.5%
 * tier, outage detection off, 25% minimum pool depth, the wstETH/WETH 0.01%
 * pool. The PriceRouter prices WETH in dollars (Chainlink ETH/USD, for size
 * caps) and wstETH/WETH as a matched pair: the pool's 30-minute average,
 * checked against Chainlink stETH/ETH x wstETH's stEthPerToken() within 0.5%.
 * The wstETH size cap is $1,000,000 per vault. The SwapExecutor approves two
 * aggregators, each for its general swap function only: KyberSwap's router and
 * 1inch's AggregationRouterV6 (decision 29 Nov 2026).
 *
 * WHAT WAITS ON THE TIMELOCK (announced now; scripts/execute-timelocked.js
 * executes them after the delay): switching outage detection off, wiring the
 * reserve to the factory, and approving each aggregator. Until the reserve is
 * wired no loan can open; until an aggregator is approved, trades that name it
 * are refused and trades use the fallback pool.
 *
 * REQUIRED ON MAINNET (refused otherwise, before anything is sent):
 *   OPERATOR_SAFE     a Safe needing at least 2 of 3 signatures, not the deployer
 *   TREASURY_ADDRESS  the same, and different from the operator
 *   both typed for the run: $env:CONFIRM_OPERATOR_SAFE="0x…"; $env:CONFIRM_TREASURY="0x…"
 *   the carry deployment already recorded in deployed-addresses.json (for the
 *   shared identity registry)
 * Optional: PROTOCOL_FEE_BPS, MIN_POOL_LIQUIDITY (as in the carry script).
 *
 * TWO LAYOUTS (decisions of 29 Nov 2026):
 *   - "matchedPair" (Ethereum, above): WETH loans, wstETH held, priced as a pair.
 *   - "dollar" (Robinhood Chain): USDG loans; WETH and Stock Tokens held, each
 *     priced from its own Chainlink dollar feed. USDG is priced from its own
 *     Chainlink feed too (decision 1), checked against the WETH/USDG pool
 *     within 2%; each Stock Token is checked against its USDG pool within 3%.
 *     Every holding is in the Standard tier (decision 2). Outage detection
 *     stays ON (single sequencer; Chainlink publishes no sequencer-uptime feed
 *     for Robinhood). Stock feeds have an 8-hour age limit (how "market
 *     closed" is detected), and Chainlink's "24/7" Stock Token feeds are
 *     refused, since they keep updating while the market is closed.
 *     Aggregators: KyberSwap (same router as on Ethereum, per KyberSwap's docs)
 *     and 1inch at the router 1inch's help centre gives for chain 4663
 *     (decision 3).
 *
 * Robinhood Chain is NOT deployable yet: each holding's fallback pool and
 * size cap come from the weekday survey (step 3b), and the deploy refuses
 * while any is missing. Before the first Robinhood deploy, also confirm with
 * 1inch's API (approve/spender for chain 4663) that it routes through the
 * recorded 1inch router.
 *
 * Usage (PowerShell):
 *   npx hardhat run scripts/deploy-routed.js --network mainnet
 *   $env:PHASE="approve-pool"; npx hardhat run scripts/deploy-routed.js --network mainnet
 *
 * THE RECORD. Written under deployed-addresses.json -> <network> -> "routed",
 * merged, never replacing the carry record beside it. It uses the same key
 * names as the carry record (assetRegistry, insurancePool, vaultFactory,
 * priceRouter, …) so the watcher and check-carry-config.js can read it.
 *
 * NOT YET COVERED (follow-up before any real money): scripts/transfer-control.js
 * hands over the carry contracts only. The routed registry, reserve, router,
 * executor and factory stay with the deployer until it is extended.
 */

const fs = require("fs");
const path = require("path");
const { guardProductionConfig, isProduction } = require("./lib/production-guards");
const { requireProductionSafe } = require("./lib/safe-checks");
const { envFileFor, requireTypedConfirmation } = require("./lib/production-env");
const { sendOrQueue, readPending, writePending, isEntry, fmt } = require("./lib/timelock");
const { approvePool, ETHEREUM, TIERS, TIMELOCK_DELAY, EXPECTED, DRAW_CAP_BPS } = require("./deploy-ethereum-carry");
const { checkPoolHistory } = require("./lib/pool-history");

const E18 = 10n ** 18n;

// Ethereum mainnet, routed. Every address here is checked on chain before use
// (code present; each feed's own description must match).
const ETHEREUM_ROUTED = {
  ...ETHEREUM,
  // Chainlink proxies (data.chain.link). The deploy refuses if a feed's
  // description() differs from the one written here.
  wethUsdFeed:   { feed: "0x5f4eC3Df9cbd43714FE2740f5E3616155c5b8419", maxAge: 2 * 3600,      description: "ETH / USD" },   // 1-hour heartbeat + margin
  pairCheckFeed: { feed: "0x86392dC19c0b719886221c78AB11eb8Cf5c52812", maxAge: 86400 + 3600, description: "STETH / ETH" }, // 24-hour heartbeat + 1 hour
  rateSource: ETHEREUM.wstETH,                     // wstETH.stEthPerToken()
  rateSelector: "0x035faf82",                      // stEthPerToken()
  pairGapBps: 50,                                  // 0.5% (decisions, 28 Nov 2026)
  maxPositionUsd: 1_000_000n * E18,                // $1,000,000 per vault
  aggregators: [
    // MetaAggregationRouterV2: the same address on every chain (KyberSwap docs).
    // Only its swap function; approval goes to the router itself.
    { name: "KyberSwap", target: "0x6131B5fae19EA4f9D964eAc0408E4408b66337b5",
      spender: "0x6131B5fae19EA4f9D964eAc0408E4408b66337b5", functions: ["0xe21fd0e9"] },
    // 1inch AggregationRouterV6 (second aggregator, decision 29 Nov 2026): the
    // same address on Ethereum, Optimism, BNB Chain, Arbitrum and others. Only
    // its general swap(executor, desc, data); approval goes to the router
    // itself. Its shortcut functions (unoswap...) and limit orders are NOT
    // approved: routes are requested with compatibility=true (generic swap).
    { name: "1inch", target: "0x111111125421cA6dc452d289314280a0f8842A65",
      spender: "0x111111125421cA6dc452d289314280a0f8842A65", functions: ["0x07ed2379"] },
  ],
};

// Robinhood Chain mainnet, routed ("dollar" layout). Addresses confirmed 29 Nov
// 2026: Uniswap (Uniswap's deployment pages), WETH and USDG (Robinhood's
// contracts page), Stock Tokens (Robinhood's token list), feeds (Chainlink's
// Robinhood list, via scripts/check-official-addresses.js).
// SURVEY = filled in from the weekday survey (step 3b); deploy refused until then.
const SURVEY = null;
const H = 3600;
const STOCK_FEED_AGE = 8 * H;          // decision 28 Nov 2026: detects "market closed"
const ROBINHOOD_ROUTED = {
  layout: "dollar",
  chainId: 4663n,
  uniswapFactory: "0x1f7d7550b1b028f7571e69a784071f0205fd2efa",
  swapRouter02:   "0xcaf681a66d020601342297493863e78c959e5cb2",
  outageDetection: true,
  loanAsset: {
    symbol: "USDG", address: "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168", tier: 1,
    // Chainlink USDG / USD: 24-hour heartbeat, 0.5% deviation -> 25-hour age limit.
    feed: { feed: "0x61B7e5650328764B076A108EFF5fa7282a1B9aD2", maxAge: 25 * H, description: "USDG / USD" },
    check: { token: "WETH", gapBps: 200 },
  },
  holdings: [
    // Chainlink ETH / USD on Robinhood: 24-hour heartbeat (1 hour on Ethereum), 0.5% deviation.
    { symbol: "WETH", address: "0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73", tier: 1, stockToken: false,
      feed: { feed: "0x78F3556b67E17Df817D51Ef5a990cDaF09E8d3A9", maxAge: 25 * H, description: "ETH / USD" },
      check: null, poolFee: SURVEY, maxPositionUsd: SURVEY },
    { symbol: "NVDA", address: "0xd0601CE157Db5bdC3162BbaC2a2C8aF5320D9EEC", tier: 1, stockToken: true,
      feed: { feed: "0x379EC4f7C378F34a1B47E4F3cbeBCbAC3E8E9F15", maxAge: STOCK_FEED_AGE, descriptionIncludes: "NVDA" },
      check: { token: "USDG", gapBps: 300 }, poolFee: SURVEY, maxPositionUsd: SURVEY },
    { symbol: "TSLA", address: "0x322F0929c4625eD5bAd873c95208D54E1c003b2d", tier: 1, stockToken: true,
      feed: { feed: "0x4A1166a659A55625345e9515b32adECea5547C38", maxAge: STOCK_FEED_AGE, descriptionIncludes: "TSLA" },
      check: { token: "USDG", gapBps: 300 }, poolFee: SURVEY, maxPositionUsd: SURVEY },
    { symbol: "AMZN", address: "0x12f190a9F9d7D37a250758b26824B97CE941bF54", tier: 1, stockToken: true,
      feed: { feed: "0xD5a1508ceD74c084eBf3cBe853e2C968fB2a651C", maxAge: STOCK_FEED_AGE, descriptionIncludes: "AMZN" },
      check: { token: "USDG", gapBps: 300 }, poolFee: SURVEY, maxPositionUsd: SURVEY },
    { symbol: "AMD", address: "0x86923f96303D656E4aa86D9d42D1e57ad2023fdC", tier: 1, stockToken: true,
      feed: { feed: "0x943A29E7ae51A4798823ca9eEd2ed533B2A22C72", maxAge: STOCK_FEED_AGE, descriptionIncludes: "AMD" },
      check: { token: "USDG", gapBps: 300 }, poolFee: SURVEY, maxPositionUsd: SURVEY },
    { symbol: "PLTR", address: "0x894E1EC2D74FFE5AEF8Dc8A9e84686acCB964F2A", tier: 1, stockToken: true,
      feed: { feed: "0x820ABedFF239034956B7A9d2F0a331f9F075eB4c", maxAge: STOCK_FEED_AGE, descriptionIncludes: "PLTR" },
      check: { token: "USDG", gapBps: 300 }, poolFee: SURVEY, maxPositionUsd: SURVEY },
  ],
  aggregators: [
    // KyberSwap's docs: every aggregator contract at the same address on every chain, Robinhood (4663) included.
    { name: "KyberSwap", target: "0x6131B5fae19EA4f9D964eAc0408E4408b66337b5",
      spender: "0x6131B5fae19EA4f9D964eAc0408E4408b66337b5", functions: ["0xe21fd0e9"] },
    // 1inch's help centre gives this router for chain 4663 (verified AggregationRouterV6 on
    // Blockscout, constructed with Robinhood WETH; nearly all of 1inch's Robinhood activity).
    // A second, little-used V6 router also exists at 1inch's usual address 0x1111…2A65.
    { name: "1inch", target: "0x5A705DE8982235a7fa45bB83dCaCf03a211389C7",
      spender: "0x5A705DE8982235a7fa45bB83dCaCf03a211389C7", functions: ["0x07ed2379"] },
  ],
};

// Production networks this script will deploy to. Anything else production is refused.
const ROUTED_PRODUCTION = { mainnet: ETHEREUM_ROUTED, robinhoodMainnet: ROBINHOOD_ROUTED };

/**
 * Refuses a "dollar" chain configuration that is incomplete or unsafe, before
 * anything is sent. Returns the holdings and loan asset keyed by symbol.
 */
function validateDollarChain(chain) {
  const la = chain.loanAsset;
  if (!la || !la.address || !la.feed) throw new Error("A dollar-layout chain needs a loan asset with its own feed.");
  if (!Array.isArray(chain.holdings) || chain.holdings.length === 0) throw new Error("A dollar-layout chain needs at least one holding.");
  const bySymbol = { [la.symbol]: la };
  for (const h of chain.holdings) {
    if (bySymbol[h.symbol]) throw new Error(`${h.symbol} is listed twice.`);
    bySymbol[h.symbol] = h;
  }
  for (const t of [la, ...chain.holdings]) {
    // Slot 0 holds the matched-pair settings: nothing on a dollar chain may use it.
    if (![1, 2].includes(t.tier)) throw new Error(`${t.symbol}: tier ${t.tier} is not allowed here (1 = Standard, 2 = Speculative).`);
    if (!t.feed || !t.feed.feed || !(t.feed.maxAge > 0)) throw new Error(`${t.symbol} needs a Chainlink feed with an age limit.`);
    if (t.check) {
      const c = bySymbol[t.check.token];
      if (!c || c === t) throw new Error(`${t.symbol}: its market check names ${t.check.token}, which is not another listed token.`);
      if (!(t.check.gapBps > 0 && t.check.gapBps <= 1000)) throw new Error(`${t.symbol}: check gap ${t.check.gapBps} bps is outside 1..1000.`);
    }
  }
  for (const h of chain.holdings) {
    if (h.stockToken) {
      if (h.feed.maxAge > 12 * H) throw new Error(`${h.symbol}: a Stock Token feed age limit of ${h.feed.maxAge}s would let a closed market's price through (12 hours at most).`);
      if (/24\/7/.test(h.feed.description || "") || /24\/7/.test(h.feed.descriptionIncludes || "")) {
        throw new Error(`${h.symbol}: a "24/7" Stock Token feed keeps updating while the market is closed. Use the regular feed.`);
      }
    }
    if (h.poolFee === null || h.poolFee === undefined || h.maxPositionUsd === null || h.maxPositionUsd === undefined || BigInt(h.maxPositionUsd) === 0n) {
      throw new Error(`${h.symbol}: its fallback pool and size cap are not set yet. They come from the weekday survey (step 3b).`);
    }
  }
  return bySymbol;
}

const FEED_ABI = [
  "function description() view returns (string)",
  "function decimals() view returns (uint8)",
  "function latestRoundData() view returns (uint80, int256, uint256, uint256, uint80)",
  "function aggregator() view returns (address)",
];
const BOUNDS_ABI = ["function minAnswer() view returns (int192)", "function maxAnswer() view returns (int192)"];

const DEFAULT_ADDRESSES_PATH = path.join(__dirname, "..", "deployed-addresses.json");
const MIN_DEPTH_SHARE = 4n;

/** The bounds the feed's aggregator reports, or [0, 0] if it reports none. */
async function feedBounds(ethers, feed) {
  try {
    const agg = await new ethers.Contract(feed, FEED_ABI, ethers.provider).aggregator();
    const b = new ethers.Contract(agg, BOUNDS_ABI, ethers.provider);
    return [await b.minAnswer(), await b.maxAnswer()];
  } catch { return [0n, 0n]; }
}

/** Checks a feed exists, reads cleanly, is fresh, and (when given) has the expected description. */
async function checkFeed(ethers, label, f) {
  if ((await ethers.provider.getCode(f.feed)) === "0x") throw new Error(`${label} feed ${f.feed} has no code on this network.`);
  const c = new ethers.Contract(f.feed, FEED_ABI, ethers.provider);
  if (f.description || f.descriptionIncludes) {
    const d = await c.description();
    if (f.description && d !== f.description) throw new Error(`${label} feed ${f.feed} describes itself as "${d}", expected "${f.description}". Wrong address.`);
    if (f.descriptionIncludes && !d.toUpperCase().includes(f.descriptionIncludes.toUpperCase())) {
      throw new Error(`${label} feed ${f.feed} describes itself as "${d}", expected it to name ${f.descriptionIncludes}. Wrong address.`);
    }
    if (/24\/7/.test(d)) throw new Error(`${label} feed ${f.feed} is a "24/7" feed ("${d}"): it keeps updating while the market is closed. Use the regular feed.`);
  }
  const [, answer, , updatedAt] = await c.latestRoundData();
  if (answer <= 0n) throw new Error(`${label} feed answers ${answer}.`);
  const now = BigInt((await ethers.provider.getBlock("latest")).timestamp);
  if (now - updatedAt > BigInt(f.maxAge)) throw new Error(`${label} feed last updated ${now - updatedAt}s ago, beyond its ${f.maxAge}s limit.`);
  const [minAnswer, maxAnswer] = await feedBounds(ethers, f.feed);
  return { feed: f.feed, maxAge: f.maxAge, minAnswer, maxAnswer };
}

/**
 * Phase 1. Returns the deployed contracts.
 * @param {object} o
 * @param {object} o.ethers, o.deployer, o.network
 * @param {string} o.treasury, o.operatorSafe
 * @param {string} [o.kycRegistry]   the shared identity registry; required on production
 * @param {string} [o.attesterKey]   test networks only, when no kycRegistry is given
 * @param {object} [o.chain]         defaults to the production config for o.network
 * @param {number} [o.timelockDelay] defaults to 2 days
 * @param {number} [o.protocolFeeBps]
 * @param {bigint} [o.minPoolLiquidity]
 * @param {string} [o.addressesPath]
 * @param {function} [o.log]
 */
async function deployRouted(o) {
  const { ethers, deployer, network } = o;
  const production = isProduction(network);
  const log = o.log || console.log;
  const delay = o.timelockDelay ?? TIMELOCK_DELAY;
  const send = (c, m, args, label) => sendOrQueue(c, m, args, { network, label });

  // --- 0. Refuse a bad configuration before spending anything -------------
  let chain = o.chain;
  if (production) {
    if (!ROUTED_PRODUCTION[network]) {
      throw new Error(`The routed product has no production configuration for ${network}.`);
    }
    if (chain && chain !== ROUTED_PRODUCTION[network]) throw new Error(`On ${network} the built-in routed configuration is used; a custom chain is refused.`);
    chain = ROUTED_PRODUCTION[network];
    for (const [name, v] of [["OPERATOR_SAFE", o.operatorSafe], ["TREASURY_ADDRESS", o.treasury], ["the shared KYCRegistry (carry record)", o.kycRegistry]]) {
      if (!v) throw new Error(`${name} must be set for ${network}. See the header of this script.`);
    }
  }
  if (!chain) throw new Error("No chain configuration given.");
  const layout = chain.layout || "matchedPair";
  if (!["matchedPair", "dollar"].includes(layout)) throw new Error(`Unknown layout "${layout}".`);
  const dollar = layout === "dollar";
  const tokensBySymbol = dollar ? validateDollarChain(chain) : null;
  const holdings = dollar ? chain.holdings : [];
  const loanAsset = dollar ? chain.loanAsset : null;

  guardProductionConfig(network, {
    timelockDelay: delay,
    twapWindow: Number(EXPECTED.twapWindow),
    // Ethereum: detection OFF (announced below). Dollar layout: the contract
    // default (30 minutes) is kept when detection is on, and checked after deploy.
    outageGapThreshold: dollar && chain.outageDetection ? 1800 : 0,
    operator: o.operatorSafe,
    treasury: o.treasury,
    deployer: deployer.address,
    tiers: TIERS.map((t) => ({ name: t.name, assumedVolBps: t.cfg[0], maxExposureBps: t.cfg[3] })),
  });
  if (production) {
    await requireProductionSafe(ethers, o.operatorSafe, "Operator Safe");
    await requireProductionSafe(ethers, o.treasury, "Treasury");
  }
  if (!dollar) {
    if (chain.pairGapBps <= 0 || chain.pairGapBps > 100) throw new Error(`Pair gap ${chain.pairGapBps} bps is outside 1..100 (1%).`);
    if (!chain.maxPositionUsd || chain.maxPositionUsd === 0n) throw new Error("A size cap is required for wstETH.");
  }

  const net = await ethers.provider.getNetwork();
  if (production && net.chainId !== chain.chainId) throw new Error(`Expected chain ${chain.chainId}, connected to ${net.chainId}.`);
  const mustHaveCode = dollar
    ? [["Uniswap V3 factory", chain.uniswapFactory], ["SwapRouter02", chain.swapRouter02],
       [loanAsset.symbol, loanAsset.address], ...holdings.map((h) => [h.symbol, h.address])]
    : [["Uniswap V3 factory", chain.uniswapFactory], ["SwapRouter02", chain.swapRouter02],
       ["WETH", chain.weth], ["wstETH", chain.wstETH], ["rate source", chain.rateSource]];
  for (const [label, addr] of [...mustHaveCode, ...chain.aggregators.map((a) => [a.name, a.target])]) {
    if ((await ethers.provider.getCode(addr)) === "0x") throw new Error(`${label} at ${addr} has no code on this network.`);
  }
  if (o.kycRegistry && (await ethers.provider.getCode(o.kycRegistry)) === "0x") {
    throw new Error(`The shared KYCRegistry ${o.kycRegistry} has no code on this network.`);
  }
  const uniFactory = new ethers.Contract(chain.uniswapFactory, ["function getPool(address,address,uint24) view returns (address)"], deployer);
  let wethUsd, pairCheck, poolAddr;
  const feeds = {}, pools = {};   // dollar layout: by symbol
  if (dollar) {
    for (const t of [loanAsset, ...holdings]) feeds[t.symbol] = await checkFeed(ethers, `${t.symbol}/USD`, t.feed);
    for (const h of holdings) {
      const a = await uniFactory.getPool(h.address, loanAsset.address, h.poolFee);
      if (a === ethers.ZeroAddress) throw new Error(`No ${h.symbol}/${loanAsset.symbol} pool at the ${h.poolFee / 10000}% fee tier.`);
      pools[h.symbol] = a;
    }
    // Each market check reads the approved pool between the two tokens: it must be one of the fallback pools.
    for (const t of [loanAsset, ...holdings]) {
      if (!t.check) continue;
      const other = tokensBySymbol[t.check.token];
      const holding = t === loanAsset ? other : other === loanAsset ? t : null;
      if (!holding || !pools[holding.symbol]) {
        throw new Error(`${t.symbol}: its market check against ${t.check.token} needs an approved ${t.symbol}/${t.check.token} pool, which is not one of the fallback pools.`);
      }
    }
  } else {
    wethUsd = await checkFeed(ethers, "WETH/USD", chain.wethUsdFeed);
    pairCheck = await checkFeed(ethers, "wstETH/WETH check", chain.pairCheckFeed);
    poolAddr = await uniFactory.getPool(chain.wstETH, chain.weth, chain.poolFee);
    if (poolAddr === ethers.ZeroAddress) throw new Error("No wstETH/WETH pool at the configured fee tier.");
  }

  log("=".repeat(70));
  log(`Covenza ROUTED product -> ${network} (chain ${net.chainId})   NOT AUDITED`);
  log("=".repeat(70));
  log(`Deployer        ${deployer.address}`);
  log(`Operator Safe   ${o.operatorSafe || "(none: testing only)"}`);
  log(`Treasury        ${o.treasury}`);
  log(`Timelock        ${fmt(delay)}`);
  if (dollar) for (const h of holdings) log(`Pool            ${h.symbol}/${loanAsset.symbol} ${h.poolFee / 10000}%  ${pools[h.symbol]}`);
  else log(`Pool            ${poolAddr}`);

  // --- 1. Identity registry: shared --------------------------------------
  let kycAddr = o.kycRegistry;
  if (!kycAddr) {
    // Test networks only (refused above on production).
    const kyc = await (await ethers.getContractFactory("KYCRegistry", deployer)).deploy(deployer.address, o.attesterKey || deployer.address, delay);
    await kyc.waitForDeployment();
    kycAddr = await kyc.getAddress();
    log(`\nKYCRegistry     ${kycAddr}  (NEW: test network only; production shares the carry registry)`);
  } else {
    log(`\nKYCRegistry     ${kycAddr}  (shared with the carry product)`);
  }

  // --- 2. Asset registry: matched pairs only ------------------------------
  const registry = await (await ethers.getContractFactory("AssetRegistry", deployer)).deploy(
    deployer.address, chain.swapRouter02, chain.uniswapFactory, delay);
  await registry.waitForDeployment();
  log(`AssetRegistry   ${await registry.getAddress()}  (routed only)`);
  for (const [k, v] of Object.entries(EXPECTED)) {
    const actual = await registry[k]();
    if (actual !== v) throw new Error(`Registry ${k} is ${actual}, the plan expects ${v}. Stop and review.`);
  }
  let minLiquidity;
  const minLiquidityBySymbol = {};
  if (dollar) {
    for (const t of [loanAsset, ...holdings]) await (await registry.addAssetWithTier(t.address, 0, t.tier)).wait();
    log(`  listed ${[loanAsset, ...holdings].map((t) => `${t.symbol} (${TIERS[t.tier].name})`).join(", ")}; nothing else`);
    for (const t of TIERS) await send(registry, "setTierConfig", [t.slot, ...t.cfg], `tier: ${t.name}`);
    if (chain.outageDetection) {
      const gap = await registry.outageGapThreshold();
      if (gap === 0n) throw new Error("Outage detection is off in the new registry, but this chain needs it on.");
      log(`  outage detection ON (gap ${fmt(Number(gap))}, the contract default): a heartbeat bot must run`);
    } else {
      await send(registry, "setOutageConfig", [0, 0, 0], "outage detection OFF");
    }
    for (const h of holdings) {
      const liq = await new ethers.Contract(pools[h.symbol], ["function liquidity() view returns (uint128)"], deployer).liquidity();
      const min = liq / MIN_DEPTH_SHARE;
      if (min === 0n) throw new Error(`The ${h.symbol}/${loanAsset.symbol} pool has no liquidity in range.`);
      minLiquidityBySymbol[h.symbol] = min;
      await send(registry, "setMinPoolLiquidity", [h.address, loanAsset.address, min], `${h.symbol}/${loanAsset.symbol} minimum pool depth ${min} (25% of in-range depth now)`);
    }
  } else {
    await (await registry.addAssetWithTier(chain.weth, 0, 0)).wait();
    await (await registry.addAssetWithTier(chain.wstETH, 0, 0)).wait();
    log("  listed WETH and wstETH (matched-pair tier); nothing else");
    for (const t of TIERS) await send(registry, "setTierConfig", [t.slot, ...t.cfg], `tier: ${t.name}`);
    await send(registry, "setOutageConfig", [0, 0, 0], "outage detection OFF (Ethereum has no single block producer)");
    const poolLiquidity = await new ethers.Contract(poolAddr, ["function liquidity() view returns (uint128)"], deployer).liquidity();
    minLiquidity = o.minPoolLiquidity ?? poolLiquidity / MIN_DEPTH_SHARE;
    await send(registry, "setMinPoolLiquidity", [chain.wstETH, chain.weth, minLiquidity],
      `minimum pool depth ${minLiquidity} (${o.minPoolLiquidity ? "override" : "25% of in-range depth now"})`);
  }

  // --- 3. Protection reserve: routed only (decision 1) --------------------
  const reserve = await (await ethers.getContractFactory("InsurancePool", deployer)).deploy(deployer.address, DRAW_CAP_BPS, delay);
  await reserve.waitForDeployment();
  log(`InsurancePool   ${await reserve.getAddress()}  (routed protection reserve; draw cap ${DRAW_CAP_BPS / 100}% of principal)`);

  // --- 4. Price router ------------------------------------------------------
  const twapLib = await (await ethers.getContractFactory("UniswapTwap", deployer)).deploy();
  await twapLib.waitForDeployment();
  const router = await (await ethers.getContractFactory("PriceRouter", { signer: deployer, libraries: { UniswapTwap: await twapLib.getAddress() } }))
    .deploy(deployer.address, await registry.getAddress(), delay);
  await router.waitForDeployment();
  log(`UniswapTwap lib ${await twapLib.getAddress()}`);
  log(`PriceRouter     ${await router.getAddress()}`);
  // First settings take effect at once; every later change waits.
  if (dollar) {
    for (const t of [loanAsset, ...holdings]) {
      const f = feeds[t.symbol];
      const checkToken = t.check ? tokensBySymbol[t.check.token].address : ethers.ZeroAddress;
      await (await router.setTokenSource(t.address, { fixedOne: false, usd: f, checkToken,
        checkGapBps: t.check ? t.check.gapBps : 0, stockToken: !!t.stockToken })).wait();
      log(`  ${t.symbol} in dollars: feed ${f.feed}, age limit ${fmt(f.maxAge)}, bounds ${f.minAnswer}..${f.maxAnswer}` +
        (t.check ? `; checked against the ${t.check.token} pool within ${t.check.gapBps / 100}%` : "") +
        (t.stockToken ? "; Stock Token rules (oracle pause, multiplier schedule)" : ""));
    }
    for (const h of holdings) {
      await (await router.setMaxPositionUsd(h.address, BigInt(h.maxPositionUsd))).wait();
      log(`  ${h.symbol} size cap $${(BigInt(h.maxPositionUsd) / E18).toLocaleString("en-US")} per vault`);
    }
  } else {
    await (await router.setTokenSource(chain.weth, { fixedOne: false, usd: wethUsd, checkToken: ethers.ZeroAddress, checkGapBps: 0, stockToken: false })).wait();
    log(`  WETH in dollars: feed ${wethUsd.feed}, age limit ${fmt(wethUsd.maxAge)}, bounds ${wethUsd.minAnswer}..${wethUsd.maxAnswer}`);
    await (await router.setPairSource(chain.wstETH, chain.weth, {
      check: pairCheck, rate: chain.rateSource, rateSelector: chain.rateSelector, gapBps: chain.pairGapBps })).wait();
    log(`  wstETH/WETH: pool average, checked against ${pairCheck.feed} x stEthPerToken within ${chain.pairGapBps / 100}%`);
    await (await router.setMaxPositionUsd(chain.wstETH, chain.maxPositionUsd)).wait();
    log(`  wstETH size cap $${(chain.maxPositionUsd / E18).toLocaleString("en-US")} per vault`);
  }

  // --- 5. Swap executor -----------------------------------------------------
  const executor = await (await ethers.getContractFactory("SwapExecutor", deployer)).deploy(
    deployer.address, await registry.getAddress(), await reserve.getAddress(), delay);
  await executor.waitForDeployment();
  log(`SwapExecutor    ${await executor.getAddress()}  (callable only by vaults registered with the routed reserve)`);
  const aggregatorStatus = {};
  for (const a of chain.aggregators) {
    aggregatorStatus[a.name] = await send(executor, "addAggregator", [a.target, a.spender, a.functions],
      `aggregator ${a.name} ${a.target}, functions ${a.functions.join(", ")}`);
  }

  // --- 6. Template and factory ---------------------------------------------
  const template = await (await ethers.getContractFactory("RoutedVault", deployer)).deploy(
    await router.getAddress(), await executor.getAddress());
  await template.waitForDeployment();
  const factory = await (await ethers.getContractFactory("VaultFactory", deployer)).deploy(
    kycAddr, await registry.getAddress(), await reserve.getAddress(), o.treasury, await template.getAddress(), delay);
  await factory.waitForDeployment();
  const lens = await (await ethers.getContractFactory("RoutedVaultLens", deployer)).deploy();
  await lens.waitForDeployment();
  log(`RoutedVault     ${await template.getAddress()}  (template, never initialised)`);
  log(`RoutedVaultLens ${await lens.getAddress()}  (read-only, for the website)`);
  log(`VaultFactory    ${await factory.getAddress()}  (the audited factory, routed template)`);
  if (o.protocolFeeBps !== undefined) {
    await (await factory.setProtocolFeeRateBps(o.protocolFeeBps)).wait();
    log(`  protocol fee ${o.protocolFeeBps} bps of interest`);
  }

  // Self-check: every reference points where it should.
  const checks = [
    [await template.PRICE_ROUTER(), await router.getAddress(), "template -> price router"],
    [await template.SWAP_EXECUTOR(), await executor.getAddress(), "template -> swap executor"],
    [await router.registry(), await registry.getAddress(), "price router -> registry"],
    [await executor.registry(), await registry.getAddress(), "swap executor -> registry"],
    [await executor.vaults(), await reserve.getAddress(), "swap executor -> routed reserve"],
  ];
  for (const [got, want, what] of checks) {
    if (got.toLowerCase() !== want.toLowerCase()) throw new Error(`Wiring check failed: ${what} is ${got}, expected ${want}.`);
  }
  log("  wiring checked: template, router, executor and reserve all point at this deployment");

  // --- 7. Wire the reserve to the factory (audit M-05: always announced) ---
  const factoryAddr = await factory.getAddress();
  await (await reserve.queueSetVaultFactory(factoryAddr)).wait();
  if (delay === 0) {
    await (await reserve.setVaultFactory(factoryAddr)).wait();
    log("  routed protection reserve wired to the routed factory");
  } else {
    const id = ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(["string", "address"], ["setVaultFactory", factoryAddr]));
    const pending = readPending();
    const reserveAddr = await reserve.getAddress();
    pending[network] = (pending[network] || []).filter((p) => !isEntry(p, id, reserveAddr));
    pending[network].push({
      label: `Routed InsurancePool.setVaultFactory(${factoryAddr})`,
      target: await reserve.getAddress(), method: "setVaultFactory", args: [factoryAddr],
      data: reserve.interface.encodeFunctionData("setVaultFactory", [factoryAddr]), id,
      executableAt: new Date((Math.floor(Date.now() / 1000) + delay) * 1000).toISOString(),
      queuedBy: deployer.address,
    });
    writePending(pending);
    log(`  routed reserve wiring ANNOUNCED: executable in ${fmt(delay)}. No routed loan can open until then.`);
  }

  // --- 8. Record (under <network>.routed, merged) ---------------------------
  const addressesPath = o.addressesPath || DEFAULT_ADDRESSES_PATH;
  const all = fs.existsSync(addressesPath) ? JSON.parse(fs.readFileSync(addressesPath, "utf8")) : {};
  all[network] = all[network] || {};
  all[network].routed = {
    ...(all[network].routed || {}),
    product: "routed (aggregator build)",
    chainId: Number(net.chainId),
    kycRegistry: kycAddr,
    kycShared: !!o.kycRegistry,
    assetRegistry: await registry.getAddress(),
    insurancePool: await reserve.getAddress(),
    priceRouter: await router.getAddress(),
    swapExecutor: await executor.getAddress(),
    vaultFactory: factoryAddr,
    vaultImplementation: await template.getAddress(),
    vaultLens: await lens.getAddress(),
    uniswapTwapLibrary: await twapLib.getAddress(),
    treasury: o.treasury,
    intendedOperatorSafe: o.operatorSafe || null,
    layout,
    ...(dollar ? {
      loanAsset: loanAsset.symbol,
      tokens: Object.fromEntries([loanAsset, ...holdings].map((t) => [t.symbol, t.address])),
      tiers: Object.fromEntries([loanAsset, ...holdings].map((t) => [t.symbol, t.tier])),
      uniswap: { factory: chain.uniswapFactory, router: chain.swapRouter02,
        pools: Object.fromEntries(holdings.map((h) => [h.symbol, { pool: pools[h.symbol], fee: h.poolFee, quote: loanAsset.symbol, minLiquidity: String(minLiquidityBySymbol[h.symbol]) }])) },
      prices: Object.fromEntries([loanAsset, ...holdings].map((t) => [t.symbol, {
        ...feeds[t.symbol], minAnswer: String(feeds[t.symbol].minAnswer), maxAnswer: String(feeds[t.symbol].maxAnswer),
        checkToken: t.check ? t.check.token : null, checkGapBps: t.check ? t.check.gapBps : 0, stockToken: !!t.stockToken,
        maxPositionUsd: t === loanAsset ? null : String(t.maxPositionUsd),
      }])),
      outageDetection: !!chain.outageDetection,
    } : {
      tokens: { WETH: chain.weth, wstETH: chain.wstETH },
      uniswap: { factory: chain.uniswapFactory, router: chain.swapRouter02, pool: poolAddr, fee: chain.poolFee },
      prices: {
        wethUsd: { ...wethUsd, minAnswer: String(wethUsd.minAnswer), maxAnswer: String(wethUsd.maxAnswer) },
        pairCheck: { ...pairCheck, minAnswer: String(pairCheck.minAnswer), maxAnswer: String(pairCheck.maxAnswer) },
        rateSource: chain.rateSource, pairGapBps: chain.pairGapBps, maxPositionUsd: String(chain.maxPositionUsd),
      },
    }),
    aggregators: chain.aggregators.map((a) => ({ ...a, status: aggregatorStatus[a.name] })),
    timelockDelay: delay,
    deployer: deployer.address,
    drawCapBps: DRAW_CAP_BPS,
    guidance: dollar
      ? { note: "Routed reserve and maximum loan for this chain not yet sized: decide before any real money" }
      : { maxLoanWeth: 500, minReserveWeth: 500, note: "Same as the carry product until the routed reserve is sized separately" },
    auditStatus: "RoutedVault, PriceRouter and SwapExecutor are NOT AUDITED. The AssetRegistry, InsurancePool, KYCRegistry and VaultFactory " +
                 "are the audited contracts: Audited by Zealynx — fixes under verification, final report pending.",
    disclosures: !production ? ["TEST NETWORK: test tokens and settings only."] : dollar ? [
      "This product's vault, price and trading contracts are new and not audited.",
      "It has its own protection reserve: it never draws on the carry product's reserve, and the carry reserve never covers it.",
      "Stock Token prices are unreadable while their market is closed (feed older than 8 hours), while the issuer pauses its oracle, and around a scheduled multiplier change: purchases stop and settlement waits until the price is readable again.",
      "Outage detection is ON: this chain has a single block producer, and a heartbeat bot must run.",
    ] : [
      "This product's vault, price and trading contracts are new and not audited.",
      "It has its own protection reserve: it never draws on the carry product's reserve, and the carry reserve never covers it.",
      "Outage detection is OFF on Ethereum by design (no single block producer).",
      "The matched-pair tier is safe only while matched-pair pools alone are approved and the reserve is at least twice the largest open loan.",
    ],
    deployedAt: new Date().toISOString(),
  };
  fs.writeFileSync(addressesPath, JSON.stringify(all, null, 2));
  log(`\nRecorded under "${network}" -> "routed" in ${path.basename(addressesPath)}`);

  // --- 9. Name the pool now, if its history is already live ----------------
  const named = dollar
    ? await approveDollarPools({ ethers, deployer, network, registry, chain, log })
    : await approvePool({ ethers, deployer, network, registry, chain, log });

  log("\n" + "-".repeat(70));
  log("NEXT, in order:");
  if (!named) log(`  - When grow-pool-history says READY: $env:PHASE="approve-pool"; npx hardhat run scripts/deploy-routed.js --network ${network}`);
  log(`  - After ${fmt(delay)}: npx hardhat run scripts/execute-timelocked.js --network ${network}`);
  log(dollar ? "      (tier settings, pool depths, routed reserve wiring, aggregator approvals)"
             : "      (outage detection off, routed reserve wiring, aggregator approvals)");
  if (dollar && chain.outageDetection) log("  - Start the heartbeat bot for this registry before any loan opens (outage detection is on).");
  log("  - Fund the ROUTED protection reserve separately: at least twice the largest routed loan.");
  log("  - Hand control to the Safes: transfer-control.js does NOT yet cover the routed contracts (follow-up).");
  log("-".repeat(70));

  return { registry, reserve, twapLib, router, executor, template, lens, factory, kycRegistry: kycAddr, poolAddr, pools, minLiquidity, named };
}

/**
 * Dollar layout: names each holding's fallback pool once its price history
 * and depth pass the audited checks (KRAIT-004, M-01). Returns true when all
 * are named. Safe to run again: pools already named are skipped.
 */
async function approveDollarPools({ ethers, deployer, network, registry, chain, log = console.log }) {
  const la = chain.loanAsset;
  let all = true;
  for (const h of chain.holdings) {
    if ((await registry.poolFeeTier(h.address, la.address)) !== 0n) { log(`\nApproved pool ${h.symbol}/${la.symbol}: already named.`); continue; }
    const history = await checkPoolHistory(registry, h.address, la.address, h.poolFee, deployer);
    if (!history.ok) { log(`\nApproved pool ${h.symbol}/${la.symbol}: NOT YET. ${history.reason}`); all = false; continue; }
    const min = await registry.minPoolLiquidity(h.address, la.address);
    if (min === 0n) { log(`\nApproved pool ${h.symbol}/${la.symbol}: NOT YET. The minimum pool depth is not set (it may still be waiting on the timelock).`); all = false; continue; }
    if (history.liquidity < min) { log(`\nApproved pool ${h.symbol}/${la.symbol}: NOT YET. Depth ${history.liquidity} is below the minimum ${min}.`); all = false; continue; }
    const r = await sendOrQueue(registry, "setPoolFeeTier", [h.address, la.address, h.poolFee],
      { network, label: `approved pool: ${h.symbol}/${la.symbol} ${h.poolFee / 10000}%` });
    if (r !== "executed") all = false;
  }
  return all;
}

async function main() {
  const hre = require("hardhat");
  const { ethers } = hre;
  const network = hre.network.name;
  const production = isProduction(network);
  const [deployer] = await ethers.getSigners();
  if (!deployer) throw new Error(`No signer for ${network}.`);
  if (production && (process.env.CHAIN_FILE || process.env.TIMELOCK_DELAY_SECONDS)) {
    throw new Error(`CHAIN_FILE and TIMELOCK_DELAY_SECONDS are for test networks only, not ${network}.`);
  }
  const all = fs.existsSync(DEFAULT_ADDRESSES_PATH) ? JSON.parse(fs.readFileSync(DEFAULT_ADDRESSES_PATH, "utf8")) : {};
  const carry = all[network] || {};

  let chain;
  if (production) {
    chain = ROUTED_PRODUCTION[network];
  } else {
    if (!process.env.CHAIN_FILE) throw new Error(`On ${network}, set $env:CHAIN_FILE to a routed chain file (test networks only).`);
    chain = loadRoutedChainFile(process.env.CHAIN_FILE);
  }

  if (process.env.PHASE === "approve-pool") {
    if (!carry.routed || !carry.routed.assetRegistry) throw new Error(`No routed deployment recorded for ${network}. Run phase 1 first.`);
    const registry = await ethers.getContractAt("AssetRegistry", carry.routed.assetRegistry, deployer);
    if ((chain.layout || "matchedPair") === "dollar") await approveDollarPools({ ethers, deployer, network, registry, chain });
    else await approvePool({ ethers, deployer, network, registry, chain });
    return;
  }

  let treasury = process.env.TREASURY_ADDRESS;
  if (production) {
    if (!carry.kycRegistry) throw new Error(`No ${network} deployment of the audited product recorded: the routed product shares its identity registry.`);
    const envFile = envFileFor(network, path.join(__dirname, ".."));
    requireTypedConfirmation({ name: "OPERATOR_SAFE", value: process.env.OPERATOR_SAFE || "(not set)", envFile });
    requireTypedConfirmation({ name: "TREASURY", value: treasury || "(not set)", envFile });
  } else if (!treasury) {
    treasury = deployer.address;
    console.log("NOTE (testnet): no TREASURY_ADDRESS; fees go to the deployer.");
  }

  await deployRouted({
    ethers, deployer, network, chain, treasury,
    operatorSafe: process.env.OPERATOR_SAFE,
    kycRegistry: carry.kycRegistry,
    timelockDelay: !production && process.env.TIMELOCK_DELAY_SECONDS ? Number(process.env.TIMELOCK_DELAY_SECONDS) : undefined,
    protocolFeeBps: process.env.PROTOCOL_FEE_BPS !== undefined ? Number(process.env.PROTOCOL_FEE_BPS) : undefined,
    minPoolLiquidity: process.env.MIN_POOL_LIQUIDITY ? BigInt(process.env.MIN_POOL_LIQUIDITY) : undefined,
  });
}

/** Test networks only: a JSON chain file with the ETHEREUM_ROUTED (or, with "layout": "dollar", ROBINHOOD_ROUTED) fields. */
function loadRoutedChainFile(file) {
  const c = JSON.parse(fs.readFileSync(path.resolve(file), "utf8"));
  if (c.layout === "dollar") {
    for (const k of ["chainId", "uniswapFactory", "swapRouter02", "loanAsset", "holdings", "aggregators"]) {
      if (c[k] === undefined) throw new Error(`${file} has no ${k}.`);
    }
    return { ...c, chainId: BigInt(c.chainId),
      holdings: c.holdings.map((h) => ({ ...h, maxPositionUsd: h.maxPositionUsd === null ? null : BigInt(h.maxPositionUsd) })) };
  }
  for (const k of ["chainId", "uniswapFactory", "swapRouter02", "weth", "wstETH", "poolFee", "wethUsdFeed", "pairCheckFeed",
                   "rateSource", "rateSelector", "pairGapBps", "maxPositionUsd", "aggregators"]) {
    if (c[k] === undefined) throw new Error(`${file} has no ${k}.`);
  }
  return { ...c, chainId: BigInt(c.chainId), poolFee: Number(c.poolFee), maxPositionUsd: BigInt(c.maxPositionUsd) };
}

if (require.main === module) {
  main().catch((e) => { console.error(e.shortMessage || e.message); process.exitCode = 1; });
}

module.exports = { deployRouted, approveDollarPools, validateDollarChain, ETHEREUM_ROUTED, ROBINHOOD_ROUTED, ROUTED_PRODUCTION, loadRoutedChainFile, checkFeed };
