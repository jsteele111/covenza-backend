/**
 * Read-only check of Robinhood Chain Stock Token price feeds (aggregator build
 * step 2b, decision 3 of 28 Nov 2026). Sends nothing; needs no key.
 *
 * WHY. Decision 1 (28 Nov): "market closed" is detected by a short freshness
 * limit, because Stock Token feeds stop updating when their market is closed.
 * The limit must be set from real data: long enough that ordinary weekday
 * gaps between updates never trip it, short enough that a weekend or holiday
 * price is refused. This script measures those gaps, and confirms the token
 * functions the PriceRouter will read (oraclePaused, uiMultiplier,
 * newUIMultiplier, effectiveAt).
 *
 * The addresses below are CANDIDATES taken from a public project's README,
 * not from Robinhood or Chainlink. The script checks each one (feed
 * description, token symbol and functions) and reports a mismatch instead of
 * trusting it. Production addresses must come from Chainlink's and
 * Robinhood's own documentation.
 *
 * Usage (reads ROBINHOOD_MAINNET_RPC_URL from .env.robinhoodMainnet, the
 * production file for that network since security review S5; nothing else is
 * read from it):
 *   node scripts/check-robinhood-feeds.js
 * Optional: DAYS=10 (how far back to read), MAX_ROUNDS=4000 per feed,
 * AGE_LIMIT_HOURS=8 (the Stock Token age limit used for the dry run).
 *
 * It also dry-runs the PriceRouter's Stock Token rules (step 2b): for each
 * token, whether its price would be readable right now and, if not, why.
 */

const path = require("path");
const { ethers } = require("ethers");

const AGE_LIMIT = Number(process.env.AGE_LIMIT_HOURS || 8) * 3600;   // decision 28 Nov 2026
const GUARD = 3600;                                                   // PriceRouter.MULTIPLIER_GUARD

const CANDIDATES = [
  { ticker: "NVDA", feed: "0x379EC4f7C378F34a1B47E4F3cbeBCbAC3E8E9F15", token: "0xd0601CE157Db5bdC3162BbaC2a2C8aF5320D9EEC" },
  { ticker: "TSLA", feed: "0x4A1166a659A55625345e9515b32adECea5547C38", token: "0x322F0929c4625eD5bAd873c95208D54E1c003b2d" },
  { ticker: "AMZN", feed: "0xD5a1508ceD74c084eBf3cBe853e2C968fB2a651C", token: "0x12f190a9F9d7D37a250758b26824B97CE941bF54" },
  { ticker: "AMD",  feed: "0x943A29E7ae51A4798823ca9eEd2ed533B2A22C72", token: "0x86923f96303D656E4aa86D9d42D1e57ad2023fdC" },
  { ticker: "PLTR", feed: "0x820ABedFF239034956B7A9d2F0a331f9F075eB4c", token: "0x894E1EC2D74FFE5AEF8Dc8A9e84686acCB964F2A" },
];

const FEED_ABI = [
  "function description() view returns (string)",
  "function decimals() view returns (uint8)",
  "function latestRoundData() view returns (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound)",
  "function getRoundData(uint80) view returns (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound)",
];
const TOKEN_ABI = [
  "function symbol() view returns (string)",
  "function decimals() view returns (uint8)",
  "function oraclePaused() view returns (bool)",
  "function uiMultiplier() view returns (uint256)",
  "function newUIMultiplier() view returns (uint256)",
  "function effectiveAt() view returns (uint256)",
];

/** US equity session for a moment, in New York time. */
function session(ts) {
  const d = new Date(ts * 1000);
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York", weekday: "short", hour: "2-digit", minute: "2-digit", hour12: false,
  }).formatToParts(d).map((p) => [p.type, p.value]));
  const day = parts.weekday;
  const mins = (Number(parts.hour) % 24) * 60 + Number(parts.minute);
  // 24/5: Sunday 20:00 to Friday 20:00 New York time.
  if (day === "Sat" || (day === "Fri" && mins >= 20 * 60) || (day === "Sun" && mins < 20 * 60)) return "weekend";
  if (mins >= 9 * 60 + 30 && mins < 16 * 60) return "regular";
  if (mins >= 4 * 60 && mins < 20 * 60) return "extended";
  return "overnight";
}

const fmt = (s) => (s >= 86400 ? `${(s / 86400).toFixed(1)} d` : s >= 3600 ? `${(s / 3600).toFixed(1)} h` : s >= 60 ? `${Math.round(s / 60)} min` : `${s} s`);
const pct = (arr, p) => { if (!arr.length) return 0; const s = [...arr].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.floor(p * s.length))]; };

async function tryCall(c, fn) { try { return await c[fn](); } catch { return undefined; } }

async function checkOne(provider, c, sinceTs, maxRounds, log) {
  const feed = new ethers.Contract(c.feed, FEED_ABI, provider);
  const token = new ethers.Contract(c.token, TOKEN_ABI, provider);
  const r = { ticker: c.ticker, problems: [] };

  const [desc, fdec, symbol] = [await tryCall(feed, "description"), await tryCall(feed, "decimals"), await tryCall(token, "symbol")];
  r.description = desc; r.symbol = symbol;
  if (!desc || !desc.toUpperCase().includes(c.ticker)) r.problems.push(`feed description is "${desc}", expected it to name ${c.ticker}`);
  if (!symbol || !symbol.toUpperCase().includes(c.ticker)) r.problems.push(`token symbol is "${symbol}", expected ${c.ticker}`);

  r.oraclePaused = await tryCall(token, "oraclePaused");
  r.uiMultiplier = await tryCall(token, "uiMultiplier");
  r.newUIMultiplier = await tryCall(token, "newUIMultiplier");
  r.effectiveAt = await tryCall(token, "effectiveAt");
  for (const k of ["oraclePaused", "uiMultiplier", "newUIMultiplier", "effectiveAt"]) {
    if (r[k] === undefined) r.problems.push(`token has no readable ${k}()`);
  }

  // Walk back through the feed's rounds (same phase: round ids count down by one).
  const latest = await feed.latestRoundData();
  r.answer = Number(ethers.formatUnits(latest.answer, fdec ?? 8));
  const now = Math.floor(Date.now() / 1000);
  r.updatedAgo = now - Number(latest.updatedAt);

  // Dry run of the PriceRouter's Stock Token rules (step 2b), as they would apply now.
  const reasons = [];
  if (r.oraclePaused !== false) reasons.push(r.oraclePaused ? "issuer's oracle pause is on" : "pause flag unreadable");
  if (r.updatedAgo > AGE_LIMIT) reasons.push(`feed ${fmt(r.updatedAgo)} old, over the ${fmt(AGE_LIMIT)} limit (market closed?)`);
  const eff = r.effectiveAt === undefined ? undefined : Number(r.effectiveAt);
  if (eff === undefined) reasons.push("multiplier schedule unreadable");
  else if (eff !== 0 && now + GUARD >= eff && Number(latest.updatedAt) <= eff) reasons.push("inside the multiplier-change guard");
  r.readableNow = reasons.length === 0;
  r.why = reasons;
  const times = [Number(latest.updatedAt)];
  let id = latest.roundId;
  const BATCH = 20;
  outer: for (let n = 0; n < maxRounds; n += BATCH) {
    const ids = [];
    for (let k = 1; k <= BATCH; k++) if (id - BigInt(k) > 0n) ids.push(id - BigInt(k));
    if (!ids.length) break;
    const rounds = await Promise.all(ids.map((i) => feed.getRoundData(i).catch(() => null)));
    for (const rd of rounds) {
      if (!rd || rd.updatedAt === 0n) break outer;   // start of this phase, or a gap in history
      times.push(Number(rd.updatedAt));
      if (Number(rd.updatedAt) < sinceTs) break outer;
    }
    id = ids[ids.length - 1];
  }
  times.sort((a, b) => a - b);
  r.rounds = times.length;
  r.from = times[0];

  // Each gap is filed under the session it STARTED in.
  const gaps = { regular: [], extended: [], overnight: [], weekend: [] };
  for (let i = 1; i < times.length; i++) gaps[session(times[i - 1])].push(times[i] - times[i - 1]);
  r.gaps = Object.fromEntries(Object.entries(gaps).map(([k, v]) => [k, { n: v.length, p50: pct(v, 0.5), p95: pct(v, 0.95), max: v.length ? Math.max(...v) : 0 }]));
  // The longest weekday gaps, with when they started: a US market holiday (26 Nov 2026 was
  // Thanksgiving) falls on a weekday and shows up here, and should not set the limit.
  r.longWeekday = [];
  for (let i = 1; i < times.length; i++) {
    if (session(times[i - 1]) !== "weekend") r.longWeekday.push({ start: times[i - 1], gap: times[i] - times[i - 1] });
  }
  r.longWeekday = r.longWeekday.sort((x, y) => y.gap - x.gap).slice(0, 5);
  log(`  ${c.ticker}: ${r.rounds} rounds read`);
  return r;
}

async function main() {
  const root = path.join(__dirname, "..");
  require("dotenv").config({ path: path.join(root, ".env.robinhoodMainnet") });
  const rpc = process.env.ROBINHOOD_MAINNET_RPC_URL || "https://rpc.mainnet.chain.robinhood.com";
  const provider = new ethers.JsonRpcProvider(rpc);
  const net = await provider.getNetwork();
  if (net.chainId !== 4663n) throw new Error(`Expected Robinhood Chain mainnet (4663), got chain ${net.chainId}`);
  const days = Number(process.env.DAYS || 10);
  const maxRounds = Number(process.env.MAX_ROUNDS || 4000);
  const sinceTs = Math.floor(Date.now() / 1000) - days * 86400;

  console.log(`Robinhood Chain mainnet (4663), read-only. Reading up to ${days} days of rounds per feed.`);
  const results = [];
  for (const c of CANDIDATES) {
    try { results.push(await checkOne(provider, c, sinceTs, maxRounds, console.log)); }
    catch (e) { results.push({ ticker: c.ticker, problems: [`could not read: ${e.shortMessage || e.message}`] }); }
  }

  console.log("\nREPORT (gaps between feed updates, by the New York session each gap started in)\n");
  for (const r of results) {
    console.log(`${r.ticker}: feed "${r.description}", token "${r.symbol}"`);
    if (r.answer !== undefined) {
      console.log(`  price ${r.answer} (updated ${fmt(r.updatedAgo)} ago); ${r.rounds} rounds back to ${new Date(r.from * 1000).toISOString().slice(0, 16)} UTC`);
      console.log(`  token: oraclePaused ${r.oraclePaused}, uiMultiplier ${r.uiMultiplier !== undefined ? ethers.formatUnits(r.uiMultiplier, 18) : "?"}, ` +
        `newUIMultiplier ${r.newUIMultiplier !== undefined ? ethers.formatUnits(r.newUIMultiplier, 18) : "?"}, effectiveAt ${r.effectiveAt !== undefined ? (r.effectiveAt === 0n ? "none" : new Date(Number(r.effectiveAt) * 1000).toISOString()) : "?"}`);
      for (const [s, g] of Object.entries(r.gaps)) {
        console.log(`  ${s.padEnd(9)} ${String(g.n).padStart(5)} gaps   typical ${fmt(g.p50).padStart(7)}   95% under ${fmt(g.p95).padStart(7)}   longest ${fmt(g.max).padStart(7)}`);
      }
    }
    if (r.readableNow !== undefined) {
      console.log(`  PriceRouter rules now (8 h limit, pause, multiplier guard): ${r.readableNow ? "READABLE" : "unreadable: " + r.why.join("; ")}`);
    }
    if (r.longWeekday && r.longWeekday.length) {
      console.log("  longest weekday gaps: " + r.longWeekday.map((g) =>
        `${fmt(g.gap)} from ${new Date(g.start * 1000).toLocaleString("en-US", { timeZone: "America/New_York", weekday: "short", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" })} NY`).join("; "));
    }
    for (const p of r.problems) console.log(`  PROBLEM: ${p}`);
    console.log("");
  }
  const all = (s) => results.flatMap((r) => (r.gaps ? [r.gaps[s].max] : []));
  console.log(`Longest gap across all feeds: regular hours ${fmt(Math.max(0, ...all("regular")))}, extended ${fmt(Math.max(0, ...all("extended")))}, ` +
    `overnight ${fmt(Math.max(0, ...all("overnight")))}, weekend ${fmt(Math.max(0, ...all("weekend")))}`);
  console.log("A freshness limit must sit above the weekday gaps and below the weekend gap.");
}

if (require.main === module) {
  main().catch((e) => { console.error(e.shortMessage || e.message || e); process.exitCode = 1; });
}

module.exports = { session };
