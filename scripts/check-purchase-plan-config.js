/**
 * Checks a live Purchase Plan deployment against its record and the listing
 * standard (Purchase Plan build step 6b-2). READ-ONLY: it sends nothing and
 * needs no signing key. Ends with exit code 1 if any check fails, so a
 * scheduled run can alert.
 *
 * Reads the network's record in deployed-addresses.json -> "purchasePlan"
 * (written by deploy-purchase-plan.js) and the chain itself.
 *
 * THE CHECKS
 *   P1  Separation. The Purchase Plan's registry, reserve and factory are its
 *       own: not the carry product's and not the routed product's. Its
 *       reserve is wired to its own factory. Only the identity registry is
 *       shared.
 *   P2  Wiring. The factory, the vault template, the settings, the price
 *       module and the swap module all point at each other and at nothing
 *       else; the template is locked; every plan is registered with the
 *       Purchase Plan reserve and with no other.
 *   P3  Plan-wide terms as recorded: 3 instalments a week apart, the grace
 *       period, late fee, in-kind wait, keeper bounty, protocol fee, the
 *       partner's policy for a revoked identity, the maximum rate (not
 *       raised), the identity claims (not lowered), and the treasury.
 *   P4  Asset terms not loosened from the record (down payment, protection
 *       fee and reserve limit no lower or higher than recorded; largest plan
 *       and cap no higher), and no asset listed that the record does not hold.
 *   P5  Reserve. Draw cap and draw share as recorded; the reserve holds at
 *       least the largest single plan's reserve limit (otherwise no plan of
 *       the largest size can start); and the 7-day check's headroom.
 *   P6  Prices. Each token priced from its recorded feed, age limit and
 *       market check; each readable now (if not, purchases and sales wait).
 *
 * THE LISTING STANDARD (Product Note v2, section 6), per listed asset, the
 * parts a script can measure:
 *   L3  Price feed: the age limit is 24 hours or less, the feed is the one
 *       named in the record, and it has updated within its age limit. (Its
 *       address against Chainlink's official list: check-official-addresses.js.)
 *   L4  Exit depth: the approved pool is the recorded one at the recorded fee;
 *       its price history covers 30 minutes even if traded every block (the
 *       block-time rule), and is live; it holds at least its minimum depth;
 *       and selling ten times the largest plan costs no more than 2%,
 *       measured with Uniswap's QuoterV2 (no trade is made).
 *   L5  Second route: at least one recorded aggregator is approved.
 *   L9  Down payment at least 15%, in steps of 5%.
 * The rest (size and history, volume, token behaviour, excluded types,
 * legal, the historical test, the protection fee against expected cost) are
 * printed as items to confirm in the listing memo. They are not counted.
 *
 * READINESS ITEM 28: on a production network the run passes only if the
 * operator types the watcher confirmation for this run, as for
 * check-carry-config.js:  $env:CONFIRM_WATCHER="WATCHER ALWAYS-ON CONFIRMED"
 *
 * Usage:
 *   npx hardhat run scripts/check-purchase-plan-config.js --network sepolia
 *   npx hardhat run scripts/check-purchase-plan-config.js --network mainnet
 * Settings: ADDRESSES_FILE (default deployed-addresses.json).
 *
 * NOT AUDITED: PurchasePlanVault, PurchasePlanFactory, PlanAssetSettings,
 * PurchasePlanLens, PriceRouter and SwapExecutor.
 */
const fs = require("fs");
const path = require("path");
const { checkPoolHistory } = require("./lib/pool-history");
const { checkWatcherConfirmation, report } = require("./check-carry-config");
const { envFileFor } = require("./lib/production-env");

const DEFAULT_ADDRESSES_PATH = path.join(__dirname, "..", "deployed-addresses.json");
const BPS = 10000n;
const EXIT_MULTIPLE = 10n;          // listing standard 4: ten times the largest plan
const EXIT_MAX_COST_BPS = 200n;     // ... must cost no more than 2%
const MIN_DOWN_BPS = 1500;          // listing standard 9
const DOWN_STEP_BPS = 500;          // rounded up to the next 5%
const MAX_FEED_AGE = 24 * 3600;     // listing standard 3: heartbeat 24 hours or less
const BLOCKS_SAMPLED = 100;
const POLICIES = ["run-to-end", "default-pay-surplus", "default-hold-surplus"];

/** Listing standard items a script cannot measure: confirmed in the listing memo. */
const MANUAL_ITEMS = [
  "1. Size and history: among the 20 largest digital assets by market value, at least three years of daily price history on a major exchange",
  "2. Trading volume: at least $500 million of spot trading a day, averaged over 90 days",
  "6. Token behaviour: a plain token (no rebasing, no fee on transfer, no transfer callbacks, fixed decimals); issuer powers belong to an identifiable, regulated issuer and are disclosed",
  "7. Excluded types: not a Stock Token or other security, stablecoin, memecoin, liquidity-pool or yield-bearing token, or a bridged token without issuer backing",
  "8. Legal: the lawyer's written confirmation that the asset is not a security in the partner's markets",
  "9. Down payment: the historical test's result (at most 1 plan in 100 loses principal; reserve cost at most 0.20% a plan)",
  "10. Protection fee: at least three times the reserve's expected cost per plan",
];

const FACTORY_ABI = [
  "function settings() view returns (address)", "function vaultTemplate() view returns (address)",
  "function reserve() view returns (address)", "function identity() view returns (address)",
  "function loanAsset() view returns (address)", "function treasury() view returns (address)",
  "function maxAprBps() view returns (uint256)", "function requiredBuyerClaims() view returns (uint256)",
  "function requiredLenderClaims() view returns (uint256)", "function totalPlans() view returns (uint256)",
  "function reserveRequired() view returns (uint256)", "function openValue(address) view returns (uint256)",
  "function totalOffers() view returns (uint256)",
  "function planOf(address) view returns (uint256 offerId, address asset, uint256 purchasePrice, bool isPlan, bool closed)",
];
const PLANS_EVENT = ["event PlanCreated(address indexed vault, uint256 indexed offerId, address indexed buyer, address lender, address asset, uint256 purchasePrice, uint256 downPayment, uint256 loan, uint256 fee, uint256 aprBps)"];
const TEMPLATE_ABI = [
  "function PRICE_ROUTER() view returns (address)", "function SWAP_EXECUTOR() view returns (address)",
  "function REGISTRY() view returns (address)", "function RESERVE() view returns (address)",
  "function IDENTITY() view returns (address)", "function factory() view returns (address)",
];
const SETTINGS_ABI = [
  "function loanAsset() view returns (address)", "function instalmentCount() view returns (uint8)",
  "function instalmentInterval() view returns (uint32)", "function revokedPolicy() view returns (uint8)",
  "function assetRegistry() view returns (address)", "function priceRouter() view returns (address)",
  "function planTerms() view returns (tuple(uint32 gracePeriod, uint256 lateFee, uint32 inKindWait, uint16 bountyRatePerHourBps, uint16 bountyCapBps, uint16 protocolFeeBps))",
  "function assetTerms(address) view returns (tuple(bool listed, uint16 downPaymentBps, uint16 protectionFeeBps, uint16 reserveLimitBps, uint256 maxPlanValue, uint256 openPlanCap))",
  "function assetsEverListed() view returns (address[])",
];
const RESERVE_ABI = [
  "function vaultFactory() view returns (address)", "function isRegisteredVault(address) view returns (bool)",
  "function reserveOf(address) view returns (uint256)", "function drawCapBps() view returns (uint256)",
  "function maxDrawShareBps() view returns (uint256)",
];
const REGISTRY_ABI = [
  "function poolFeeTier(address, address) view returns (uint24)", "function minPoolLiquidity(address, address) view returns (uint128)",
  "function twapWindow() view returns (uint32)", "function uniswapFactory() view returns (address)",
  "function maxEntryImpactBps() view returns (uint256)", "function twapToleranceBps() view returns (uint256)",
];
const ROUTER_ABI = [
  "function registry() view returns (address)",
  "function tokenSource(address) view returns (tuple(bool fixedOne, tuple(address feed, uint32 maxAge, int192 minAnswer, int192 maxAnswer) usd, address checkToken, uint16 checkGapBps, bool stockToken))",
  "function quote(address tokenIn, address tokenOut, uint256 amount) view returns (bool ok, uint256 amountOut)",
];
const EXECUTOR_ABI = [
  "function registry() view returns (address)", "function vaults() view returns (address)",
  "function aggregator(address) view returns (bool approved, address spender, bytes4[] functions)",
];
const FEED_ABI = [
  "function description() view returns (string)",
  "function latestRoundData() view returns (uint80, int256, uint256, uint256 updatedAt, uint80)",
];
const POOL_OBS_ABI = [
  "function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16 observationIndex, uint16 observationCardinality, uint16 observationCardinalityNext, uint8 feeProtocol, bool unlocked)",
  "function observations(uint256) view returns (uint32 blockTimestamp, int56 tickCumulative, uint160 secondsPerLiquidityCumulativeX128, bool initialized)",
];
const QUOTER_ABI = [
  "function quoteExactInputSingle(tuple(address tokenIn, address tokenOut, uint256 amountIn, uint24 fee, uint160 sqrtPriceLimitX96) params) returns (uint256 amountOut, uint160 sqrtPriceX96After, uint32 initializedTicksCrossed, uint256 gasEstimate)",
];

const same = (a, b) => String(a || "").toLowerCase() === String(b || "").toLowerCase();
const pct = (bps) => `${(Number(bps) / 100).toFixed(2).replace(/\.?0+$/, "")}%`;

/** How long ago the pool's oldest recorded price is, in seconds (0 if none). */
async function oldestObservationAge(pool, now) {
  const s = await pool.slot0();
  const card = Number(s.observationCardinality);
  if (card === 0) return 0;
  // The slot after the newest is the oldest, once the ring has wrapped; otherwise slot 0.
  let o = await pool.observations((Number(s.observationIndex) + 1) % card);
  if (!o.initialized) o = await pool.observations(0);
  return o.initialized ? now - Number(o.blockTimestamp) : 0;
}

/**
 * Average seconds per block over the last BLOCKS_SAMPLED blocks. Timestamps
 * are whole seconds, so a chain making several blocks a second reads as
 * 0.01s at the lowest (the strictest reading).
 */
async function secondsPerBlock(provider) {
  const latest = await provider.getBlock("latest");
  const back = Math.max(0, latest.number - BLOCKS_SAMPLED);
  if (back === latest.number) return 1;
  const old = await provider.getBlock(back);
  return Math.max(0.01, (latest.timestamp - old.timestamp) / (latest.number - back));
}

/**
 * Every Purchase Plan check. `record` is the network's whole entry in
 * deployed-addresses.json; the Purchase Plan is record.purchasePlan.
 * Returns { ok, checks, manual }.
 */
async function checkPurchasePlanConfig({ ethers, runner, record }) {
  const r = record.purchasePlan;
  if (!r) throw new Error("No Purchase Plan deployment is recorded for this network (deployed-addresses.json -> purchasePlan).");
  const checks = [];
  const add = (id, ok, title, detail) => checks.push({ id, ok, title, detail });
  const at = (a, abi) => new ethers.Contract(a, abi, runner);
  const provider = runner.provider || runner;
  const now = (await provider.getBlock("latest")).timestamp;

  const factory = at(r.planFactory, FACTORY_ABI);
  const reserve = at(r.insurancePool, RESERVE_ABI);
  const settings = at(r.planAssetSettings, SETTINGS_ABI);
  const registry = at(r.assetRegistry, REGISTRY_ABI);
  const router = at(r.priceRouter, ROUTER_ABI);
  const exec = at(r.swapExecutor, EXECUTOR_ABI);
  const la = r.tokens[r.loanAsset];
  const laDec = Number(r.loanAssetDecimals || 6);
  const money = (x) => `${Number(ethers.formatUnits(x, laDec)).toLocaleString("en-AU", { maximumFractionDigits: 2 })} ${r.loanAsset}`;
  const assets = Object.keys(r.assetTerms || {});

  // P1. Separation from the other products.
  const sep = [];
  for (const [name, other] of [["carry", record], ["routed", record.routed]]) {
    if (!other) continue;
    for (const [what, key] of [["asset registry", "assetRegistry"], ["protection reserve", "insurancePool"], ["vault factory", "vaultFactory"]]) {
      for (const mine of ["assetRegistry", "insurancePool", "planFactory"]) {
        if (other[key] && same(other[key], r[mine])) sep.push(`the Purchase Plan's ${mine} IS the ${name} ${what} (${r[mine]})`);
      }
    }
  }
  if (!same(await reserve.vaultFactory(), r.planFactory)) sep.push(`the Purchase Plan reserve is wired to factory ${await reserve.vaultFactory()}, not the Purchase Plan factory ${r.planFactory}`);
  const kyc = await factory.identity();
  if (!same(kyc, r.kycRegistry)) sep.push(`the factory checks identity at ${kyc}, the record says ${r.kycRegistry}`);
  if (r.kycShared && record.kycRegistry && !same(kyc, record.kycRegistry)) sep.push(`the identity registry should be the shared one (${record.kycRegistry}) but is ${kyc}`);
  add("P1", sep.length === 0, "Own registry, reserve and factory; reserve wired to its own factory; identity registry shared",
    sep.length ? sep.join("; ") + ". A Purchase Plan loss could reach another product, or another product's settings could reach the Purchase Plan: stop and investigate."
      : `registry ${r.assetRegistry}, reserve ${r.insurancePool} (wired to factory ${r.planFactory}); identity ${kyc}${r.kycShared ? " (shared)" : ""}`);

  // P2. Wiring, and every plan on the Purchase Plan reserve only.
  const wiring = [];
  const expect = async (label, got, want) => { const g = await got; if (!same(g, want)) wiring.push(`${label} is ${g}, not ${want}`); };
  await expect("the factory's settings", factory.settings(), r.planAssetSettings);
  await expect("the factory's vault template", factory.vaultTemplate(), r.vaultImplementation);
  await expect("the factory's reserve", factory.reserve(), r.insurancePool);
  await expect("the factory's loan currency", factory.loanAsset(), la);
  const template = at(r.vaultImplementation, TEMPLATE_ABI);
  await expect("the template's price module", template.PRICE_ROUTER(), r.priceRouter);
  await expect("the template's swap module", template.SWAP_EXECUTOR(), r.swapExecutor);
  await expect("the template's registry", template.REGISTRY(), r.assetRegistry);
  await expect("the template's reserve", template.RESERVE(), r.insurancePool);
  await expect("the template's identity registry", template.IDENTITY(), r.kycRegistry);
  await expect("the template's own factory (the lock)", template.factory(), r.vaultImplementation);
  await expect("the settings' loan currency", settings.loanAsset(), la);
  await expect("the settings' registry", settings.assetRegistry(), r.assetRegistry);
  await expect("the settings' price module", settings.priceRouter(), r.priceRouter);
  await expect("the swap module's registry", exec.registry(), r.assetRegistry);
  await expect("the swap module's vault list", exec.vaults(), r.insurancePool);
  await expect("the price module's registry", router.registry(), r.assetRegistry);
  const others = [record.insurancePool, record.routed && record.routed.insurancePool]
    .filter((a) => a && !same(a, r.insurancePool)).map((a) => at(a, RESERVE_ABI));
  const events = new ethers.Contract(r.planFactory, PLANS_EVENT, runner);
  const created = await events.queryFilter(events.filters.PlanCreated(), r.deployedBlock || 0, "latest").catch(() => null);
  const n = Number(await factory.totalPlans());
  const plans = created ? created.map((e) => e.args.vault) : [];
  if (created && plans.length !== n) wiring.push(`the factory counts ${n} plan(s) but ${plans.length} were found in its records`);
  for (const v of plans) {
    if (!(await reserve.isRegisteredVault(v))) wiring.push(`plan ${v} is not registered with the Purchase Plan reserve`);
    for (const o of others) if (await o.isRegisteredVault(v)) wiring.push(`plan ${v} is registered with ANOTHER product's reserve (${await o.getAddress()})`);
  }
  add("P2", wiring.length === 0, "Purchase Plan contracts wired to each other only; template locked; every plan on its own reserve",
    wiring.length ? wiring.join("; ")
      : `template ${r.vaultImplementation}: price module ${r.priceRouter}, swap module ${r.swapExecutor}; ` +
        `entry impact limit ${pct(await registry.maxEntryImpactBps())}, sale tolerance ${pct(await registry.twapToleranceBps())}; ` +
        (created ? `${n} plan(s), all on the Purchase Plan reserve` : `${n} plan(s) (event search unavailable on this RPC: plan registration not checked)`));

  // P3. Plan-wide terms.
  const L = r.launch || {};
  const terms = [];
  if (Number(await settings.instalmentCount()) !== Number(L.instalmentCount)) terms.push(`${await settings.instalmentCount()} instalments, recorded ${L.instalmentCount}`);
  if (Number(await settings.instalmentInterval()) !== Number(L.instalmentInterval)) terms.push(`instalments every ${await settings.instalmentInterval()}s, recorded ${L.instalmentInterval}s`);
  const policy = POLICIES[Number(await settings.revokedPolicy())];
  if (policy !== L.revokedPolicy) terms.push(`revoked-identity policy ${policy}, recorded ${L.revokedPolicy}`);
  const p = await settings.planTerms();
  const want = L.plan || {};
  for (const [k, label] of [["gracePeriod", "grace period"], ["lateFee", "late fee"], ["inKindWait", "in-kind wait"],
    ["bountyRatePerHourBps", "keeper bounty rate"], ["bountyCapBps", "keeper bounty cap"], ["protocolFeeBps", "protocol fee"]]) {
    if (want[k] !== undefined && BigInt(p[k]) !== BigInt(want[k])) terms.push(`${label} ${p[k]}, recorded ${want[k]}`);
  }
  const maxApr = await factory.maxAprBps();
  if (L.maxAprBps !== undefined && maxApr > BigInt(L.maxAprBps)) terms.push(`maximum rate ${pct(maxApr)} is above the recorded ${pct(L.maxAprBps)}`);
  const bc = await factory.requiredBuyerClaims(), lc = await factory.requiredLenderClaims();
  if (L.buyerClaims !== undefined && (BigInt(bc) & BigInt(L.buyerClaims)) !== BigInt(L.buyerClaims)) terms.push(`buyers need claims ${bc}, which drops some of the recorded ${L.buyerClaims}`);
  if (L.lenderClaims !== undefined && (BigInt(lc) & BigInt(L.lenderClaims)) !== BigInt(L.lenderClaims)) terms.push(`lenders need claims ${lc}, which drops some of the recorded ${L.lenderClaims}`);
  const treasury = await factory.treasury();
  if (r.treasury && !same(treasury, r.treasury)) terms.push(`the treasury is ${treasury}, recorded ${r.treasury}`);
  add("P3", terms.length === 0, "Plan-wide terms as recorded; maximum rate not raised; identity checks not lowered",
    terms.length ? terms.join("; ") + ". If this change was intended and went through the timelock, update the record."
      : `${L.instalmentCount} instalments every ${Number(L.instalmentInterval) / 86400} days; grace ${Number(p.gracePeriod) / 86400} days; ` +
        `late fee ${money(p.lateFee)}; in-kind wait ${Number(p.inKindWait) / 86400} days; protocol fee ${pct(p.protocolFeeBps)}; ` +
        `maximum rate ${pct(maxApr)}; revoked identity: ${policy}`);

  // P4. Asset terms not loosened; nothing listed outside the record.
  const loose = [], live = {};
  for (const sym of assets) {
    const rec = r.assetTerms[sym];
    const t = await settings.assetTerms(r.tokens[sym]);
    live[sym] = t;
    if (!t.listed) { loose.push(`${sym} is not listed (new plans in it are refused)`); continue; }
    if (Number(t.downPaymentBps) < rec.downPaymentBps) loose.push(`${sym} down payment ${pct(t.downPaymentBps)}, below the recorded ${pct(rec.downPaymentBps)}`);
    if (Number(t.protectionFeeBps) < rec.protectionFeeBps) loose.push(`${sym} protection fee ${pct(t.protectionFeeBps)}, below the recorded ${pct(rec.protectionFeeBps)}`);
    if (Number(t.reserveLimitBps) > rec.reserveLimitBps) loose.push(`${sym} reserve limit ${pct(t.reserveLimitBps)}, above the recorded ${pct(rec.reserveLimitBps)}`);
    if (t.maxPlanValue > BigInt(rec.maxPlanValue)) loose.push(`${sym} largest plan ${money(t.maxPlanValue)}, above the recorded ${money(BigInt(rec.maxPlanValue))}`);
    if (t.openPlanCap > BigInt(rec.openPlanCap)) loose.push(`${sym} cap on open plans ${money(t.openPlanCap)}, above the recorded ${money(BigInt(rec.openPlanCap))}`);
  }
  const recorded = assets.map((s) => r.tokens[s]);
  for (const a of await settings.assetsEverListed()) {
    if (recorded.some((x) => same(x, a))) continue;
    if ((await settings.assetTerms(a)).listed) loose.push(`${a} is listed but is not in the record`);
  }
  add("P4", loose.length === 0, "Asset terms not loosened from the record; no asset listed outside it",
    loose.length ? loose.join("; ")
      : assets.map((s) => `${s}: ${pct(live[s].downPaymentBps)} down, ${pct(live[s].protectionFeeBps)} fee, ${pct(live[s].reserveLimitBps)} reserve limit, largest ${money(live[s].maxPlanValue)}, cap ${money(live[s].openPlanCap)}`).join("; "));

  // P5. The reserve.
  const res = [];
  const cap = await reserve.drawCapBps(), share = await reserve.maxDrawShareBps();
  if (r.drawCapBps !== undefined && BigInt(cap) !== BigInt(r.drawCapBps)) res.push(`draw cap ${pct(cap)}, recorded ${pct(r.drawCapBps)}`);
  if (share !== 10000n) res.push(`draw share ${pct(share)}: a plan's loss could be only partly paid while money is left (the Purchase Plan pays draws in order until empty)`);
  const held = await reserve.reserveOf(la);
  const required = await factory.reserveRequired();
  let largest = 0n, largestSym = "";
  for (const sym of assets) {
    const t = live[sym];
    if (!t || !t.listed) continue;
    const lim = (t.maxPlanValue * BigInt(t.reserveLimitBps)) / BPS;
    if (lim > largest) { largest = lim; largestSym = sym; }
  }
  if (held < largest) res.push(`the reserve holds ${money(held)}, less than one largest ${largestSym} plan's reserve limit (${money(largest)}): fund it before launch`);
  add("P5", res.length === 0, "Reserve: draw cap and share as recorded; funded for at least one largest plan",
    res.length ? res.join("; ")
      : `holds ${money(held)}; the last 7 days' plans need ${money(required)}; room for about ${money(held - required)} more of reserve limits this week`);

  // P6. Prices.
  const pr = r.prices || {};
  const priceProblems = [], readable = [], unreadable = [];
  for (const [sym, rec] of Object.entries(pr)) {
    const t = r.tokens[sym];
    const src = await router.tokenSource(t);
    if (src.fixedOne) priceProblems.push(`${sym} is counted as $1, recorded as priced from feed ${rec.feed}`);
    if (!same(src.usd.feed, rec.feed)) priceProblems.push(`${sym} is priced from feed ${src.usd.feed}, recorded ${rec.feed}`);
    if (Number(src.usd.maxAge) !== Number(rec.maxAge)) priceProblems.push(`${sym} feed age limit ${src.usd.maxAge}s, recorded ${rec.maxAge}s`);
    const wantCheck = rec.checkToken ? r.tokens[rec.checkToken] : ethers.ZeroAddress;
    if (!same(src.checkToken, wantCheck)) priceProblems.push(`${sym} is checked against ${src.checkToken}, recorded ${rec.checkToken || "none"}`);
    if (Number(src.checkGapBps) > Number(rec.checkGapBps)) priceProblems.push(`${sym} check gap ${pct(src.checkGapBps)} is wider than the recorded ${pct(rec.checkGapBps)}`);
    if (src.stockToken) priceProblems.push(`${sym} has Stock Token rules on: Stock Tokens are excluded from the Purchase Plan`);
    // One unit of the loan currency into each token: reads both prices at once.
    const [ok] = await router.quote(la, sym === r.loanAsset ? r.tokens[assets[0]] : t, 10n ** BigInt(laDec));
    (ok ? readable : unreadable).push(sym);
  }
  if (unreadable.length) priceProblems.push(`${unreadable.join(", ")} cannot be priced now: new plans in it are refused and sales wait (a feed stale, the market check failing, or the pool's history or depth failing)`);
  add("P6", priceProblems.length === 0, "Prices from the recorded feeds and checks; all readable now",
    priceProblems.length ? priceProblems.join("; ") : `readable: ${readable.join(", ")}`);

  // The listing standard, per listed asset.
  const window = Number(await registry.twapWindow());
  const blockSecs = await secondsPerBlock(provider);
  const quoter = r.uniswap && r.uniswap.quoterV2 ? at(r.uniswap.quoterV2, QUOTER_ABI) : null;
  for (const sym of assets) {
    const t = live[sym];
    if (!t || !t.listed) continue;
    const token = r.tokens[sym];
    const rec = pr[sym] || {};

    // L3. The feed.
    const f = [];
    if (!(Number(rec.maxAge) <= MAX_FEED_AGE)) f.push(`its age limit is ${rec.maxAge}s, over 24 hours`);
    const feed = at(rec.feed, FEED_ABI);
    const desc = await feed.description().catch(() => null);
    if (desc !== null && rec.description && desc !== rec.description) f.push(`the feed calls itself "${desc}", the record "${rec.description}"`);
    const round = await feed.latestRoundData().catch(() => null);
    const age = round ? now - Number(round[3]) : null;
    if (age === null) f.push("its latest price cannot be read");
    else if (age > Number(rec.maxAge)) f.push(`its latest update is ${age}s old, older than its ${rec.maxAge}s limit`);
    add(`L3 ${sym}`, f.length === 0, `${sym} listing standard 3: price feed`,
      f.length ? f.join("; ")
        : `${rec.description || desc} ${rec.feed}, age limit ${rec.maxAge}s, updated ${age}s ago. Confirm the address against Chainlink's list: check-official-addresses.js`);

    // L4. Exit depth.
    const x = [];
    const poolRec = (r.uniswap && r.uniswap.pools && r.uniswap.pools[sym]) || {};
    const fee = Number(await registry.poolFeeTier(token, la));
    if (fee === 0) x.push("no pool is approved");
    else if (poolRec.fee && fee !== Number(poolRec.fee)) x.push(`the approved pool is at fee ${fee}, recorded ${poolRec.fee}`);
    let detail = "";
    if (fee !== 0) {
      const h = await checkPoolHistory(registry, token, la, fee, runner);
      if (poolRec.pool && !same(h.pool, poolRec.pool)) x.push(`the approved pool is ${h.pool}, recorded ${poolRec.pool}`);
      if (!h.ok) x.push(h.reason);
      const covers = h.cardinality * blockSecs;
      if (covers < window) x.push(`its ${h.cardinality} history slots cover ${Math.floor(covers)}s at ${blockSecs.toFixed(2)}s a block, less than the ${window}s window (block-time rule)`);
      const oldest = await oldestObservationAge(at(h.pool, POOL_OBS_ABI), now);
      if (oldest < window) x.push(`its oldest recorded price is ${oldest}s old, short of the ${window}s window: the history is not live yet`);
      const min = await registry.minPoolLiquidity(token, la);
      if (min === 0n) x.push("no minimum depth is set for the pair");
      else if (h.liquidity < min) x.push(`it holds liquidity ${h.liquidity}, below the pair's minimum ${min}`);

      const value = t.maxPlanValue * EXIT_MULTIPLE;
      const [okIn, amountIn] = await router.quote(la, token, value);
      if (!okIn) x.push("the exit cost cannot be measured: the price cannot be read now");
      else if (!quoter) x.push("the exit cost cannot be measured: no QuoterV2 address in the record (deployed-addresses.json -> purchasePlan.uniswap.quoterV2)");
      else {
        let out = null;
        try {
          [out] = await quoter.quoteExactInputSingle.staticCall({ tokenIn: token, tokenOut: la, amountIn, fee, sqrtPriceLimitX96: 0 });
        } catch (e) { x.push(`the exit cost could not be measured (${String(e.shortMessage || e.message).slice(0, 120)})`); }
        if (out !== null) {
          const costBps = out >= value ? 0n : ((value - out) * BPS) / value;
          detail = `selling ${EXIT_MULTIPLE}x the largest plan (${money(value)}) returns ${money(out)}: cost ${pct(costBps)}`;
          if (costBps > EXIT_MAX_COST_BPS) x.push(`${detail}, over the 2% limit. Lower the largest plan (instant), or deepen the pool`);
        }
      }
      if (!x.length) detail = `pool ${h.pool} at ${fee / 10000}%: ${h.cardinality} history slots (${Math.floor(covers)}s at ${blockSecs.toFixed(2)}s a block), oldest price ${oldest}s ago; ${detail}`;
    }
    add(`L4 ${sym}`, x.length === 0, `${sym} listing standard 4: exit depth`, x.length ? x.join("; ") : detail);

    // L5. A second route.
    const approved = [];
    for (const a of r.aggregators || []) {
      const [ok] = await exec.aggregator(a.target);
      if (ok) approved.push(a.name);
    }
    add(`L5 ${sym}`, approved.length > 0, `${sym} listing standard 5: a second route`,
      approved.length ? `approved aggregator(s): ${approved.join(", ")}. Confirm each can trade ${sym} in the listing memo.`
        : "no recorded aggregator is approved: every purchase and sale depends on the one pool");

    // L9. Down payment.
    const down = Number(t.downPaymentBps);
    add(`L9 ${sym}`, down >= MIN_DOWN_BPS && down % DOWN_STEP_BPS === 0, `${sym} listing standard 9: down payment at least 15%, in steps of 5%`,
      `${pct(down)}${down < MIN_DOWN_BPS ? ": below the 15% minimum" : down % DOWN_STEP_BPS ? ": not a whole step of 5%" : ""}`);
  }

  const manual = assets.filter((s) => live[s] && live[s].listed).map((s) => ({ asset: s, items: MANUAL_ITEMS }));
  return { ok: checks.every((c) => c.ok), checks, manual };
}

/** Prints the checks (as check-carry-config.js does), then the items to confirm by hand. */
function reportPurchasePlan(result, log = console.log) {
  report(result, log);
  if (!result.manual || result.manual.length === 0) return;
  log("\nTO CONFIRM IN EACH ASSET'S LISTING MEMO (a script cannot measure these; not counted above):");
  for (const m of result.manual) {
    log(`  ${m.asset}:`);
    for (const i of m.items) log(`    [ ] ${i}`);
  }
}

async function main() {
  const hre = require("hardhat");
  const { ethers } = hre;
  const network = hre.network.name;
  const addressesPath = process.env.ADDRESSES_FILE || DEFAULT_ADDRESSES_PATH;
  const all = JSON.parse(fs.readFileSync(addressesPath, "utf8"));
  const record = all[network];
  if (!record || !record.purchasePlan) throw new Error(`No Purchase Plan deployment recorded for "${network}" in ${addressesPath}.`);
  console.log(`Purchase Plan configuration check — ${network} (read-only), ${new Date().toISOString()}`);
  console.log(`Record: ${path.basename(addressesPath)}`);
  console.log("NOT AUDITED: PurchasePlanVault, PurchasePlanFactory, PlanAssetSettings, PurchasePlanLens, PriceRouter, SwapExecutor.\n");
  const result = await checkPurchasePlanConfig({ ethers, runner: ethers.provider, record });
  reportPurchasePlan(result);
  let failed = !result.ok;
  const watcher = checkWatcherConfirmation({ network, envFile: envFileFor(network, path.join(__dirname, "..")) });
  if (watcher.required) {
    console.log("\n--- Launch requirement ---");
    report(watcher);
    failed = failed || !watcher.ok;
  }
  if (failed) process.exitCode = 1;
}

if (require.main === module) {
  main().catch((e) => { console.error(e.message || e); process.exitCode = 1; });
}

module.exports = { checkPurchasePlanConfig, reportPurchasePlan, MANUAL_ITEMS, EXIT_MULTIPLE, EXIT_MAX_COST_BPS };
