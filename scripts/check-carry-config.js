/**
 * Checks a live carry deployment against its approved settings (security
 * review S3). READ-ONLY: it sends nothing and needs no signing key.
 *
 * WHY THIS EXISTS. The carry tier is safe only while the operator keeps to a
 * few rules the contracts cannot enforce themselves:
 *   - only matched pairs are listed and approved (a cross pair such as
 *     wstETH/USDC would let a loan use the low-volatility tier against an
 *     asset that moves far more: test/MatchedPairCarry.test.js, check 4);
 *   - the tier settings are the ones the insurance model passed (12.5%
 *     minimum deposit since S6, 27 Nov 2026);
 *   - the protection reserve is at least twice the largest open loan (one
 *     draw takes at most 5% of the reserve);
 *   - total open carry on any one token is at most 10 times the reserve
 *     (decision 27 Nov 2026): one depeg hits every carry loan on that token at
 *     once, and each payout shrinks the reserve for the next.
 *
 * WHAT IT CANNOT DO. The audited contracts have no limit on total open loans,
 * so nothing on-chain stops the 10x limit being passed. This script detects
 * it; the operator acts. Immediate levers (no timelock): stop publishing
 * lender offers, or lower the matched-pair tier's exposure cap, which stops
 * new purchases at once.
 *
 * Reads the network's record in deployed-addresses.json (written by
 * deploy-ethereum-carry.js) and the approved list in carry-pairs.json.
 * Ends with exit code 1 if any check fails, so a scheduled run can alert.
 *
 * THE ROUTED PRODUCT (security follow-up to the aggregator build, 28 Nov
 * 2026). When the record holds a routed deployment (written by
 * deploy-routed.js under "routed"), checks 1 to 5 run on it too, with its own
 * registry, reserve and loans, and these are added:
 *   R1  Separation: its registry, reserve and factory are not the carry
 *       product's; its reserve is wired to its own factory; the identity
 *       registry is the shared one.
 *   R2  Wiring: the template's price router and swap executor are the
 *       recorded ones; the executor and router read the routed registry; the
 *       executor takes calls only from vaults registered with the routed
 *       reserve; and every routed loan is registered with the routed reserve
 *       and not with the carry reserve (so it can never draw on it).
 *   R3  Aggregators: each recorded aggregator is approved with exactly the
 *       recorded spender and functions. (The contract cannot list every
 *       approved aggregator; one added outside the record is caught by the
 *       watcher, which raises 🚨 on every approval.)
 *   R4  Prices: the price sources are the recorded feeds, with the recorded
 *       0.5% gap; the size cap is not above the recorded one; and the
 *       held token can be priced now (if not, purchases and settlement wait).
 *
 * THE DOLLAR LAYOUT (Robinhood Chain, 29 Nov 2026: USDG loans, WETH and
 * Stock Tokens held). Checks 1-5 are about matched-pair carry and do not
 * apply; instead:
 *   D1  Listed assets are exactly the recorded tokens.
 *   D2  Each holding's approved pool is the recorded one, at the recorded
 *       fee, with enough history and depth.
 *   D3  Tier settings as approved, the calibration rule, and every token in
 *       its recorded tier (Standard).
 *   D4  Outage detection as recorded (ON on Robinhood Chain).
 * then R1-R3 as above, and
 *   R4  Each token's price source exactly as recorded (feed, age limit,
 *       market check, Stock Token rules); no gap wider and no size cap
 *       raised or removed.
 *   R5  Prices readable now. USDG or WETH unreadable fails (no purchase or
 *       cash settlement anywhere); a Stock Token unreadable is reported
 *       (normal while its market is closed) but does not fail.
 * The routed reserve's size for this layout is not yet decided, so there is
 * no reserve check for it yet.
 *
 * READINESS ITEM 28 (decision 29 Nov 2026). On a production network the check
 * passes only if the operator types, for that run, that the timelock watcher
 * runs on an always-on server and not only on Jamie's PC:
 *   $env:CONFIRM_WATCHER="WATCHER ALWAYS-ON CONFIRMED"
 * It must be typed exactly, capitals included, and is refused if stored in the
 * network's environment file. The script cannot see the server, so this is a
 * forced stop at launch, not proof: what "always-on" means is set out in
 * MAINNET-READINESS.md item 28. A scheduled run must set it too, or it fails.
 *
 * Usage:
 *   npx hardhat run scripts/check-carry-config.js --network mainnet
 *   npx hardhat run scripts/check-carry-config.js --network sepolia
 *   PRODUCT=carry | routed | all   (default: everything recorded)
 * Other files (PowerShell: set with $env:NAME = "value" before the command):
 *   ADDRESSES_FILE=path\to\deployed-addresses.json  PAIRS_FILE=path\to\carry-pairs.json
 */

const fs = require("fs");
const path = require("path");
const { TIERS } = require("./deploy-ethereum-carry");
const { calibrationProblem, isProduction } = require("./lib/production-guards");
const { envFileFor } = require("./lib/production-env");
const { checkPoolHistory } = require("./lib/pool-history");

const DEFAULT_ADDRESSES_PATH = path.join(__dirname, "..", "deployed-addresses.json");
const DEFAULT_PAIRS_PATH = path.join(__dirname, "..", "carry-pairs.json");

// Minimal read-only interfaces: no signer is ever needed.
const REGISTRY_ABI = [
  "function getWhitelistedAssets() view returns (address[])",
  "function poolFeeTier(address, address) view returns (uint24)",
  "function minPoolLiquidity(address, address) view returns (uint128)",
  "function tierOf(address) view returns (uint8)",
  "function tierConfig(uint8) view returns (uint256 assumedVolBps, uint256 minDepositBps, uint256 maxTermSeconds, uint256 maxExposureBps, uint256 insurancePremiumBps)",
  "function uniswapFactory() view returns (address)",
  "function twapWindow() view returns (uint256)",
  "function outageGapThreshold() view returns (uint256)",
];
const RESERVE_ABI = ["function reserveOf(address) view returns (uint256)"];
const FACTORY_ABI = [
  "function totalVaults() view returns (uint256)",
  "function allVaults(uint256) view returns (address)",
];
const VAULT_ABI = [
  "function asset() view returns (address)",
  "function principal() view returns (uint256)",
  "function isSettled() view returns (bool)",
  "function isHeld(address) view returns (bool)",
];
const TIER_NAMES = ["Blue chip slot (matched pair)", "Standard", "Speculative"];

const same = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();

function loadPairs(file) {
  const c = JSON.parse(fs.readFileSync(file, "utf8"));
  if (!c.limits || !Array.isArray(c.pairs) || c.pairs.length === 0) {
    throw new Error(`${file} needs "limits" and at least one entry in "pairs".`);
  }
  for (const k of ["reserveToLargestLoan", "openCarryToReserve"]) {
    if (!(Number(c.limits[k]) > 0)) throw new Error(`${file}: limits.${k} must be a positive number.`);
  }
  return c;
}

/**
 * Runs every check. Returns { ok, checks: [{ id, ok, title, detail }], exposure }.
 * `runner` is a provider (or signer); only view calls are made.
 */
async function checkCarryConfig({ ethers, runner, record, pairsConfig }) {
  const checks = [];
  const add = (id, ok, title, detail) => checks.push({ id, ok, title, detail });
  const fmt = (x) => Number(ethers.formatEther(x)).toLocaleString("en-AU", { maximumFractionDigits: 2 });

  const tokens = record.tokens || {};
  const addr = (name) => {
    if (!tokens[name]) throw new Error(`The deployment record has no address for token "${name}" (tokens: ${Object.keys(tokens).join(", ")}).`);
    return tokens[name];
  };
  const registry = new ethers.Contract(record.assetRegistry, REGISTRY_ABI, runner);
  const reserve = new ethers.Contract(record.insurancePool, RESERVE_ABI, runner);
  const factory = new ethers.Contract(record.vaultFactory, FACTORY_ABI, runner);
  const { limits, pairs } = pairsConfig;

  // 1. Listed assets: exactly the tokens in the approved pairs.
  const approvedTokens = [...new Set(pairs.flatMap((p) => [p.loanToken, p.heldToken]))];
  const listed = await registry.getWhitelistedAssets();
  const extra = listed.filter((a) => !approvedTokens.some((n) => same(addr(n), a)));
  const missing = approvedTokens.filter((n) => !listed.some((a) => same(a, addr(n))));
  add("1", extra.length === 0 && missing.length === 0, "Listed assets are exactly the approved pairs' tokens",
    extra.length ? `NOT APPROVED but listed: ${extra.join(", ")}. A listed token outside a matched pair can make the carry tier unsafe; remove it (immediate).`
      : missing.length ? `approved but not listed: ${missing.join(", ")}`
        : `${approvedTokens.join(", ")}`);

  // 2. Each pair: approved pool at the expected fee, history long enough, depth above the minimum.
  for (const p of pairs) {
    const loan = addr(p.loanToken), held = addr(p.heldToken);
    const label = `${p.heldToken}/${p.loanToken}`;
    const fee = Number(await registry.poolFeeTier(held, loan));
    if (fee !== Number(p.fee)) {
      add(`2 ${label}`, false, `${label}: approved pool`, fee === 0
        ? `no pool approved (expected fee tier ${p.fee})`
        : `approved fee tier is ${fee}, expected ${p.fee}`);
      continue;
    }
    const h = await checkPoolHistory(registry, held, loan, fee, runner);
    // The deployment record names the pool for the pair it was deployed with (wstETH/WETH).
    const isRecordedPair = same(addr(p.heldToken), tokens.wstETH || "") && same(addr(p.loanToken), tokens.WETH || "");
    const expectedPool = isRecordedPair && record.uniswap ? record.uniswap.pool : null;
    const poolMatches = !expectedPool || same(expectedPool, h.pool);
    const min = await registry.minPoolLiquidity(held, loan);
    const depthOk = min > 0n && h.liquidity !== undefined && h.liquidity >= min;
    const ok = h.ok && poolMatches && depthOk;
    add(`2 ${label}`, ok, `${label}: approved pool ${h.pool} (fee ${fee})`,
      !poolMatches ? `pool differs from the deployment record (${expectedPool})`
        : !h.ok ? h.reason
          : !depthOk ? (min === 0n ? "no minimum pool depth set (audit M-01)" : `in-range liquidity ${h.liquidity} is below the minimum ${min}`)
            : `history ${h.cardinality} slots for a ${h.window}s window; liquidity ${h.liquidity} (minimum ${min})`);
  }

  // 3. Tier settings: the matched-pair slot as approved; both tokens in it; calibration rule (M-07).
  const live = [];
  for (let slot = 0; slot < 3; slot++) {
    const c = await registry.tierConfig(slot);
    live.push([c.assumedVolBps, c.minDepositBps, c.maxTermSeconds, c.maxExposureBps, c.insurancePremiumBps].map(Number));
  }
  const tierProblems = [];
  TIERS.forEach((t, slot) => {
    if (live[slot].join(",") !== t.cfg.join(",")) {
      tierProblems.push(`${TIER_NAMES[slot]} is [${live[slot].join(", ")}], approved [${t.cfg.join(", ")}]`);
    }
  });
  for (const p of pairs) {
    for (const n of [p.loanToken, p.heldToken]) {
      const slot = Number(await registry.tierOf(addr(n)));
      if (slot !== Number(p.matchedPairTierSlot)) tierProblems.push(`${n} is in tier slot ${slot}, expected ${p.matchedPairTierSlot}`);
    }
  }
  const cal = calibrationProblem(live.map((c, slot) => ({ name: TIER_NAMES[slot], assumedVolBps: c[0], maxExposureBps: c[3] })));
  if (cal) tierProblems.push(cal);
  add("3", tierProblems.length === 0, "Tier settings as approved (12.5% minimum deposit) and calibration rule",
    tierProblems.length ? tierProblems.join("; ")
      : `matched-pair slot [${live[0].join(", ")}]: ${live[0][0] / 100}% volatility, ${live[0][1] / 100}% minimum deposit, ` +
        `${live[0][2] / 86400} days, ${live[0][3] / 100}% cap, ${live[0][4] / 100}% premium`);

  // Open loans: every vault not yet settled or cancelled. A loan that has not bought yet still counts,
  // because it may buy at any time.
  const loanTokens = [...new Set(pairs.map((p) => p.loanToken))];
  const open = Object.fromEntries(loanTokens.map((n) => [n, []]));
  const n = Number(await factory.totalVaults());
  for (let i = 0; i < n; i++) {
    const v = new ethers.Contract(await factory.allVaults(i), VAULT_ABI, runner);
    if (await v.isSettled()) continue;
    const asset = await v.asset();
    const loanName = loanTokens.find((ln) => same(addr(ln), asset));
    if (!loanName) continue;
    const held = [];
    for (const p of pairs.filter((q) => q.loanToken === loanName)) {
      if (await v.isHeld(addr(p.heldToken))) held.push(p.heldToken);
    }
    open[loanName].push({ vault: await v.getAddress(), principal: await v.principal(), held });
  }

  // 4. Reserve against the largest open loan, per loan token.
  const exposure = [];
  for (const ln of loanTokens) {
    const r = await reserve.reserveOf(addr(ln));
    const largest = open[ln].reduce((m, x) => (x.principal > m ? x.principal : m), 0n);
    const need = (largest * BigInt(Math.round(limits.reserveToLargestLoan * 100))) / 100n;
    add(`4 ${ln}`, r >= need, `Reserve at least ${limits.reserveToLargestLoan}x the largest open ${ln} loan`,
      `reserve ${fmt(r)} ${ln}; largest open loan ${fmt(largest)} (${open[ln].length} open)` +
      (r >= need ? "" : `; needs ${fmt(need)}. Fund the reserve, or stop new offers until loans settle.`));

    // 5. Total open carry per held token, against the reserve.
    const cap = (r * BigInt(Math.round(limits.openCarryToReserve * 100))) / 100n;
    for (const p of pairs.filter((q) => q.loanToken === ln)) {
      // A vault holding this token counts; so does a vault holding nothing yet (it could buy it).
      const total = open[ln]
        .filter((x) => x.held.includes(p.heldToken) || x.held.length === 0)
        .reduce((s, x) => s + x.principal, 0n);
      const headroom = cap > total ? cap - total : 0n;
      exposure.push({ token: p.heldToken, loanToken: ln, open: total, limit: cap, headroom, reserve: r });
      add(`5 ${p.heldToken}`, total <= cap,
        `Open ${p.heldToken} carry at most ${limits.openCarryToReserve}x the reserve`,
        `open ${fmt(total)} ${ln} of a ${fmt(cap)} limit; headroom ${fmt(headroom)} ${ln}` +
        (total <= cap ? "" : `. OVER THE LIMIT by ${fmt(total - cap)}: stop new offers now, or lower the matched-pair tier's exposure cap (immediate), until loans settle or the reserve grows.`));
    }
  }

  return { ok: checks.every((c) => c.ok), checks, exposure };
}

const ROUTED_FACTORY_ABI = [
  "function kycRegistry() view returns (address)",
  "function assetRegistry() view returns (address)",
  "function insurancePool() view returns (address)",
  "function vaultImplementation() view returns (address)",
  "function totalVaults() view returns (uint256)",
  "function allVaults(uint256) view returns (address)",
];
const TEMPLATE_ABI = ["function PRICE_ROUTER() view returns (address)", "function SWAP_EXECUTOR() view returns (address)"];
const EXECUTOR_ABI = [
  "function registry() view returns (address)",
  "function vaults() view returns (address)",
  "function aggregator(address) view returns (bool approved, address spender, bytes4[] functions)",
];
const ROUTER_ABI = [
  "function registry() view returns (address)",
  "function maxPositionUsd(address) view returns (uint256)",
  "function quote(address, address, uint256) view returns (bool ok, uint256 out)",
  "function tokenSource(address) view returns (tuple(bool fixedOne, tuple(address feed, uint32 maxAge, int192 minAnswer, int192 maxAnswer) usd, address checkToken, uint16 checkGapBps, bool stockToken))",
  "function pairSource(address, address) view returns (bool set, tuple(tuple(address feed, uint32 maxAge, int192 minAnswer, int192 maxAnswer) check, address rate, bytes4 rateSelector, uint16 gapBps) s)",
];
const POOL_ABI = [
  "function vaultFactory() view returns (address)",
  "function isRegisteredVault(address) view returns (bool)",
];

/** Dollar layout: D1-D4 on the routed deployment's own registry. */
async function checkDollarListing({ ethers, runner, r }) {
  const checks = [];
  const add = (id, ok, title, detail) => checks.push({ id, ok, title, detail });
  const registry = new ethers.Contract(r.assetRegistry, REGISTRY_ABI, runner);
  const tokens = r.tokens || {};
  const la = r.loanAsset;

  const listed = await registry.getWhitelistedAssets();
  const extra = listed.filter((a) => !Object.values(tokens).some((t) => same(t, a)));
  const missing = Object.keys(tokens).filter((n) => !listed.some((a) => same(a, tokens[n])));
  add("D1", extra.length === 0 && missing.length === 0, "Listed assets are exactly the recorded tokens",
    extra.length ? `NOT RECORDED but listed: ${extra.join(", ")}. Remove it (immediate) and investigate.`
      : missing.length ? `recorded but not listed: ${missing.join(", ")}` : Object.keys(tokens).join(", "));

  for (const [sym, p] of Object.entries((r.uniswap && r.uniswap.pools) || {})) {
    const label = `${sym}/${la}`;
    const fee = Number(await registry.poolFeeTier(tokens[sym], tokens[la]));
    if (fee !== Number(p.fee)) {
      add(`D2 ${sym}`, false, `${label}: approved pool`, fee === 0 ? `no pool approved (recorded fee tier ${p.fee}): ${sym} cannot be bought or priced`
        : `approved fee tier is ${fee}, recorded ${p.fee}`);
      continue;
    }
    const h = await checkPoolHistory(registry, tokens[sym], tokens[la], fee, runner);
    const min = await registry.minPoolLiquidity(tokens[sym], tokens[la]);
    const depthOk = min > 0n && h.liquidity !== undefined && h.liquidity >= min;
    const poolOk = same(h.pool, p.pool);
    add(`D2 ${sym}`, h.ok && depthOk && poolOk, `${label}: approved pool ${h.pool} (fee ${fee})`,
      !poolOk ? `pool differs from the record (${p.pool})` : !h.ok ? h.reason
        : !depthOk ? (min === 0n ? "no minimum pool depth set (audit M-01)" : `in-range liquidity ${h.liquidity} is below the minimum ${min}`)
          : `history ${h.cardinality} slots for a ${h.window}s window; liquidity ${h.liquidity} (minimum ${min})`);
  }

  const live = [];
  for (let slot = 0; slot < 3; slot++) {
    const c = await registry.tierConfig(slot);
    live.push([c.assumedVolBps, c.minDepositBps, c.maxTermSeconds, c.maxExposureBps, c.insurancePremiumBps].map(Number));
  }
  const tierProblems = [];
  TIERS.forEach((t, slot) => {
    if (live[slot].join(",") !== t.cfg.join(",")) tierProblems.push(`${TIER_NAMES[slot]} is [${live[slot].join(", ")}], approved [${t.cfg.join(", ")}]`);
  });
  for (const [sym, tier] of Object.entries(r.tiers || {})) {
    const slot = Number(await registry.tierOf(tokens[sym]));
    if (slot !== Number(tier)) tierProblems.push(`${sym} is in tier slot ${slot} (${TIER_NAMES[slot]}), recorded ${tier}`);
  }
  const cal = calibrationProblem(live.map((c, slot) => ({ name: TIER_NAMES[slot], assumedVolBps: c[0], maxExposureBps: c[3] })));
  if (cal) tierProblems.push(cal);
  add("D3", tierProblems.length === 0, "Tier settings as approved, calibration rule, every token in its recorded tier",
    tierProblems.length ? tierProblems.join("; ")
      : `Standard [${live[1].join(", ")}]: ${Object.keys(r.tiers || {}).join(", ")} in ${[...new Set(Object.values(r.tiers || {}))].map((t) => TIER_NAMES[t]).join(", ")}`);

  const gap = await registry.outageGapThreshold();
  const on = gap > 0n;
  add("D4", on === !!r.outageDetection, "Outage detection as recorded",
    on === !!r.outageDetection ? (on ? `ON (gap ${Number(gap) / 60} minutes): the heartbeat bot must be running` : "OFF")
      : on ? "ON, but the record says OFF" : "OFF, but this chain needs it ON (single block producer): a sequencer outage could silently use up a grace window");
  return checks;
}

/**
 * The routed product: checks 1-5 on its own deployment, then R1-R4.
 * `record` is the network's whole entry; its routed deployment is record.routed.
 */
async function checkRoutedConfig({ ethers, runner, record, pairsConfig }) {
  const r = record.routed;
  if (!r) throw new Error("No routed deployment is recorded for this network (deployed-addresses.json -> routed).");
  const dollar = r.layout === "dollar";
  const base = dollar ? { checks: await checkDollarListing({ ethers, runner, r }), exposure: [] }
    : await checkCarryConfig({ ethers, runner, record: r, pairsConfig });
  const checks = base.checks;
  const add = (id, ok, title, detail) => checks.push({ id, ok, title, detail });
  const at = (a, abi) => new ethers.Contract(a, abi, runner);

  // R1. Separation from the carry product.
  const factory = at(r.vaultFactory, ROUTED_FACTORY_ABI);
  const reserve = at(r.insurancePool, POOL_ABI);
  const sep = [];
  for (const [what, key] of [["asset registry", "assetRegistry"], ["protection reserve", "insurancePool"], ["vault factory", "vaultFactory"]]) {
    if (record[key] && same(record[key], r[key])) sep.push(`the routed ${what} IS the carry ${what} (${r[key]})`);
  }
  if (!same(await factory.assetRegistry(), r.assetRegistry)) sep.push(`the routed factory reads registry ${await factory.assetRegistry()}, not ${r.assetRegistry}`);
  if (!same(await factory.insurancePool(), r.insurancePool)) sep.push(`the routed factory pays into reserve ${await factory.insurancePool()}, not ${r.insurancePool}`);
  if (!same(await reserve.vaultFactory(), r.vaultFactory)) sep.push(`the routed reserve is wired to factory ${await reserve.vaultFactory()}, not the routed factory`);
  const kyc = await factory.kycRegistry();
  if (!same(kyc, r.kycRegistry)) sep.push(`the routed factory checks identity at ${kyc}, the record says ${r.kycRegistry}`);
  if (r.kycShared && record.kycRegistry && !same(kyc, record.kycRegistry)) sep.push(`the identity registry should be shared with carry (${record.kycRegistry}) but is ${kyc}`);
  add("R1", sep.length === 0, "Routed registry, reserve and factory are separate from carry; identity registry shared",
    sep.length ? sep.join("; ") + ". A routed loss could reach the carry product's reserve or settings: stop and investigate."
      : `registry ${r.assetRegistry}, reserve ${r.insurancePool} (wired to factory ${r.vaultFactory}); identity ${kyc}${r.kycShared ? " (shared)" : ""}`);

  // R2. Wiring of the unaudited contracts, and every routed loan's reserve.
  const wiring = [];
  const template = at(await factory.vaultImplementation(), TEMPLATE_ABI);
  if (!same(await factory.vaultImplementation(), r.vaultImplementation)) wiring.push(`the factory clones ${await factory.vaultImplementation()}, not the recorded template ${r.vaultImplementation}`);
  if (!same(await template.PRICE_ROUTER(), r.priceRouter)) wiring.push(`the template prices through ${await template.PRICE_ROUTER()}, not ${r.priceRouter}`);
  if (!same(await template.SWAP_EXECUTOR(), r.swapExecutor)) wiring.push(`the template trades through ${await template.SWAP_EXECUTOR()}, not ${r.swapExecutor}`);
  const exec = at(r.swapExecutor, EXECUTOR_ABI), router = at(r.priceRouter, ROUTER_ABI);
  if (!same(await exec.registry(), r.assetRegistry)) wiring.push(`the swap executor reads registry ${await exec.registry()}`);
  if (!same(await exec.vaults(), r.insurancePool)) wiring.push(`the swap executor accepts vaults listed by ${await exec.vaults()}, not the routed reserve`);
  if (!same(await router.registry(), r.assetRegistry)) wiring.push(`the price router reads registry ${await router.registry()}`);
  const carryReserve = record.insurancePool ? at(record.insurancePool, POOL_ABI) : null;
  const n = Number(await factory.totalVaults());
  for (let i = 0; i < n; i++) {
    const v = await factory.allVaults(i);
    if (!(await reserve.isRegisteredVault(v))) wiring.push(`routed loan ${v} is not registered with the routed reserve`);
    if (carryReserve && !same(record.insurancePool, r.insurancePool) && (await carryReserve.isRegisteredVault(v))) wiring.push(`routed loan ${v} is registered with the CARRY reserve`);
  }
  add("R2", wiring.length === 0, "Routed contracts wired to each other only; every routed loan on the routed reserve",
    wiring.length ? wiring.join("; ") : `template ${r.vaultImplementation}: price router ${r.priceRouter}, swap executor ${r.swapExecutor}; ${n} routed loan(s), all on the routed reserve`);

  // R3. Approved aggregators, exactly as recorded.
  const aggProblems = [], aggOk = [];
  for (const a of r.aggregators || []) {
    const [approved, spender, fns] = await exec.aggregator(a.target);
    const want = [...a.functions].map((f) => f.toLowerCase()).sort().join(",");
    const got = [...fns].map((f) => f.toLowerCase()).sort().join(",");
    if (!approved) aggProblems.push(`${a.name} (${a.target}) is not approved: routed trades use the fallback pool only`);
    else if (!same(spender, a.spender) || want !== got) aggProblems.push(`${a.name} is approved with spender ${spender} and functions ${got}, recorded ${a.spender} and ${want}`);
    else aggOk.push(`${a.name} ${a.target} (${got})`);
  }
  add("R3", aggProblems.length === 0, "Recorded aggregators approved exactly as recorded",
    (aggProblems.length ? aggProblems.join("; ") : aggOk.join("; ") || "none recorded") +
    ". Any aggregator added outside the record raises 🚨 in the watcher.");

  if (dollar) {
    checkDollarPrices({ ethers, r, router, add, results: await readDollarPrices({ r, router }) });
    return { ok: checks.every((c) => c.ok), checks, exposure: base.exposure };
  }

  // R4. Price sources, size cap, and a readable price now.
  const pr = r.prices || {};
  const priceProblems = [];
  const W = r.tokens.WETH, T = r.tokens.wstETH;
  const ts = await router.tokenSource(W);
  if (pr.wethUsd && !same(ts.usd.feed, pr.wethUsd.feed)) priceProblems.push(`WETH is priced from feed ${ts.usd.feed}, recorded ${pr.wethUsd.feed}`);
  if (pr.wethUsd && Number(ts.usd.maxAge) !== Number(pr.wethUsd.maxAge)) priceProblems.push(`WETH feed age limit ${ts.usd.maxAge}s, recorded ${pr.wethUsd.maxAge}s`);
  const [set, ps] = await router.pairSource(T, W);
  if (!set) priceProblems.push("no wstETH/WETH pair source set");
  else {
    if (pr.pairCheck && !same(ps.check.feed, pr.pairCheck.feed)) priceProblems.push(`wstETH/WETH is checked against feed ${ps.check.feed}, recorded ${pr.pairCheck.feed}`);
    if (pr.pairCheck && Number(ps.check.maxAge) !== Number(pr.pairCheck.maxAge)) priceProblems.push(`check feed age limit ${ps.check.maxAge}s, recorded ${pr.pairCheck.maxAge}s`);
    if (pr.rateSource && !same(ps.rate, pr.rateSource)) priceProblems.push(`rate read from ${ps.rate}, recorded ${pr.rateSource}`);
    if (pr.pairGapBps !== undefined && Number(ps.gapBps) > Number(pr.pairGapBps)) priceProblems.push(`gap ${Number(ps.gapBps) / 100}% is wider than the recorded ${Number(pr.pairGapBps) / 100}%`);
  }
  const cap = await router.maxPositionUsd(T);
  if (pr.maxPositionUsd !== undefined && (cap === 0n || cap > BigInt(pr.maxPositionUsd))) {
    priceProblems.push(cap === 0n ? "the wstETH size cap has been removed" : `the wstETH size cap is $${ethers.formatEther(cap)}, above the recorded $${ethers.formatEther(BigInt(pr.maxPositionUsd))}`);
  }
  const [ok, out] = await router.quote(T, W, 10n ** 18n);
  if (!ok) priceProblems.push("wstETH cannot be priced right now (a feed stale, the pool and feed apart, or the pool's history or depth failing): routed purchases are refused and settlement waits until it is readable");
  add("R4", priceProblems.length === 0, "Routed price sources as recorded; size cap not raised; price readable now",
    priceProblems.length ? priceProblems.join("; ")
      : `1 wstETH = ${Number(ethers.formatEther(out)).toFixed(6)} WETH; gap ${Number(ps.gapBps) / 100}%; size cap $${Number(ethers.formatEther(cap)).toLocaleString("en-AU")}`);

  return { ok: checks.every((c) => c.ok), checks, exposure: base.exposure };
}

/** Dollar layout: reads each recorded token's live source, cap and current price. */
async function readDollarPrices({ r, router }) {
  const out = {};
  const la = r.tokens[r.loanAsset];
  for (const sym of Object.keys(r.prices || {})) {
    const t = r.tokens[sym];
    const src = await router.tokenSource(t);
    const cap = await router.maxPositionUsd(t);
    const [ok, value] = sym === r.loanAsset ? await router.quote(t, r.tokens.WETH || t, 10n ** 6n) : await router.quote(t, la, 10n ** 18n);
    out[sym] = { src, cap, ok, value };
  }
  return out;
}

/** Dollar layout: R4 (sources and caps as recorded) and R5 (readable now). */
function checkDollarPrices({ ethers, r, add, results }) {
  const problems = [], notes = [];
  for (const [sym, rec] of Object.entries(r.prices || {})) {
    const { src, cap } = results[sym];
    if (src.fixedOne) problems.push(`${sym} is counted as $1, recorded as priced from feed ${rec.feed}`);
    if (!same(src.usd.feed, rec.feed)) problems.push(`${sym} is priced from feed ${src.usd.feed}, recorded ${rec.feed}`);
    if (Number(src.usd.maxAge) !== Number(rec.maxAge)) problems.push(`${sym} feed age limit ${src.usd.maxAge}s, recorded ${rec.maxAge}s`);
    const wantCheck = rec.checkToken ? r.tokens[rec.checkToken] : ethers.ZeroAddress;
    if (!same(src.checkToken, wantCheck)) problems.push(`${sym} is checked against ${src.checkToken}, recorded ${rec.checkToken || "none"}`);
    if (Number(src.checkGapBps) > Number(rec.checkGapBps)) problems.push(`${sym} check gap ${Number(src.checkGapBps) / 100}% is wider than the recorded ${rec.checkGapBps / 100}%`);
    if (src.stockToken !== !!rec.stockToken) problems.push(`${sym} Stock Token rules are ${src.stockToken ? "on" : "OFF"}, recorded ${rec.stockToken ? "on" : "off"}`);
    if (rec.maxPositionUsd !== null && rec.maxPositionUsd !== undefined) {
      const want = BigInt(rec.maxPositionUsd);
      if (cap === 0n) problems.push(`the ${sym} size cap has been removed`);
      else if (cap > want) problems.push(`the ${sym} size cap is $${ethers.formatEther(cap)}, above the recorded $${ethers.formatEther(want)}`);
      else notes.push(`${sym} cap $${Number(ethers.formatEther(cap)).toLocaleString("en-AU")}`);
    }
  }
  add("R4", problems.length === 0, "Routed price sources exactly as recorded; no gap widened, no size cap raised or removed",
    problems.length ? problems.join("; ") : `${Object.keys(r.prices || {}).join(", ")} from their own feeds; ${notes.join(", ")}`);

  const fails = [], closed = [], readable = [];
  for (const [sym, rec] of Object.entries(r.prices || {})) {
    const { ok } = results[sym];
    if (ok) readable.push(sym);
    else if (rec.stockToken) closed.push(sym);
    else fails.push(sym);
  }
  add("R5", fails.length === 0, "Prices readable now",
    (fails.length ? `${fails.join(", ")} cannot be priced: no purchase, and no cash settlement, until it can (a feed stale, the market check failing, or a pool's history or depth failing). ` : "") +
    `readable: ${readable.join(", ") || "none"}` +
    (closed.length ? `; not readable: ${closed.join(", ")} (normal while the US market is closed, the issuer has paused its oracle, or a multiplier change is due; investigate if the market is open)` : ""));
}

const WATCHER_PHRASE = "WATCHER ALWAYS-ON CONFIRMED";

/**
 * Readiness item 28: on a production network, CONFIRM_WATCHER must be typed
 * for this run as exactly WATCHER_PHRASE, and must not be stored in the
 * network's environment file. Returns a result in the same shape as the
 * other checks, so report() prints it.
 */
function checkWatcherConfirmation({ network, env = process.env, envFile }) {
  const check = (ok, detail) => ({ ok, checks: [{ id: "W1", ok, title: "Always-on timelock watcher confirmed (readiness item 28)", detail }] });
  if (!isProduction(network)) return { required: false, ...check(true, `${network} is not a production network: not required.`) };
  if (envFile && fs.existsSync(envFile)) {
    const parsed = require("dotenv").parse(fs.readFileSync(envFile));
    if (Object.prototype.hasOwnProperty.call(parsed, "CONFIRM_WATCHER")) {
      return { required: true, ...check(false, `CONFIRM_WATCHER is stored in ${path.basename(envFile)}. Remove it: it must be typed in the terminal for each run.`) };
    }
  }
  const typed = env.CONFIRM_WATCHER;
  if (!typed) {
    return { required: true, ...check(false, `Not confirmed. Only once the watcher runs on an always-on server (MAINNET-READINESS.md item 28), type for this run: $env:CONFIRM_WATCHER="${WATCHER_PHRASE}"`) };
  }
  if (typed !== WATCHER_PHRASE) {
    return { required: true, ...check(false, `CONFIRM_WATCHER is "${typed}". It must be exactly "${WATCHER_PHRASE}", capitals included.`) };
  }
  return { required: true, ...check(true, "Confirmed for this run by the operator. The script cannot see the server: this is the operator's word.") };
}

function report(result, log = console.log) {
  for (const c of result.checks) log(`${c.ok ? "PASS" : "FAIL"}  ${c.id.padEnd(10)} ${c.title}\n                 ${c.detail}`);
  log(result.ok ? "\nAll checks pass." : `\n${result.checks.filter((c) => !c.ok).length} check(s) FAILED.`);
}

async function main() {
  const hre = require("hardhat");
  const { ethers } = hre;
  const network = hre.network.name;
  const addressesPath = process.env.ADDRESSES_FILE || DEFAULT_ADDRESSES_PATH;
  const pairsPath = process.env.PAIRS_FILE || DEFAULT_PAIRS_PATH;
  const all = JSON.parse(fs.readFileSync(addressesPath, "utf8"));
  const record = all[network];
  if (!record) throw new Error(`No deployment recorded for "${network}" in ${addressesPath}.`);
  const product = process.env.PRODUCT || (record.routed ? "all" : "carry");
  if (!["carry", "routed", "all"].includes(product)) throw new Error(`PRODUCT must be carry, routed or all, not "${product}".`);
  const pairsConfig = loadPairs(pairsPath);
  console.log(`Configuration check — ${network} (read-only), ${new Date().toISOString()}`);
  console.log(`Record: ${path.basename(addressesPath)}; approved pairs: ${path.basename(pairsPath)}; product: ${product}`);
  let failed = false;
  if (product !== "routed") {
    if (!record.assetRegistry) throw new Error(`No carry deployment recorded for "${network}". Use PRODUCT=routed for the routed product alone.`);
    console.log("\n--- Carry product ---");
    const result = await checkCarryConfig({ ethers, runner: ethers.provider, record, pairsConfig });
    report(result);
    failed = failed || !result.ok;
  }
  if (product !== "carry") {
    console.log("\n--- Routed product (NOT AUDITED: RoutedVault, PriceRouter, SwapExecutor) ---");
    const result = await checkRoutedConfig({ ethers, runner: ethers.provider, record, pairsConfig });
    report(result);
    failed = failed || !result.ok;
  }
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

module.exports = { checkCarryConfig, checkRoutedConfig, checkDollarListing, checkWatcherConfirmation, WATCHER_PHRASE, loadPairs, report };
