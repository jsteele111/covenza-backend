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
 * Usage:
 *   npx hardhat run scripts/check-carry-config.js --network mainnet
 *   npx hardhat run scripts/check-carry-config.js --network sepolia
 * Other files (PowerShell: set with $env:NAME = "value" before the command):
 *   ADDRESSES_FILE=path\to\deployed-addresses.json  PAIRS_FILE=path\to\carry-pairs.json
 */

const fs = require("fs");
const path = require("path");
const { TIERS } = require("./deploy-ethereum-carry");
const { calibrationProblem } = require("./lib/production-guards");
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
  if (!record || !record.assetRegistry) throw new Error(`No carry deployment recorded for "${network}" in ${addressesPath}.`);
  console.log(`Carry configuration check — ${network} (read-only), ${new Date().toISOString()}`);
  console.log(`Record: ${path.basename(addressesPath)}; approved pairs: ${path.basename(pairsPath)}\n`);
  const result = await checkCarryConfig({ ethers, runner: ethers.provider, record, pairsConfig: loadPairs(pairsPath) });
  report(result);
  if (!result.ok) process.exitCode = 1;
}

if (require.main === module) {
  main().catch((e) => { console.error(e.message || e); process.exitCode = 1; });
}

module.exports = { checkCarryConfig, loadPairs, report };
