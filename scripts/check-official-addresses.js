/**
 * Read-only check of our production price-feed and Stock Token addresses
 * against Chainlink's own published address lists (to-do item 2, 29 Nov 2026).
 *
 * WHY. Every address a deploy relies on must be confirmed from an official
 * source, not from a third-party README or from memory. Chainlink's address
 * pages build their tables in the browser, so they cannot be read as plain
 * text; this script downloads the same address list those pages use and
 * compares our addresses with it.
 *
 * WHAT IT CHECKS
 *   Ethereum: the ETH / USD and STETH / ETH feeds in deploy-routed.js.
 *   Robinhood Chain: the routed configuration in deploy-routed.js
 *   (ROBINHOOD_ROUTED, 29 Nov 2026): the USDG / USD and ETH / USD feeds, and
 *   the five Stock Token feeds and tokens (NVDA, TSLA, AMZN, AMD, PLTR); and
 *   that survey-robinhood-v4.js and check-robinhood-feeds.js use the same
 *   Stock Token addresses.
 *
 *   For each feed: is the address in Chainlink's list for THAT network (an
 *   Arbitrum or testnet list is never accepted for Ethereum or Robinhood)?
 *   Is it the feed's proxy (what contracts must read), not the aggregator
 *   behind it? Does Chainlink's name for it match ours? Is it marked as being
 *   shut down? For the crypto and USDG feeds, is our age limit at least
 *   Chainlink's heartbeat? (For Stock Token feeds the heartbeat is only
 *   reported: our 8-hour limit is shorter on purpose, to detect a closed
 *   market.)
 *   For each Stock Token: is the token address in the same list? Chainlink's
 *   list may not include token addresses; if not, it is reported as
 *   UNCONFIRMED (not a failure) and must be confirmed another way.
 *
 * SAFETY. Sends no transactions, needs no key, reads no .env file and no RPC.
 * It only downloads from docs.chain.link and Chainlink's reference-data
 * directory (reference-data-directory.vercel.app, which the docs pages load
 * their tables from); any other host is refused.
 *
 * Usage:
 *   node scripts/check-official-addresses.js
 * Optional:
 *   OUT=cache\official-addresses.json     also save the results
 *   ETHEREUM_LIST_URL / ROBINHOOD_LIST_URL  a list URL to try first
 *                                         (must be one of the two hosts above)
 *   ETHEREUM_LIST_FILE / ROBINHOOD_LIST_FILE  a list you saved yourself from
 *                                         Chainlink's site (reported as such)
 *
 * Exit code 1 if any address FAILS. UNCONFIRMED items do not fail the run but
 * are listed at the end: they still need an official source.
 */

const fs = require("fs");
const path = require("path");
const { ETHEREUM_ROUTED, ROBINHOOD_ROUTED } = require("./deploy-routed");
const { ETHEREUM_PURCHASE_PLAN } = require("./deploy-purchase-plan");
const { STOCKS } = require("./survey-robinhood-v4");

const ALLOWED_HOSTS = ["docs.chain.link", "reference-data-directory.vercel.app"];
const STOCK_AGE_LIMIT = 8 * 3600;   // check-robinhood-feeds.js AGE_LIMIT_HOURS default (decision 28 Nov 2026)
const TIMEOUT_MS = 30_000;

// Where to look. "pages" are Chainlink's docs pages: any list URL they mention
// is tried. "lists" are tried as well, in case a page no longer mentions them.
// "accept" decides which list URLs belong to the network: nothing else counts.
const NETWORKS = {
  ethereum: {
    title: "Ethereum mainnet",
    pages: ["https://docs.chain.link/data-feeds/price-feeds/addresses?network=ethereum&page=1"],
    lists: ["https://reference-data-directory.vercel.app/feeds-mainnet.json"],
    accept: (u) => /\/feeds-(mainnet|ethereum-mainnet)\.json$/i.test(new URL(u).pathname),
    envUrl: "ETHEREUM_LIST_URL",
    envFile: "ETHEREUM_LIST_FILE",
  },
  robinhood: {
    title: "Robinhood Chain mainnet",
    pages: [
      "https://docs.chain.link/data-feeds/price-feeds/addresses?network=robinhood&page=1",
      "https://docs.chain.link/data-feeds/tokenized-equity-feeds/robinhood",
    ],
    lists: [
      "https://reference-data-directory.vercel.app/feeds-robinhood-mainnet.json",
      "https://reference-data-directory.vercel.app/feeds-ethereum-mainnet-robinhood-1.json",
    ],
    accept: (u) => {
      const p = new URL(u).pathname.toLowerCase();
      return p.endsWith(".json") && p.includes("robinhood") && !p.includes("testnet");
    },
    envUrl: "ROBINHOOD_LIST_URL",
    envFile: "ROBINHOOD_LIST_FILE",
  },
};

/** The addresses we use, and what Chainlink should call each one. */
function expectedChecks() {
  const checks = [
    { network: "ethereum", kind: "feed", label: "ETH / USD feed (deploy-routed.js wethUsdFeed)",
      address: ETHEREUM_ROUTED.wethUsdFeed.feed, name: ETHEREUM_ROUTED.wethUsdFeed.description, maxAge: ETHEREUM_ROUTED.wethUsdFeed.maxAge, heartbeatMustFit: true },
    { network: "ethereum", kind: "feed", label: "STETH / ETH feed (deploy-routed.js pairCheckFeed)",
      address: ETHEREUM_ROUTED.pairCheckFeed.feed, name: ETHEREUM_ROUTED.pairCheckFeed.description, maxAge: ETHEREUM_ROUTED.pairCheckFeed.maxAge, heartbeatMustFit: true },
  ];
  // The Purchase Plan's own price feeds (deploy-purchase-plan.js, decisions of
  // 1 Dec 2026): Chainlink's standard feeds, each heartbeat inside our limit.
  const pp = ETHEREUM_PURCHASE_PLAN;
  for (const t of [pp.loanAsset, ...pp.assets]) {
    checks.push({ network: "ethereum", kind: "feed", label: `Purchase Plan: ${t.feed.description} feed for ${t.symbol} (deploy-purchase-plan.js)`,
      address: t.feed.feed, name: t.feed.description, maxAge: t.feed.maxAge, heartbeatMustFit: true });
  }
  const rh = ROBINHOOD_ROUTED;
  checks.push({ network: "robinhood", kind: "feed", label: "USDG / USD feed (deploy-routed.js Robinhood loan asset)",
    address: rh.loanAsset.feed.feed, name: rh.loanAsset.feed.description, maxAge: rh.loanAsset.feed.maxAge, heartbeatMustFit: true });
  // Stock Token feeds: our 8-hour limit is deliberately SHORTER than any
  // off-hours gap, because that is how "market closed" is detected (decision
  // 1, 28 Nov 2026). So Chainlink's heartbeat is reported, not enforced.
  for (const h of rh.holdings) {
    if (!h.stockToken) {
      checks.push({ network: "robinhood", kind: "feed", label: `${h.feed.description} feed (deploy-routed.js Robinhood ${h.symbol})`,
        address: h.feed.feed, name: h.feed.description, maxAge: h.feed.maxAge, heartbeatMustFit: true });
      continue;
    }
    checks.push({ network: "robinhood", kind: "feed", label: `${h.symbol} price feed`, address: h.feed.feed, ticker: h.symbol, maxAge: h.feed.maxAge || STOCK_AGE_LIMIT });
    checks.push({ network: "robinhood", kind: "token", label: `${h.symbol} Stock Token`, address: h.address, ticker: h.symbol });
  }
  return checks;
}

function isAllowed(u) {
  try {
    const url = new URL(u);
    return url.protocol === "https:" && ALLOWED_HOSTS.includes(url.hostname);
  } catch { return false; }
}

/** List URLs mentioned in a Chainlink docs page (absolute or relative). */
function discoverListUrls(html, pageUrl) {
  const found = new Set();
  const re = /["'(\s]((?:https:\/\/[a-z0-9.-]+)?\/[^"'()\s<>]*\.json)(?=["')\s])/gi;
  let m;
  while ((m = re.exec(html))) {
    try { found.add(new URL(m[1], pageUrl).href); } catch { /* not a URL */ }
  }
  return [...found].filter(isAllowed);
}

async function fetchText(fetchImpl, url) {
  if (!isAllowed(url)) throw new Error(`refused: ${url} is not a Chainlink host`);
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  try {
    const res = await fetchImpl(url, { signal: ctrl.signal, headers: { accept: "application/json, text/html" } });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.text();
  } finally { clearTimeout(t); }
}

/** Parses a list: a JSON array of feed entries (or an object holding one). */
function parseList(text) {
  const data = JSON.parse(text);
  const arr = Array.isArray(data) ? data
    : Array.isArray(data?.feeds) ? data.feeds
    : Array.isArray(data?.data) ? data.data
    : undefined;
  if (!arr || !arr.some((e) => e && typeof e === "object")) throw new Error("not a list of feeds");
  return arr.filter((e) => e && typeof e === "object");
}

/** Loads every list for one network. Returns { entries:[{entry, source}], sources, problems }. */
async function loadNetwork(key, { fetchImpl, env, readFile }) {
  const net = NETWORKS[key];
  const sources = [];
  const problems = [];
  const entries = [];

  if (env[net.envFile]) {
    try {
      for (const entry of parseList(readFile(env[net.envFile]))) entries.push({ entry, source: `file you saved: ${env[net.envFile]}` });
      sources.push(`file you saved: ${env[net.envFile]}`);
    } catch (e) { problems.push(`${env[net.envFile]}: ${e.message}`); }
  }

  const candidates = [];
  if (env[net.envUrl]) candidates.push(env[net.envUrl]);
  for (const page of net.pages) {
    try {
      const found = discoverListUrls(await fetchText(fetchImpl, page), page);
      candidates.push(...found.filter((u) => net.accept(u)));
    } catch (e) { problems.push(`${page}: ${e.message}`); }
  }
  candidates.push(...net.lists);

  for (const url of [...new Set(candidates)]) {
    if (!isAllowed(url)) { problems.push(`${url}: refused, not a Chainlink host`); continue; }
    if (!net.accept(url)) { problems.push(`${url}: refused, not a ${net.title} list`); continue; }
    try {
      const list = parseList(await fetchText(fetchImpl, url));
      for (const entry of list) entries.push({ entry, source: url });
      sources.push(url);
    } catch (e) { problems.push(`${url}: ${e.message}`); }
  }
  return { entries, sources, problems };
}

/** Every [key path, value] pair of string values in an entry, nested ones included. */
function stringFields(obj, prefix = "") {
  const out = [];
  for (const [k, v] of Object.entries(obj)) {
    const p = prefix ? `${prefix}.${k}` : k;
    if (typeof v === "string") out.push([p, v]);
    else if (v && typeof v === "object") out.push(...stringFields(v, p));
  }
  return out;
}

function entryName(e) {
  if (typeof e.name === "string") return e.name;
  if (Array.isArray(e.pair) && e.pair.length === 2) return `${e.pair[0]} / ${e.pair[1]}`;
  if (typeof e.assetName === "string") return e.assetName;
  if (typeof e.docs?.assetName === "string") return e.docs.assetName;
  return "";
}

const squash = (s) => String(s).toUpperCase().replace(/\s+/g, "");
const same = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();

/** Checks one expected address against the loaded entries. */
function checkOne(c, loaded) {
  const out = { ...c, status: "", detail: "", source: "" };
  if (!loaded.sources.length) {
    out.status = "UNCONFIRMED";
    out.detail = `could not load Chainlink's ${NETWORKS[c.network].title} list`;
    return out;
  }
  const want = c.address.toLowerCase();
  const hits = [];
  for (const { entry, source } of loaded.entries) {
    for (const [field, value] of stringFields(entry)) {
      if (value.toLowerCase() === want) hits.push({ entry, source, field });
    }
  }
  if (!hits.length) {
    if (c.kind === "token") {
      out.status = "UNCONFIRMED";
      out.detail = "not in Chainlink's list (it may not list token addresses); confirm from Robinhood's token list";
    } else {
      out.status = "FAIL";
      out.detail = `not in Chainlink's ${NETWORKS[c.network].title} list`;
    }
    return out;
  }

  const { entry, source, field } = hits[0];
  const name = entryName(entry);
  out.source = source;
  out.officialName = name;
  out.field = field;
  const notes = [];

  if (c.kind === "feed") {
    const proxy = entry.proxyAddress;
    if (/proxy/i.test(field)) {
      // the proxy: what contracts must read
    } else if (typeof proxy === "string" && proxy.toLowerCase() !== want) {
      out.status = "FAIL";
      out.detail = `this is the aggregator behind "${name}" (field ${field}), not its proxy; the proxy is ${proxy}`;
      return out;
    } else {
      notes.push(`matched field "${field}"`);
    }
    if (c.ticker && /24\/7/.test(name)) {
      out.status = "FAIL";
      out.detail = `this is Chainlink's "${name}" feed, which keeps updating while the market is closed. Use the regular ${c.ticker} feed.`;
      return out;
    }
    const nameOk = c.ticker ? squash(name).includes(c.ticker) : squash(name) === squash(c.name);
    if (!nameOk) {
      out.status = "FAIL";
      out.detail = `Chainlink calls this "${name}", expected ${c.ticker ? `a ${c.ticker} feed` : `"${c.name}"`}`;
      return out;
    }
    const shutdown = entry.docs?.shutdownDate || entry.shutdownDate;
    if (shutdown || /deprecat/i.test(String(entry.feedCategory || ""))) {
      out.status = "FAIL";
      out.detail = `"${name}" is marked as being shut down${shutdown ? ` (${shutdown})` : ""}`;
      return out;
    }
    const hb = Number(entry.heartbeat);
    if (Number.isFinite(hb) && hb > 0) {
      out.heartbeat = hb;
      if (c.heartbeatMustFit && c.maxAge < hb) {
        out.status = "FAIL";
        out.detail = `our age limit ${c.maxAge}s is shorter than Chainlink's heartbeat ${hb}s: the price would be refused in normal operation`;
        return out;
      }
      notes.push(`heartbeat ${hb}s, our limit ${c.maxAge}s${c.heartbeatMustFit ? "" : " (shorter on purpose: market-closed check)"}`);
    }
    if (entry.decimals !== undefined) notes.push(`${entry.decimals} decimals`);
  } else if (!squash(name).includes(c.ticker)) {
    out.status = "FAIL";
    out.detail = `listed under "${name}", expected ${c.ticker}`;
    return out;
  }
  out.status = "PASS";
  out.detail = `Chainlink: "${name}"${notes.length ? `; ${notes.join("; ")}` : ""}`;
  return out;
}

/** Our Robinhood scripts must use the same Stock Token addresses as the routed configuration. */
function consistencyChecks(readFile, root) {
  const other = readFile(path.join(root, "scripts", "check-robinhood-feeds.js")).toLowerCase();
  const out = [];
  for (const h of ROBINHOOD_ROUTED.holdings.filter((x) => x.stockToken)) {
    const s = STOCKS.find((x) => x.ticker === h.symbol);
    for (const [what, a] of [["feed", h.feed.feed], ["token", h.address]]) {
      const inSurvey = !!s && same(what === "feed" ? s.feed : s.token, a);
      out.push({ label: `${h.symbol} ${what} same in survey-robinhood-v4.js`, address: a, status: inSurvey ? "PASS" : "FAIL",
        detail: inSurvey ? "same address" : "survey-robinhood-v4.js uses a different address" });
      const ok = other.includes(a.toLowerCase());
      out.push({ label: `${h.symbol} ${what} same in check-robinhood-feeds.js`, address: a, status: ok ? "PASS" : "FAIL",
        detail: ok ? "same address" : "check-robinhood-feeds.js uses a different address" });
    }
  }
  return out;
}

async function checkAll({ fetchImpl = globalThis.fetch, env = process.env, readFile = (f) => fs.readFileSync(f, "utf8"), root = path.join(__dirname, "..") } = {}) {
  if (typeof fetchImpl !== "function") throw new Error("This Node version has no fetch; Node 18 or later is needed.");
  const loaded = {};
  for (const key of Object.keys(NETWORKS)) loaded[key] = await loadNetwork(key, { fetchImpl, env, readFile });
  const results = expectedChecks().map((c) => checkOne(c, loaded[c.network]));
  const consistency = consistencyChecks(readFile, root);
  return { checkedAt: new Date().toISOString(), loaded: Object.fromEntries(Object.entries(loaded).map(([k, v]) => [k, { sources: v.sources, problems: v.problems, entries: v.entries.length }])), results, consistency };
}

function report(r, log = console.log) {
  for (const [key, l] of Object.entries(r.loaded)) {
    log(`\n${NETWORKS[key].title}: ${l.sources.length ? `${l.entries} entries from` : "NO OFFICIAL LIST LOADED"}`);
    for (const s of l.sources) log(`  source: ${s}`);
    for (const p of l.problems) log(`  (tried) ${p}`);
  }
  log("\nAddresses:");
  for (const x of r.results) {
    log(`  ${x.status.padEnd(11)} ${x.label}  ${x.address}`);
    log(`              ${x.detail}${x.source ? `\n              source: ${x.source}` : ""}`);
  }
  log("\nOur scripts agree with each other:");
  for (const x of r.consistency) log(`  ${x.status.padEnd(11)} ${x.label}`);
  const all = [...r.results, ...r.consistency];
  const n = (s) => all.filter((x) => x.status === s).length;
  log(`\nSummary: ${n("PASS")} pass, ${n("FAIL")} fail, ${n("UNCONFIRMED")} unconfirmed.`);
  if (n("UNCONFIRMED")) log("Unconfirmed items still need an official source before any production deploy.");
  return { pass: n("PASS"), fail: n("FAIL"), unconfirmed: n("UNCONFIRMED") };
}

async function main() {
  const r = await checkAll();
  const s = report(r);
  if (process.env.OUT) {
    fs.mkdirSync(path.dirname(path.resolve(process.env.OUT)), { recursive: true });
    fs.writeFileSync(process.env.OUT, JSON.stringify(r, null, 2));
    console.log(`Saved to ${process.env.OUT}`);
  }
  if (s.fail) process.exitCode = 1;
}

if (require.main === module) {
  main().catch((e) => { console.error(e.message || e); process.exitCode = 1; });
}

module.exports = { checkAll, report, checkOne, expectedChecks, discoverListUrls, parseList, isAllowed, NETWORKS, ALLOWED_HOSTS };
