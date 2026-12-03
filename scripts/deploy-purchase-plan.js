/**
 * Deploys the COVENZA PURCHASE PLAN (build step 6b, NOT AUDITED).
 *
 * WHAT IS SEPARATE AND WHAT IS SHARED (decision of 1 December 2026):
 *   - Its OWN asset registry and price module. The routed product's registry
 *     approves the wstETH/WETH pool only, and its safety rests on that; the
 *     Purchase Plan needs dollar pools (WETH/USDC), which must never be
 *     approved there. Its own registry keeps the two apart.
 *   - Its OWN protection reserve and swap module (design sheet): a reserve
 *     pays only the plans of the one factory wired to it, and the swap module
 *     serves only vaults that reserve knows.
 *   - The identity registry is SHARED: the factory and vaults only read it.
 *     On a production network it must be the KYCRegistry already recorded
 *     for the carry deployment; this script never deploys a second one there.
 *
 * WHAT IS DEPLOYED, in order:
 *   AssetRegistry -> protection reserve (InsurancePool) -> UniswapTwap library
 *   -> PriceRouter -> SwapExecutor -> PlanAssetSettings -> PurchasePlanVault
 *   template -> PurchasePlanFactory -> PurchasePlanLens.
 *
 * ETHEREUM IS ETH ONLY (decision of 2 December 2026, Build Plan v2 design
 * choice 5): the exit-depth survey of 1 December found no usable cbBTC pool on
 * Ethereum at any fee tier. Bitcoin is offered on Base (its own configuration,
 * a later step). The contracts are unchanged: they take any asset that passes
 * the listing standard.
 *
 * PRICES (decision of 1 December 2026): each token from its own Chainlink
 * dollar feed, confirmed against Chainlink's official Ethereum list:
 *   USDC  USDC / USD (23-hour heartbeat, 0.25%), checked against the WETH/USDC pool within 2%
 *   WETH  ETH / USD (1-hour heartbeat, 0.5%)
 *
 * LAUNCH TERMS (product note v2 and decisions of 29 Nov - 1 Dec 2026):
 *   bitcoin 15% down, 0.5% fee, 10% reserve limit; ether 25%, 0.3%, 10%;
 *   3 weekly instalments; 2-day grace; $10 late fee; 7-day wait before payment
 *   in the asset; keeper bounty 0.05% an hour up to 1%; protocol fee zero;
 *   maximum rate 20% a year; buyers need the full identity check, lenders
 *   sanctions screening; the reserve pays draws in order until empty.
 *
 * LARGEST PLAN AND CAP (approved by Jamie 2 December 2026, from
 * measure-plan-exit-depth.js on 1 December: WETH/USDC 0.05% measured $140,125):
 *   WETH largest plan $65,000, cap on open plans $650,000. RE-MEASURE just
 *   before launch; lower them (instant) if the pool has thinned.
 *
 * NOT YET SET, so a production deployment is REFUSED until it is:
 *   - the REVOKED-IDENTITY POLICY, which the partner chooses: set
 *     REVOKED_POLICY to run-to-end, default-pay-surplus or default-hold-surplus.
 *
 * WHAT WAITS ON THE TIMELOCK (announced now; scripts/execute-timelocked.js
 * executes them after the delay): switching outage detection off (Ethereum),
 * the reserve paying draws in order until empty, wiring the reserve to the
 * factory, and approving each aggregator. Then phase 2 names the pools and
 * lists the assets, and listing waits on the timelock too.
 *
 * Usage (PowerShell):
 *   npx hardhat run scripts/deploy-purchase-plan.js --network mainnet
 *   $env:PHASE="list"; npx hardhat run scripts/deploy-purchase-plan.js --network mainnet
 *
 * THE RECORD: deployed-addresses.json -> <network> -> "purchasePlan", merged,
 * never replacing the carry or routed records beside it.
 *
 * NOT YET COVERED: scripts/transfer-control.js does not hand these contracts
 * to the Safes yet; they stay with the deployer until it is extended.
 */
const fs = require("fs");
const path = require("path");
const { guardProductionConfig, isProduction } = require("./lib/production-guards");
const { requireProductionSafe } = require("./lib/safe-checks");
const { envFileFor, requireTypedConfirmation } = require("./lib/production-env");
const { sendOrQueue, readPending, writePending, isEntry, fmt } = require("./lib/timelock");
const { ETHEREUM, TIERS, TIMELOCK_DELAY, EXPECTED } = require("./deploy-ethereum-carry");
const { ETHEREUM_ROUTED, checkFeed, approveDollarPools } = require("./deploy-routed");
const { BEBOP_RFQ_ROUTE } = require("./lib/bebop");

const H = 3600;
const DAY = 86400;
const DRAW_CAP_BPS = 2000;           // the reserve's own cap per draw: above every asset's limit (the vault applies the asset's)
const MIN_DEPTH_SHARE = 4n;          // minimum pool depth = in-range depth now / 4, as for the routed product

const REVOKED_POLICIES = { "run-to-end": 0, "default-pay-surplus": 1, "default-hold-surplus": 2 };
const CLAIMS_ALL = 7;                // KYC passed, sanctions clear, jurisdiction eligible
const CLAIMS_SANCTIONS = 2;

// Ethereum mainnet. Addresses confirmed 1 Dec 2026: tokens against the issuers'
// published addresses, feeds against Chainlink's official Ethereum list
// (reference-data-directory, standard feeds only, not the SVR variants).
const ETHEREUM_PURCHASE_PLAN = {
  chainId: 1n,
  uniswapFactory: ETHEREUM.uniswapFactory,
  swapRouter02: ETHEREUM.swapRouter02,
  // Uniswap's QuoterV2 (Uniswap's deployment table): read-only, used by
  // check-purchase-plan-config.js to measure the cost of selling ten times the
  // largest plan without trading.
  quoterV2: "0x61fFE014bA17989E743c5F6cB21bF9697530B21e",
  outageDetection: false,              // Ethereum has no single block producer
  loanAsset: {
    symbol: "USDC", address: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48", decimals: 6,
    feed: { feed: "0x8fFfFfd4AfB6115b954Bd326cbe7B4BA576818f6", maxAge: 24 * H, description: "USDC / USD" },
    check: { token: "WETH", gapBps: 200 },
  },
  // ETH only (decision of 2 December 2026); sizes approved the same day.
  assets: [
    { symbol: "WETH", address: ETHEREUM.weth, decimals: 18, poolFee: 500,
      feed: { feed: "0x5f4eC3Df9cbd43714FE2740f5E3616155c5b8419", maxAge: 2 * H, description: "ETH / USD" },
      check: null,
      terms: { downPaymentBps: 2500, protectionFeeBps: 30, reserveLimitBps: 1000,
        maxPlanValue: 65_000n * 10n ** 6n, openPlanCap: 650_000n * 10n ** 6n } },
  ],
  // KyberSwap and 1inch (as the routed product), plus Bebop's RFQ router for
  // purchases (Build Plan v2 design choice 4; Bebop venue review, 2 Dec 2026):
  // the router only, its swap function only, never settle.
  aggregators: [...ETHEREUM_ROUTED.aggregators, BEBOP_RFQ_ROUTE],
};

const LAUNCH = {
  instalmentCount: 3,
  instalmentInterval: 7 * DAY,
  plan: { gracePeriod: 2 * DAY, lateFeeUnits: 10, inKindWait: 7 * DAY, bountyRatePerHourBps: 5, bountyCapBps: 100, protocolFeeBps: 0 },
  maxAprBps: 2000,
  buyerClaims: CLAIMS_ALL,
  lenderClaims: CLAIMS_SANCTIONS,
};

const PURCHASE_PLAN_PRODUCTION = { mainnet: ETHEREUM_PURCHASE_PLAN };

/**
 * The schedule a deployment uses. Production: LAUNCH, always. A TEST network's
 * chain file may shorten it with testSchedule { instalmentInterval,
 * gracePeriod } (Build Plan v2 step 8, decision of 3 Dec 2026: 3 daily
 * instalments and a 1-day grace on Sepolia, so a default can be shown on day
 * 2). Never below the contracts' own limits (1 day each), and refused on a
 * production network.
 */
function launchFor(chain, production) {
  const t = chain.testSchedule;
  if (!t) return LAUNCH;
  if (production) throw new Error("A test schedule is refused on a production network.");
  const interval = Number(t.instalmentInterval), grace = Number(t.gracePeriod);
  if (!(interval >= DAY && interval <= 31 * DAY)) throw new Error("testSchedule.instalmentInterval must be 1 to 31 days (the contract's limits).");
  if (!(grace >= DAY && grace <= 7 * DAY)) throw new Error("testSchedule.gracePeriod must be 1 to 7 days (the contract's limits).");
  return { ...LAUNCH, instalmentInterval: interval, plan: { ...LAUNCH.plan, gracePeriod: grace } };
}
const DEFAULT_ADDRESSES_PATH = path.join(__dirname, "..", "deployed-addresses.json");

/** Refuses an incomplete or unsafe chain configuration before anything is sent. */
function validatePlanChain(chain) {
  const la = chain.loanAsset;
  if (!la || !la.address || !la.feed || !la.decimals) throw new Error("The loan currency needs an address, decimals and its own feed.");
  if (!Array.isArray(chain.assets) || chain.assets.length === 0) throw new Error("At least one asset is needed.");
  const bySymbol = { [la.symbol]: la };
  for (const a of chain.assets) {
    if (bySymbol[a.symbol]) throw new Error(`${a.symbol} is listed twice.`);
    bySymbol[a.symbol] = a;
  }
  for (const t of [la, ...chain.assets]) {
    if (!t.feed || !t.feed.feed || !(t.feed.maxAge > 0)) throw new Error(`${t.symbol} needs a Chainlink feed with an age limit.`);
    if (t.feed.maxAge > 25 * H) throw new Error(`${t.symbol}: a feed age limit over 25 hours is refused (listing standard: a heartbeat of 24 hours or less).`);
    if (t.check) {
      const c = bySymbol[t.check.token];
      if (!c || c === t) throw new Error(`${t.symbol}: its market check names ${t.check.token}, which is not another listed token.`);
      if (!(t.check.gapBps > 0 && t.check.gapBps <= 1000)) throw new Error(`${t.symbol}: check gap ${t.check.gapBps} bps is outside 1..1000.`);
    }
  }
  for (const a of chain.assets) {
    const t = a.terms || {};
    if (!(t.downPaymentBps >= 1500)) throw new Error(`${a.symbol}: the down payment is below the 15% minimum.`);
    if (!(t.protectionFeeBps > 0) || !(t.reserveLimitBps > 0)) throw new Error(`${a.symbol}: the protection fee and reserve limit must be set.`);
    if (t.maxPlanValue === null || t.maxPlanValue === undefined || t.openPlanCap === null || t.openPlanCap === undefined) {
      throw new Error(`${a.symbol}: its largest plan and cap on open plans are not set yet. They come from the exit-depth test.`);
    }
    if (BigInt(t.openPlanCap) < BigInt(t.maxPlanValue)) throw new Error(`${a.symbol}: the cap is below the largest plan.`);
    if (!a.poolFee) throw new Error(`${a.symbol}: no pool fee tier.`);
  }
  return bySymbol;
}

function revokedPolicyFrom(value) {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value === "number" && [0, 1, 2].includes(value)) return value;
  const p = REVOKED_POLICIES[String(value).toLowerCase()];
  if (p === undefined) throw new Error(`REVOKED_POLICY must be one of ${Object.keys(REVOKED_POLICIES).join(", ")}.`);
  return p;
}

/**
 * Phase 1. Deploys and wires everything; announces what must wait.
 * @param {object} o  ethers, deployer, network, treasury, operatorSafe,
 *                    kycRegistry (required on production), chain (test networks),
 *                    revokedPolicy, timelockDelay, attesterKey, addressesPath, log
 */
async function deployPurchasePlan(o) {
  const { ethers, deployer, network } = o;
  const production = isProduction(network);
  const log = o.log || console.log;
  const delay = o.timelockDelay ?? TIMELOCK_DELAY;
  const send = (c, m, args, label) => sendOrQueue(c, m, args, { network, label });

  // --- 0. Refuse a bad configuration before spending anything -------------
  let chain = o.chain;
  if (production) {
    if (!PURCHASE_PLAN_PRODUCTION[network]) throw new Error(`The Purchase Plan has no production configuration for ${network}.`);
    if (chain && chain !== PURCHASE_PLAN_PRODUCTION[network]) throw new Error(`On ${network} the built-in configuration is used; a custom chain is refused.`);
    chain = PURCHASE_PLAN_PRODUCTION[network];
    for (const [name, v] of [["OPERATOR_SAFE", o.operatorSafe], ["TREASURY_ADDRESS", o.treasury], ["the shared KYCRegistry (carry record)", o.kycRegistry]]) {
      if (!v) throw new Error(`${name} must be set for ${network}. See the header of this script.`);
    }
  }
  if (!chain) throw new Error("No chain configuration given.");
  const bySymbol = validatePlanChain(chain);
  const policy = revokedPolicyFrom(o.revokedPolicy);
  if (policy === null) {
    if (production) throw new Error("REVOKED_POLICY must be set: the partner chooses run-to-end, default-pay-surplus or default-hold-surplus.");
  }
  const revokedPolicy = policy ?? 0;
  const la = chain.loanAsset;
  const launch = launchFor(chain, production);
  if (launch !== LAUNCH) log(`TEST SCHEDULE: ${launch.instalmentCount} instalments every ${launch.instalmentInterval / DAY} day(s), grace ${launch.plan.gracePeriod / DAY} day(s). Mainnet: weekly, 2-day grace.`);

  guardProductionConfig(network, {
    timelockDelay: delay,
    twapWindow: Number(EXPECTED.twapWindow),
    outageGapThreshold: chain.outageDetection ? 1800 : 0,
    operator: o.operatorSafe,
    treasury: o.treasury,
    deployer: deployer.address,
    tiers: TIERS.map((t) => ({ name: t.name, assumedVolBps: t.cfg[0], maxExposureBps: t.cfg[3] })),
  });
  if (production) {
    await requireProductionSafe(ethers, o.operatorSafe, "Operator Safe");
    await requireProductionSafe(ethers, o.treasury, "Treasury");
  }

  const net = await ethers.provider.getNetwork();
  if (production && net.chainId !== chain.chainId) throw new Error(`Expected chain ${chain.chainId}, connected to ${net.chainId}.`);
  for (const [label, addr] of [["Uniswap V3 factory", chain.uniswapFactory], ["SwapRouter02", chain.swapRouter02],
    [la.symbol, la.address], ...chain.assets.map((a) => [a.symbol, a.address]), ...chain.aggregators.map((a) => [a.name, a.target])]) {
    if ((await ethers.provider.getCode(addr)) === "0x") throw new Error(`${label} at ${addr} has no code on this network.`);
  }
  for (const t of [la, ...chain.assets]) {
    const d = await new ethers.Contract(t.address, ["function decimals() view returns (uint8)"], deployer).decimals();
    if (Number(d) !== Number(t.decimals)) throw new Error(`${t.symbol} at ${t.address} has ${d} decimals, expected ${t.decimals}. Wrong address.`);
  }
  if (o.kycRegistry && (await ethers.provider.getCode(o.kycRegistry)) === "0x") throw new Error(`The shared KYCRegistry ${o.kycRegistry} has no code on this network.`);

  const feeds = {};
  for (const t of [la, ...chain.assets]) feeds[t.symbol] = await checkFeed(ethers, `${t.symbol} price`, t.feed);
  const uniFactory = new ethers.Contract(chain.uniswapFactory, ["function getPool(address,address,uint24) view returns (address)"], deployer);
  const pools = {};
  for (const a of chain.assets) {
    const p = await uniFactory.getPool(a.address, la.address, a.poolFee);
    if (p === ethers.ZeroAddress) throw new Error(`No ${a.symbol}/${la.symbol} pool at the ${a.poolFee / 10000}% fee tier.`);
    pools[a.symbol] = p;
  }
  for (const t of [la, ...chain.assets]) {
    if (!t.check) continue;
    const other = bySymbol[t.check.token];
    const asset = t === la ? other : other === la ? t : null;
    if (!asset || !pools[asset.symbol]) throw new Error(`${t.symbol}: its market check against ${t.check.token} needs one of the approved pools.`);
  }

  log("=".repeat(70));
  log(`Covenza PURCHASE PLAN -> ${network} (chain ${net.chainId})   NOT AUDITED`);
  log("=".repeat(70));
  log(`Deployer        ${deployer.address}`);
  log(`Operator Safe   ${o.operatorSafe || "(none: testing only)"}`);
  log(`Treasury        ${o.treasury}`);
  log(`Timelock        ${fmt(delay)}`);
  log(`Revoked policy  ${Object.keys(REVOKED_POLICIES)[revokedPolicy]}${policy === null ? " (default, test networks only)" : ""}`);
  for (const a of chain.assets) log(`Pool            ${a.symbol}/${la.symbol} ${a.poolFee / 10000}%  ${pools[a.symbol]}`);

  // --- 1. Identity registry: shared ---------------------------------------
  let kycAddr = o.kycRegistry;
  if (!kycAddr) {
    const kyc = await (await ethers.getContractFactory("KYCRegistry", deployer)).deploy(deployer.address, o.attesterKey || deployer.address, delay);
    await kyc.waitForDeployment();
    kycAddr = await kyc.getAddress();
    log(`\nKYCRegistry     ${kycAddr}  (NEW: test network only; production shares the carry registry)`);
  } else {
    log(`\nKYCRegistry     ${kycAddr}  (shared)`);
  }

  // --- 2. Asset registry: the Purchase Plan's own -------------------------
  const registry = await (await ethers.getContractFactory("AssetRegistry", deployer)).deploy(
    deployer.address, chain.swapRouter02, chain.uniswapFactory, delay);
  await registry.waitForDeployment();
  log(`AssetRegistry   ${await registry.getAddress()}  (Purchase Plan only)`);
  for (const [k, v] of Object.entries(EXPECTED)) {
    if ((await registry[k]()) !== v) throw new Error(`Registry ${k} is not the expected ${v}. Stop and review.`);
  }
  for (const t of [la, ...chain.assets]) await (await registry.addAssetWithTier(t.address, 0, 1)).wait();
  log(`  listed ${[la, ...chain.assets].map((t) => t.symbol).join(", ")}; nothing else`);
  for (const t of TIERS) await send(registry, "setTierConfig", [t.slot, ...t.cfg], `tier: ${t.name}`);
  if (!chain.outageDetection) await send(registry, "setOutageConfig", [0, 0, 0], "outage detection OFF (Ethereum has no single block producer)");
  const minLiquidity = {};
  for (const a of chain.assets) {
    const liq = await new ethers.Contract(pools[a.symbol], ["function liquidity() view returns (uint128)"], deployer).liquidity();
    const min = liq / MIN_DEPTH_SHARE;
    if (min === 0n) throw new Error(`The ${a.symbol}/${la.symbol} pool has no liquidity in range.`);
    minLiquidity[a.symbol] = min;
    await send(registry, "setMinPoolLiquidity", [a.address, la.address, min], `${a.symbol}/${la.symbol} minimum pool depth ${min} (25% of in-range depth now)`);
  }

  // --- 3. Protection reserve: the Purchase Plan's own ---------------------
  const reserve = await (await ethers.getContractFactory("InsurancePool", deployer)).deploy(deployer.address, DRAW_CAP_BPS, delay);
  await reserve.waitForDeployment();
  log(`InsurancePool   ${await reserve.getAddress()}  (Purchase Plan reserve)`);
  await send(reserve, "setMaxDrawShareBps", [10000], "reserve pays draws in order until empty (design sheet decision 2)");

  // --- 4. Price module ------------------------------------------------------
  const twapLib = await (await ethers.getContractFactory("UniswapTwap", deployer)).deploy();
  await twapLib.waitForDeployment();
  const router = await (await ethers.getContractFactory("PriceRouter", { signer: deployer, libraries: { UniswapTwap: await twapLib.getAddress() } }))
    .deploy(deployer.address, await registry.getAddress(), delay);
  await router.waitForDeployment();
  log(`PriceRouter     ${await router.getAddress()}`);
  for (const t of [la, ...chain.assets]) {
    const f = feeds[t.symbol];
    const checkToken = t.check ? bySymbol[t.check.token].address : ethers.ZeroAddress;
    await (await router.setTokenSource(t.address, { fixedOne: false, usd: f, checkToken,
      checkGapBps: t.check ? t.check.gapBps : 0, stockToken: false })).wait();
    log(`  ${t.symbol} in dollars: ${t.feed.description} ${f.feed}, age limit ${fmt(f.maxAge)}` +
      (t.check ? `; checked against the ${t.check.token} pool within ${t.check.gapBps / 100}%` : ""));
  }

  // --- 5. Swap module -------------------------------------------------------
  const executor = await (await ethers.getContractFactory("SwapExecutor", deployer)).deploy(
    deployer.address, await registry.getAddress(), await reserve.getAddress(), delay);
  await executor.waitForDeployment();
  log(`SwapExecutor    ${await executor.getAddress()}  (only for plans registered with the Purchase Plan reserve)`);
  const aggregatorStatus = {};
  for (const a of chain.aggregators) {
    aggregatorStatus[a.name] = await send(executor, "addAggregator", [a.target, a.spender, a.functions], `aggregator ${a.name} ${a.target}`);
  }

  // --- 6. Settings, template, factory, lens --------------------------------
  const lateFee = BigInt(launch.plan.lateFeeUnits) * 10n ** BigInt(la.decimals);
  const planTerms = { gracePeriod: launch.plan.gracePeriod, lateFee, inKindWait: launch.plan.inKindWait,
    bountyRatePerHourBps: launch.plan.bountyRatePerHourBps, bountyCapBps: launch.plan.bountyCapBps, protocolFeeBps: launch.plan.protocolFeeBps };
  const settings = await (await ethers.getContractFactory("PlanAssetSettings", deployer)).deploy(
    deployer.address, delay, la.address, launch.instalmentCount, launch.instalmentInterval, revokedPolicy,
    await registry.getAddress(), await router.getAddress(), planTerms);
  await settings.waitForDeployment();
  const template = await (await ethers.getContractFactory("PurchasePlanVault", deployer)).deploy(
    await router.getAddress(), await executor.getAddress(), await registry.getAddress(), await reserve.getAddress(), kycAddr);
  await template.waitForDeployment();
  const factory = await (await ethers.getContractFactory("PurchasePlanFactory", deployer)).deploy(
    deployer.address, delay, await settings.getAddress(), await template.getAddress(), await reserve.getAddress(), kycAddr,
    o.treasury, launch.maxAprBps, launch.buyerClaims, launch.lenderClaims);
  await factory.waitForDeployment();
  const lens = await (await ethers.getContractFactory("PurchasePlanLens", deployer)).deploy();
  await lens.waitForDeployment();
  log(`PlanAssetSettings   ${await settings.getAddress()}`);
  log(`PurchasePlanVault   ${await template.getAddress()}  (template, never initialised)`);
  log(`PurchasePlanFactory ${await factory.getAddress()}`);
  log(`PurchasePlanLens    ${await lens.getAddress()}  (read-only, for the website)`);

  const checks = [
    [await template.PRICE_ROUTER(), await router.getAddress(), "template -> price module"],
    [await template.SWAP_EXECUTOR(), await executor.getAddress(), "template -> swap module"],
    [await template.REGISTRY(), await registry.getAddress(), "template -> registry"],
    [await template.RESERVE(), await reserve.getAddress(), "template -> reserve"],
    [await template.IDENTITY(), kycAddr, "template -> identity registry"],
    [await router.registry(), await registry.getAddress(), "price module -> registry"],
    [await executor.registry(), await registry.getAddress(), "swap module -> registry"],
    [await executor.vaults(), await reserve.getAddress(), "swap module -> reserve"],
    [await factory.settings(), await settings.getAddress(), "factory -> settings"],
    [await factory.loanAsset(), la.address, "factory -> loan currency"],
  ];
  for (const [got, want, what] of checks) {
    if (got.toLowerCase() !== want.toLowerCase()) throw new Error(`Wiring check failed: ${what} is ${got}, expected ${want}.`);
  }
  log("  wiring checked: every contract points at this deployment");

  // --- 7. Wire the reserve to the factory (always announced) ---------------
  const factoryAddr = await factory.getAddress();
  await (await reserve.queueSetVaultFactory(factoryAddr)).wait();
  if (delay === 0) {
    await (await reserve.setVaultFactory(factoryAddr)).wait();
    log("  reserve wired to the factory");
  } else {
    const id = ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(["string", "address"], ["setVaultFactory", factoryAddr]));
    const pending = readPending();
    const reserveAddr = await reserve.getAddress();
    pending[network] = (pending[network] || []).filter((p) => !isEntry(p, id, reserveAddr));
    pending[network].push({
      label: `Purchase Plan InsurancePool.setVaultFactory(${factoryAddr})`,
      target: reserveAddr, method: "setVaultFactory", args: [factoryAddr],
      data: reserve.interface.encodeFunctionData("setVaultFactory", [factoryAddr]), id,
      executableAt: new Date((Math.floor(Date.now() / 1000) + delay) * 1000).toISOString(),
      queuedBy: deployer.address,
    });
    writePending(pending);
    log(`  reserve wiring ANNOUNCED: executable in ${fmt(delay)}. No plan can start until then.`);
  }

  // --- 8. Record --------------------------------------------------------------
  const addressesPath = o.addressesPath || DEFAULT_ADDRESSES_PATH;
  const all = fs.existsSync(addressesPath) ? JSON.parse(fs.readFileSync(addressesPath, "utf8")) : {};
  all[network] = all[network] || {};
  all[network].purchasePlan = {
    ...(all[network].purchasePlan || {}),
    product: "Covenza Purchase Plan",
    chainId: Number(net.chainId),
    kycRegistry: kycAddr,
    kycShared: !!o.kycRegistry,
    assetRegistry: await registry.getAddress(),
    insurancePool: await reserve.getAddress(),
    priceRouter: await router.getAddress(),
    swapExecutor: await executor.getAddress(),
    planAssetSettings: await settings.getAddress(),
    vaultImplementation: await template.getAddress(),
    planFactory: factoryAddr,
    planLens: await lens.getAddress(),
    uniswapTwapLibrary: await twapLib.getAddress(),
    treasury: o.treasury,
    intendedOperatorSafe: o.operatorSafe || null,
    loanAsset: la.symbol,
    loanAssetDecimals: Number(la.decimals),
    tokens: Object.fromEntries([la, ...chain.assets].map((t) => [t.symbol, t.address])),
    uniswap: { factory: chain.uniswapFactory, router: chain.swapRouter02, quoterV2: chain.quoterV2 || null,
      pools: Object.fromEntries(chain.assets.map((a) => [a.symbol, { pool: pools[a.symbol], fee: a.poolFee, minLiquidity: String(minLiquidity[a.symbol]) }])) },
    prices: Object.fromEntries([la, ...chain.assets].map((t) => [t.symbol, {
      feed: feeds[t.symbol].feed, description: t.feed.description, maxAge: feeds[t.symbol].maxAge,
      minAnswer: String(feeds[t.symbol].minAnswer), maxAnswer: String(feeds[t.symbol].maxAnswer),
      checkToken: t.check ? t.check.token : null, checkGapBps: t.check ? t.check.gapBps : 0 }])),
    assetTerms: Object.fromEntries(chain.assets.map((a) => [a.symbol, {
      ...a.terms, maxPlanValue: String(a.terms.maxPlanValue), openPlanCap: String(a.terms.openPlanCap) }])),
    launch: { ...launch, plan: { ...launch.plan, lateFee: String(lateFee) }, revokedPolicy: Object.keys(REVOKED_POLICIES)[revokedPolicy] },
    aggregators: chain.aggregators.map((a) => ({ ...a, status: aggregatorStatus[a.name] })),
    timelockDelay: delay,
    deployer: deployer.address,
    drawCapBps: DRAW_CAP_BPS,
    auditStatus: "PurchasePlanVault, PurchasePlanFactory, PlanAssetSettings, PurchasePlanLens, PriceRouter and SwapExecutor are NOT AUDITED. " +
                 "The AssetRegistry, InsurancePool and KYCRegistry are the audited contracts: Audited by Zealynx — fixes under verification, final report pending.",
    disclosures: production ? [
      "Purchase Plan: not audited.",
      "It has its own protection reserve: it never draws on another product's reserve, and no other reserve covers it.",
      "A payment to an address its token issuer has blocked is held in the plan, not lost, and can be claimed only by that address once unblocked.",
      ...(chain.assets.some((a) => a.symbol === "cbBTC")
        ? ["cbBTC is priced from Chainlink's bitcoin feed; if cbBTC trades more than 2% away from it, purchases and sales wait."] : []),
    ] : ["TEST NETWORK: test tokens and settings only."],
    deployedAt: new Date().toISOString(),
    // Plans cannot start before this block: check-purchase-plan-config.js searches from here.
    deployedBlock: await ethers.provider.getBlockNumber(),
  };
  fs.writeFileSync(addressesPath, JSON.stringify(all, null, 2));
  log(`\nRecorded under "${network}" -> "purchasePlan" in ${path.basename(addressesPath)}`);

  log("\n" + "-".repeat(70));
  log("NEXT, in order:");
  if (delay > 0) log(`  1. After ${fmt(delay)}: npx hardhat run scripts/execute-timelocked.js --network ${network}`);
  log(`  2. $env:PHASE="list"; npx hardhat run scripts/deploy-purchase-plan.js --network ${network}`);
  log("     (names the pools once their price history is live, then lists the assets: listing waits on the timelock)");
  log(`  3. Fund the reserve, then run scripts/check-purchase-plan-config.js.`);
  return { registry, reserve, router, executor, settings, template, factory, lens, kycAddr, pools };
}

/**
 * Phase 2. Names each pool once its price history is live, then lists each
 * asset in the settings (listing waits on the timelock). Run again after the
 * delay to complete what was announced. Returns true when every asset is listed.
 */
async function listPurchasePlanAssets({ ethers, deployer, network, record, chain, log = console.log }) {
  const registry = await ethers.getContractAt("AssetRegistry", record.assetRegistry, deployer);
  const settings = await ethers.getContractAt("PlanAssetSettings", record.planAssetSettings, deployer);
  const poolsNamed = await approveDollarPools({ ethers, deployer, network, registry, log,
    chain: { loanAsset: chain.loanAsset, holdings: chain.assets } });
  if (!poolsNamed) { log("\nAssets not listed yet: every pool must be named first."); return false; }
  let all = true;
  for (const a of chain.assets) {
    if (await settings.isListed(a.address)) { log(`  ${a.symbol}: already listed`); continue; }
    const t = { listed: true, downPaymentBps: a.terms.downPaymentBps, protectionFeeBps: a.terms.protectionFeeBps,
      reserveLimitBps: a.terms.reserveLimitBps, maxPlanValue: BigInt(a.terms.maxPlanValue), openPlanCap: BigInt(a.terms.openPlanCap) };
    const r = await sendOrQueue(settings, "setAssetTerms", [a.address, t], { network,
      label: `list ${a.symbol}: ${a.terms.downPaymentBps / 100}% down, ${a.terms.protectionFeeBps / 100}% fee, ${a.terms.reserveLimitBps / 100}% reserve limit` });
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
  const recorded = all[network] || {};
  const chain = production ? PURCHASE_PLAN_PRODUCTION[network] : loadPlanChainFile(process.env.CHAIN_FILE);
  if (!chain) throw new Error(`No Purchase Plan configuration for ${network}.`);

  if (process.env.PHASE === "list") {
    if (!recorded.purchasePlan) throw new Error(`No Purchase Plan deployment recorded for ${network}. Run phase 1 first.`);
    validatePlanChain(chain);
    await listPurchasePlanAssets({ ethers, deployer, network, record: recorded.purchasePlan, chain });
    return;
  }

  let treasury = process.env.TREASURY_ADDRESS;
  if (production) {
    if (!recorded.kycRegistry) throw new Error(`No ${network} carry deployment recorded: the Purchase Plan shares its identity registry.`);
    const envFile = envFileFor(network, path.join(__dirname, ".."));
    requireTypedConfirmation({ name: "OPERATOR_SAFE", value: process.env.OPERATOR_SAFE || "(not set)", envFile });
    requireTypedConfirmation({ name: "TREASURY", value: treasury || "(not set)", envFile });
  } else if (!treasury) {
    treasury = deployer.address;
    console.log("NOTE (testnet): no TREASURY_ADDRESS; fees go to the deployer.");
  }
  await deployPurchasePlan({
    ethers, deployer, network, chain, treasury,
    operatorSafe: process.env.OPERATOR_SAFE,
    kycRegistry: recorded.kycRegistry,
    revokedPolicy: process.env.REVOKED_POLICY,
    timelockDelay: !production && process.env.TIMELOCK_DELAY_SECONDS ? Number(process.env.TIMELOCK_DELAY_SECONDS) : undefined,
  });
}

/** Test networks only: a JSON file with the ETHEREUM_PURCHASE_PLAN fields. */
function loadPlanChainFile(file) {
  if (!file) throw new Error("On a test network, set $env:CHAIN_FILE to a Purchase Plan chain file.");
  const c = JSON.parse(fs.readFileSync(path.resolve(file), "utf8"));
  for (const k of ["chainId", "uniswapFactory", "swapRouter02", "loanAsset", "assets", "aggregators"]) {
    if (c[k] === undefined) throw new Error(`${file} has no ${k}.`);
  }
  return { ...c, chainId: BigInt(c.chainId) };
}

if (require.main === module) {
  main().catch((e) => { console.error(e.shortMessage || e.message); process.exitCode = 1; });
}

module.exports = { deployPurchasePlan, listPurchasePlanAssets, validatePlanChain, revokedPolicyFrom,
  ETHEREUM_PURCHASE_PLAN, PURCHASE_PLAN_PRODUCTION, LAUNCH, REVOKED_POLICIES, loadPlanChainFile, launchFor };
