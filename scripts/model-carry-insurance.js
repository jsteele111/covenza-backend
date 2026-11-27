/**
 * Asks whether the carry tier's insurance premium covers expected draws, pair
 * by pair, including the risk of a depeg (a staked-ETH token suddenly trading
 * below ETH and staying there through settlement).
 *
 * WHY: scripts/model-insurance-solvency.js prices smooth price moves only. A
 * carry vault holds one token (wstETH, weETH) bought with WETH principal; its
 * real risk is not day-to-day noise but a discount that opens and persists, as
 * stETH's did in 2022 (about 7% at worst, for weeks). This script reuses the
 * same method (seeded Monte Carlo, same draw formula, same 5-day insured
 * window and 10% draw cap) and adds a jump: with probability p the token is at
 * a discount D when the loan settles.
 *
 * Draw per loan = E[ min( max(loss - deposit, 0), drawCap ) ] as a fraction of
 * principal; loss = 1 - R, where R = token value / principal at settlement.
 * Premium per loan = premiumBps x (term + window) / year (VaultFactory quote;
 * there is no minimum premium). Cover = premium / draw. Target 3x.
 *
 * Usage (no chain needed):
 *   node scripts/model-carry-insurance.js
 *   PATHS=400000 TARGET_COVER=3 node scripts/model-carry-insurance.js
 *   MIN_DEP_BPS=1000 PREM_BPS=25 MAX_TERM_DAYS=90 node scripts/model-carry-insurance.js
 */

const YEAR = 365 * 86400;
const DAY = 86400;
const WINDOW = 5 * DAY;              // AssetRegistry.insuredWindow
const OUTAGE_EXT = 3 * DAY;          // maximum outage extension
const DRAW_CAP = 0.10;               // InsurancePool drawCapBps 1000
const TARGET_COVER = Number(process.env.TARGET_COVER || 3);
const PATHS = Number(process.env.PATHS || 200000);
const T_DOF = 4;

// Carry tier, slot 0 in deploy-ethereum-carry.js: [vol, min deposit, max term, cap, premium]
// MIN_DEP_BPS, PREM_BPS and MAX_TERM_DAYS override the deployed values, to test alternatives.
const TIER = {
  volBps: 500,
  minDepBps: Number(process.env.MIN_DEP_BPS || 500),
  maxTermS: Number(process.env.MAX_TERM_DAYS || 120) * DAY,
  capBps: 10000,
  premBps: Number(process.env.PREM_BPS || 25),
  coeff: 1.8,
};

const TERMS = [3600, DAY, 7 * DAY, 30 * DAY, 60 * DAY, 120 * DAY].filter((t) => t <= TIER.maxTermS);

// Ratio volatility of each token against WETH, annualised, from DefiLlama
// daily prices sampled at the same timestamp (Feb 2024 - Nov 2026). These are
// inflated by price-feed noise that reverses the next day, so they overstate
// slow drift; they also miss intraday wicks. The tier's 5% sits in between.
const PAIRS = [
  { name: "wstETH/WETH", sigmaMeasured: 0.0566 },
  { name: "weETH/WETH",  sigmaMeasured: 0.0350 },
];

// Depeg scenarios: discount D at settlement, with probability p per loan.
// p = (events per year) x (days each lasts) / 365: the chance a settlement
// lands inside a depeg. These are stated assumptions, not measurements.
const DEPEGS = [
  { name: "none",                                  D: 0,    p: 0 },
  { name: "mild: 3%, yearly, lasts 7 days",        D: 0.03, p: 1 * 7 / 365 },
  { name: "2022-style: 7%, every 4 yrs, 60 days",  D: 0.07, p: 0.25 * 60 / 365 },
  { name: "severe: 12%, every 10 yrs, 30 days",    D: 0.12, p: 0.1 * 30 / 365 },
];

// --- Seeded random numbers (same generator as model-insurance-solvency.js) --

function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function drawShocks(n, seed) {
  const u = rng(seed);
  const normal = () => {
    let x = 0;
    while (x === 0) x = u();
    return Math.sqrt(-2 * Math.log(x)) * Math.cos(2 * Math.PI * u());
  };
  const z = new Float64Array(n), tmix = new Float64Array(n), jump = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    z[i] = normal();
    let chi = 0;
    for (let k = 0; k < T_DOF; k++) { const g = normal(); chi += g * g; }
    tmix[i] = Math.sqrt((T_DOF - 2) / chi);
    jump[i] = u();
  }
  return { z, tmix, jump };
}

const SHOCKS = drawShocks(PATHS, 20261126);

// --- The model ------------------------------------------------------------

function depositFloor(termS, minDepBps = TIER.minDepBps) {
  const v = TIER.coeff * (TIER.volBps / 10000) * Math.sqrt((termS + WINDOW) / YEAR);
  return Math.max(minDepBps / 10000, Math.min(1, v));
}

function premium(termS, premBps = TIER.premBps) {
  return (premBps / 10000) * (termS + WINDOW) / YEAR;
}

/** Expected draw, fraction of principal, for one holding at a 100% cap. */
function expectedDraw({ sigma, deposit, horizonS, tails, D, p }) {
  const s = sigma * Math.sqrt(horizonS / YEAR);
  const { z, tmix, jump } = SHOCKS;
  let sum = 0;
  for (let i = 0; i < PATHS; i++) {
    const m = tails === "t" ? tmix[i] : 1;
    let R = Math.exp(-0.5 * s * s + s * z[i] * m);
    if (jump[i] < p) R *= 1 - D;
    const excess = 1 - R - deposit;
    if (excess > 0) sum += excess < DRAW_CAP ? excess : DRAW_CAP;
  }
  return sum / PATHS;
}

const pct = (x, d = 2) => (x * 100).toFixed(d) + "%";
const cov = (prem, draw) => (draw <= 0 ? "  no draw" : (prem / draw).toFixed(1).padStart(8) + "x");
const fmtTerm = (s) => (s < DAY ? `${s / 3600}h` : `${s / DAY}d`);

/** Smallest premium (bps/yr) giving TARGET_COVER, for a given draw and term. */
function premiumNeeded(draw, termS) {
  return Math.ceil((TARGET_COVER * draw * YEAR) / (termS + WINDOW) * 10000);
}

/** Smallest minimum deposit (bps, 50 bps steps) giving TARGET_COVER at the tier premium. */
function depositNeeded(args, termS) {
  for (let dep = TIER.minDepBps; dep <= 3000; dep += 50) {
    const draw = expectedDraw({ ...args, deposit: depositFloor(termS, dep) });
    if (draw <= 0 || premium(termS) / draw >= TARGET_COVER) return dep;
  }
  return null;
}

function main() {
  console.log("Carry tier insurance — does the premium cover each pair, with and without a depeg?");
  console.log(`Tier: vol ${TIER.volBps / 100}%, min deposit ${TIER.minDepBps / 100}%, cap ${TIER.capBps / 100}%, ` +
    `premium ${TIER.premBps} bps/yr, terms to ${TIER.maxTermS / DAY}d, coefficient ${TIER.coeff}. ` +
    `Paths ${PATHS}, target ${TARGET_COVER}x.\n`);

  for (const pair of PAIRS) {
    for (const sigma of [TIER.volBps / 10000, pair.sigmaMeasured]) {
      console.log(`== ${pair.name}, volatility ${pct(sigma)}${sigma === pair.sigmaMeasured ? " (measured)" : " (tier setting)"}`);
      console.log("   term  deposit  premium |  " + DEPEGS.map((d) => d.name.split(":")[0].padStart(10)).join("  ") +
        "   (cover, baseline tails)   | fat tails, no depeg | +72h outage, no depeg");
      for (const term of TERMS) {
        const deposit = depositFloor(term);
        const prem = premium(term);
        const cells = DEPEGS.map((d) => cov(prem, expectedDraw({ sigma, deposit, horizonS: term + WINDOW, tails: "normal", D: d.D, p: d.p })).padStart(10));
        const t = expectedDraw({ sigma, deposit, horizonS: term + WINDOW, tails: "t", D: 0, p: 0 });
        const o = expectedDraw({ sigma, deposit, horizonS: term + WINDOW + OUTAGE_EXT, tails: "normal", D: 0, p: 0 });
        console.log(`  ${fmtTerm(term).padStart(5)}  ${pct(deposit).padStart(7)}  ${pct(prem, 3).padStart(7)} |  ${cells.join("  ")}                              | ${cov(prem, t).padStart(19)} | ${cov(prem, o).padStart(21)}`);
      }
      console.log("");
    }
  }

  console.log("== What would reach the target under the 2022-style depeg (tier volatility 5%)?");
  console.log("   term   draw per loan   premium needed (bps/yr)   or: min deposit needed at 25 bps");
  const stress = DEPEGS[2];
  for (const term of TERMS) {
    const args = { sigma: TIER.volBps / 10000, horizonS: term + WINDOW, tails: "normal", D: stress.D, p: stress.p };
    const draw = expectedDraw({ ...args, deposit: depositFloor(term) });
    const dep = depositNeeded(args, term);
    console.log(`  ${fmtTerm(term).padStart(5)}   ${pct(draw, 4).padStart(12)}   ${String(premiumNeeded(draw, term)).padStart(22)}   ${dep === null ? "over 30%" : pct(dep / 10000, 1).padStart(12)}`);
  }

  console.log("\n== Same, under the severe depeg (12%)");
  console.log("   term   draw per loan   premium needed (bps/yr)   or: min deposit needed at 25 bps");
  const severe = DEPEGS[3];
  for (const term of TERMS) {
    const args = { sigma: TIER.volBps / 10000, horizonS: term + WINDOW, tails: "normal", D: severe.D, p: severe.p };
    const draw = expectedDraw({ ...args, deposit: depositFloor(term) });
    const dep = depositNeeded(args, term);
    console.log(`  ${fmtTerm(term).padStart(5)}   ${pct(draw, 4).padStart(12)}   ${String(premiumNeeded(draw, term)).padStart(22)}   ${dep === null ? "over 30%" : pct(dep / 10000, 1).padStart(12)}`);
  }

  console.log(`
ASSUMPTIONS, in the order they are likely to be wrong:

1. DEPEG FREQUENCY AND LENGTH are assumptions, not measurements. Since
   withdrawals opened (2023) neither token has traded more than about 1.5%
   below its 30-day level on a daily close (Feb 2024 - Nov 2026), but daily
   closes miss intraday wicks, and 2022's stETH discount came with no warning.
2. A DEPEG HITS EVERY CARRY VAULT ON THAT TOKEN AT ONCE. This prices each loan
   alone; the reserve must be sized for all open loans on one token settling
   inside the same depeg (the per-settlement cap limits each payout, not the sum).
3. ZERO DRIFT. The ratio has risen about 2.5-2.75% a year (staking yield),
   which helps the reserve; it is left out to stay conservative.
4. SHORT LOANS pay premium only for term + 5 days but face the same chance of
   settling in a depeg as long ones, so they are the weakest cover.
5. EXCLUDED: swap fees and exit slippage (they use up deposit before the
   reserve pays), lender interest, and the per-draw reserve-share limit.
`);
}

main();
