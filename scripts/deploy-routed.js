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
 * The wstETH size cap is $1,000,000 per vault. The SwapExecutor approves
 * KyberSwap's router for its swap function only.
 *
 * WHAT WAITS ON THE TIMELOCK (announced now; scripts/execute-timelocked.js
 * executes them after the delay): switching outage detection off, wiring the
 * reserve to the factory, and approving KyberSwap. Until the reserve is wired
 * no loan can open; until KyberSwap is approved, trades use the fallback pool.
 *
 * REQUIRED ON MAINNET (refused otherwise, before anything is sent):
 *   OPERATOR_SAFE     a Safe needing at least 2 of 3 signatures, not the deployer
 *   TREASURY_ADDRESS  the same, and different from the operator
 *   both typed for the run: $env:CONFIRM_OPERATOR_SAFE="0x…"; $env:CONFIRM_TREASURY="0x…"
 *   the carry deployment already recorded in deployed-addresses.json (for the
 *   shared identity registry)
 * Optional: PROTOCOL_FEE_BPS, MIN_POOL_LIQUIDITY (as in the carry script).
 *
 * Only Ethereum mainnet is a production target for now. A routed deployment
 * on Robinhood Chain needs the Uniswap V4 fallback (step 3b) and is refused.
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
  ],
};

// Production networks this script will deploy to. Anything else production is refused.
const ROUTED_PRODUCTION = { mainnet: ETHEREUM_ROUTED };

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
  if (f.description) {
    const d = await c.description();
    if (d !== f.description) throw new Error(`${label} feed ${f.feed} describes itself as "${d}", expected "${f.description}". Wrong address.`);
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
      throw new Error(`The routed product has no production configuration for ${network}. ` +
        "Robinhood Chain needs the Uniswap V4 fallback (step 3b) first.");
    }
    if (chain && chain !== ROUTED_PRODUCTION[network]) throw new Error(`On ${network} the built-in routed configuration is used; a custom chain is refused.`);
    chain = ROUTED_PRODUCTION[network];
    for (const [name, v] of [["OPERATOR_SAFE", o.operatorSafe], ["TREASURY_ADDRESS", o.treasury], ["the shared KYCRegistry (carry record)", o.kycRegistry]]) {
      if (!v) throw new Error(`${name} must be set for ${network}. See the header of this script.`);
    }
  }
  if (!chain) throw new Error("No chain configuration given.");

  guardProductionConfig(network, {
    timelockDelay: delay,
    twapWindow: Number(EXPECTED.twapWindow),
    outageGapThreshold: 0,
    operator: o.operatorSafe,
    treasury: o.treasury,
    deployer: deployer.address,
    tiers: TIERS.map((t) => ({ name: t.name, assumedVolBps: t.cfg[0], maxExposureBps: t.cfg[3] })),
  });
  if (production) {
    await requireProductionSafe(ethers, o.operatorSafe, "Operator Safe");
    await requireProductionSafe(ethers, o.treasury, "Treasury");
  }
  if (chain.pairGapBps <= 0 || chain.pairGapBps > 100) throw new Error(`Pair gap ${chain.pairGapBps} bps is outside 1..100 (1%).`);
  if (!chain.maxPositionUsd || chain.maxPositionUsd === 0n) throw new Error("A size cap is required for wstETH.");

  const net = await ethers.provider.getNetwork();
  if (production && net.chainId !== chain.chainId) throw new Error(`Expected chain ${chain.chainId}, connected to ${net.chainId}.`);
  for (const [label, addr] of [["Uniswap V3 factory", chain.uniswapFactory], ["SwapRouter02", chain.swapRouter02],
                               ["WETH", chain.weth], ["wstETH", chain.wstETH], ["rate source", chain.rateSource],
                               ...chain.aggregators.map((a) => [a.name, a.target])]) {
    if ((await ethers.provider.getCode(addr)) === "0x") throw new Error(`${label} at ${addr} has no code on this network.`);
  }
  if (o.kycRegistry && (await ethers.provider.getCode(o.kycRegistry)) === "0x") {
    throw new Error(`The shared KYCRegistry ${o.kycRegistry} has no code on this network.`);
  }
  const wethUsd = await checkFeed(ethers, "WETH/USD", chain.wethUsdFeed);
  const pairCheck = await checkFeed(ethers, "wstETH/WETH check", chain.pairCheckFeed);
  const uniFactory = new ethers.Contract(chain.uniswapFactory, ["function getPool(address,address,uint24) view returns (address)"], deployer);
  const poolAddr = await uniFactory.getPool(chain.wstETH, chain.weth, chain.poolFee);
  if (poolAddr === ethers.ZeroAddress) throw new Error("No wstETH/WETH pool at the configured fee tier.");

  log("=".repeat(70));
  log(`Covenza ROUTED product -> ${network} (chain ${net.chainId})   NOT AUDITED`);
  log("=".repeat(70));
  log(`Deployer        ${deployer.address}`);
  log(`Operator Safe   ${o.operatorSafe || "(none: testing only)"}`);
  log(`Treasury        ${o.treasury}`);
  log(`Timelock        ${fmt(delay)}`);
  log(`Pool            ${poolAddr}`);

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
  await (await registry.addAssetWithTier(chain.weth, 0, 0)).wait();
  await (await registry.addAssetWithTier(chain.wstETH, 0, 0)).wait();
  log("  listed WETH and wstETH (matched-pair tier); nothing else");
  for (const t of TIERS) await send(registry, "setTierConfig", [t.slot, ...t.cfg], `tier: ${t.name}`);
  await send(registry, "setOutageConfig", [0, 0, 0], "outage detection OFF (Ethereum has no single block producer)");
  const poolLiquidity = await new ethers.Contract(poolAddr, ["function liquidity() view returns (uint128)"], deployer).liquidity();
  const minLiquidity = o.minPoolLiquidity ?? poolLiquidity / MIN_DEPTH_SHARE;
  await send(registry, "setMinPoolLiquidity", [chain.wstETH, chain.weth, minLiquidity],
    `minimum pool depth ${minLiquidity} (${o.minPoolLiquidity ? "override" : "25% of in-range depth now"})`);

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
  await (await router.setTokenSource(chain.weth, { fixedOne: false, usd: wethUsd, checkToken: ethers.ZeroAddress, checkGapBps: 0, stockToken: false })).wait();
  log(`  WETH in dollars: feed ${wethUsd.feed}, age limit ${fmt(wethUsd.maxAge)}, bounds ${wethUsd.minAnswer}..${wethUsd.maxAnswer}`);
  await (await router.setPairSource(chain.wstETH, chain.weth, {
    check: pairCheck, rate: chain.rateSource, rateSelector: chain.rateSelector, gapBps: chain.pairGapBps })).wait();
  log(`  wstETH/WETH: pool average, checked against ${pairCheck.feed} x stEthPerToken within ${chain.pairGapBps / 100}%`);
  await (await router.setMaxPositionUsd(chain.wstETH, chain.maxPositionUsd)).wait();
  log(`  wstETH size cap $${(chain.maxPositionUsd / E18).toLocaleString("en-US")} per vault`);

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
    tokens: { WETH: chain.weth, wstETH: chain.wstETH },
    uniswap: { factory: chain.uniswapFactory, router: chain.swapRouter02, pool: poolAddr, fee: chain.poolFee },
    prices: {
      wethUsd: { ...wethUsd, minAnswer: String(wethUsd.minAnswer), maxAnswer: String(wethUsd.maxAnswer) },
      pairCheck: { ...pairCheck, minAnswer: String(pairCheck.minAnswer), maxAnswer: String(pairCheck.maxAnswer) },
      rateSource: chain.rateSource, pairGapBps: chain.pairGapBps, maxPositionUsd: String(chain.maxPositionUsd),
    },
    aggregators: chain.aggregators.map((a) => ({ ...a, status: aggregatorStatus[a.name] })),
    timelockDelay: delay,
    deployer: deployer.address,
    drawCapBps: DRAW_CAP_BPS,
    guidance: { maxLoanWeth: 500, minReserveWeth: 500, note: "Same as the carry product until the routed reserve is sized separately" },
    auditStatus: "RoutedVault, PriceRouter and SwapExecutor are NOT AUDITED. The AssetRegistry, InsurancePool, KYCRegistry and VaultFactory " +
                 "are the audited contracts: Audited by Zealynx — fixes under verification, final report pending.",
    disclosures: production ? [
      "This product's vault, price and trading contracts are new and not audited.",
      "It has its own protection reserve: it never draws on the carry product's reserve, and the carry reserve never covers it.",
      "Outage detection is OFF on Ethereum by design (no single block producer).",
      "The matched-pair tier is safe only while matched-pair pools alone are approved and the reserve is at least twice the largest open loan.",
    ] : ["TEST NETWORK: test tokens and settings only."],
    deployedAt: new Date().toISOString(),
  };
  fs.writeFileSync(addressesPath, JSON.stringify(all, null, 2));
  log(`\nRecorded under "${network}" -> "routed" in ${path.basename(addressesPath)}`);

  // --- 9. Name the pool now, if its history is already live ----------------
  const named = await approvePool({ ethers, deployer, network, registry, chain, log });

  log("\n" + "-".repeat(70));
  log("NEXT, in order:");
  if (!named) log(`  - When grow-pool-history says READY: $env:PHASE="approve-pool"; npx hardhat run scripts/deploy-routed.js --network ${network}`);
  log(`  - After ${fmt(delay)}: npx hardhat run scripts/execute-timelocked.js --network ${network}`);
  log("      (outage detection off, routed reserve wiring, KyberSwap approval)");
  log("  - Fund the ROUTED protection reserve separately: at least twice the largest routed loan.");
  log("  - Hand control to the Safes: transfer-control.js does NOT yet cover the routed contracts (follow-up).");
  log("-".repeat(70));

  return { registry, reserve, twapLib, router, executor, template, lens, factory, kycRegistry: kycAddr, poolAddr, minLiquidity, named };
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
    await approvePool({ ethers, deployer, network, registry, chain });
    return;
  }

  let treasury = process.env.TREASURY_ADDRESS;
  if (production) {
    if (!carry.kycRegistry) throw new Error(`No carry deployment recorded for ${network}: the routed product shares its identity registry.`);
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

/** Test networks only: a JSON chain file with the ETHEREUM_ROUTED fields. */
function loadRoutedChainFile(file) {
  const c = JSON.parse(fs.readFileSync(path.resolve(file), "utf8"));
  for (const k of ["chainId", "uniswapFactory", "swapRouter02", "weth", "wstETH", "poolFee", "wethUsdFeed", "pairCheckFeed",
                   "rateSource", "rateSelector", "pairGapBps", "maxPositionUsd", "aggregators"]) {
    if (c[k] === undefined) throw new Error(`${file} has no ${k}.`);
  }
  return { ...c, chainId: BigInt(c.chainId), poolFee: Number(c.poolFee), maxPositionUsd: BigInt(c.maxPositionUsd) };
}

if (require.main === module) {
  main().catch((e) => { console.error(e.shortMessage || e.message); process.exitCode = 1; });
}

module.exports = { deployRouted, ETHEREUM_ROUTED, ROUTED_PRODUCTION, loadRoutedChainFile, checkFeed };
