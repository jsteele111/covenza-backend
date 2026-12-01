/**
 * Watches a deployment's admin activity and sends alerts (security review S4).
 * READ-ONLY: it holds no signing key and never sends a transaction.
 *
 * WHY THIS EXISTS. Every risk-increasing admin change waits on a timelock (2
 * days on Ethereum) so that lenders, borrowers and the operator can see it
 * coming and react. A delay nobody watches protects nobody: if the operator's
 * keys were stolen, the timelock is the window to cancel the attacker's
 * announcement, and only if someone notices it in time.
 *
 * WHAT IT ALERTS ON (asset registry, protection reserve, identity registry,
 * vault factory, and the price router once one is deployed; and, when the
 * record holds a routed deployment (deployed-addresses.json -> routed), the
 * routed registry, reserve, factory, PriceRouter and SwapExecutor too, named
 * "Routed …" in alerts; and, when it holds a Purchase Plan deployment
 * (-> purchasePlan), its registry, reserve, PriceRouter, SwapExecutor,
 * PlanAssetSettings and PurchasePlanFactory, named "Purchase Plan …"; the
 * shared identity registry is watched once):
 *   - every timelock ANNOUNCEMENT, cancellation and execution, described in
 *     plain words where it can be decoded, with when it becomes executable;
 *   - 🚨 an announcement that is NOT in our scripts' record
 *     (pending-timelock.json). If nobody on the team proposed it, cancel it
 *     from the operator Safe before it matures;
 *   - a reminder when an announced change is due within 24 hours, and a note
 *     when one lapses unexecuted;
 *   - important changes that are NOT timelocked: a new operator or owner
 *     nominated or accepted, assets listed or removed, tier and pool
 *     settings, identity providers, reserve withdrawals and wiring, price
 *     sources, and 🚨 an aggregator approved on the SwapExecutor (removing
 *     one is reported too);
 *   - three failed checks in a row (RPC trouble), and a daily "still
 *     watching" message, so silence never looks like all-clear.
 *
 * It remembers the last block it read (cache/timelock-watch-state.<network>.json),
 * so a restart neither repeats nor misses anything. On its very first run it
 * looks back 16 days (the longest an announcement can stay live: delay plus
 * the 14-day execution window), records what is pending, and sends one
 * summary instead of an alert per historical event.
 *
 * Alerts go to Telegram, using the same settings as the heartbeat bot
 * (TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID). Without them, alerts are printed.
 * Production networks read only their own environment file (.env.mainnet,
 * .env.robinhoodMainnet), as every script does since security review S5.
 *
 * Usage (normally run under pm2: see ecosystem.config.js):
 *   $env:WATCH_NETWORK="sepolia"; node scripts/timelock-watch.js
 *   $env:WATCH_NETWORK="sepolia"; node scripts/timelock-watch.js --once         one check, then exit
 *   $env:WATCH_NETWORK="sepolia"; node scripts/timelock-watch.js --test-alert   send a test message, then exit
 * Settings: WATCH_INTERVAL_SECONDS (default 300), WATCH_FROM_BLOCK (first run
 * only; default: 16 days back), WATCH_TIMEZONE (default Australia/Sydney).
 */

const fs = require("fs");
const path = require("path");
const { ethers } = require("ethers");

const ROOT = path.join(__dirname, "..");
const DAY = 86400;
const EXECUTION_WINDOW = 14 * DAY;          // Timelocked.EXECUTION_WINDOW
const LOOKBACK_SECONDS = 16 * DAY;          // a 2-day delay plus the 14-day window
const REMIND_BEFORE = DAY;
const ALERT_AFTER_FAILURES = 3;
const BLOCK_CHUNK = 2000;
const MIN_CHUNK = 10;
const FIRST_RUN_BUDGET = 300;          // searches on the first start's look-back

const NETWORKS = {
  sepolia:          { rpcEnv: "SEPOLIA_RPC_URL" },
  mainnet:          { rpcEnv: "ETHEREUM_MAINNET_RPC_URL" },
  robinhoodTestnet: { rpcEnv: "ROBINHOOD_TESTNET_RPC_URL", rpcDefault: "https://rpc.testnet.chain.robinhood.com" },
  robinhoodMainnet: { rpcEnv: "ROBINHOOD_MAINNET_RPC_URL", rpcDefault: "https://rpc.mainnet.chain.robinhood.com" },
};

// Contracts watched: key in the deployment record -> artifact name.
const WATCHED = [
  ["assetRegistry", "AssetRegistry"],
  ["insurancePool", "InsurancePool"],
  ["kycRegistry", "KYCRegistry"],
  ["vaultFactory", "VaultFactory"],
  ["priceRouter", "PriceRouter"],     // aggregator build (NOT AUDITED), once deployed
  ["swapExecutor", "SwapExecutor"],   // aggregator build (NOT AUDITED), routed product
  ["planAssetSettings", "PlanAssetSettings"],   // Purchase Plan (NOT AUDITED)
  ["planFactory", "PurchasePlanFactory"],       // Purchase Plan (NOT AUDITED)
];

// Events that are NOT timelocked but change who controls what, or the risk settings.
// true = urgent (🚨): a change of control or money leaving the reserve.
const INSTANT_EVENTS = {
  OperatorTransferStarted: true, OperatorUpdated: true,
  OwnershipTransferStarted: true, OwnershipTransferred: true,
  AdminWithdrawal: true, VaultFactoryUpdated: true, RegistriesUpdated: true,
  AttesterAdded: true, TreasuryUpdated: true,
  AssetAdded: false, AssetRemoved: false, TierUpdated: false, TierConfigUpdated: false,
  PoolFeeTierUpdated: false, MinPoolLiquidityUpdated: false, GracePeriodUpdated: false,
  SettlementConfigUpdated: false, OutageConfigUpdated: false, MaxEntryImpactUpdated: false,
  InsuredWindowUpdated: false, DepositCoeffUpdated: false,
  DrawCapUpdated: false, DrawShareUpdated: false, AttesterRemoved: false,
  RequiredClaimsUpdated: false, ManualGrant: false, ReferrerApprovalUpdated: false,
  ProtocolFeeRateUpdated: false, ReferrerShareUpdated: false, MinimumFeeUpdated: false,
  InsuranceSkimRateUpdated: false, MaxMandateDurationUpdated: false,
  // PriceRouter: a new or changed price source decides every trade and settlement price.
  TokenSourceSet: true, PairSourceSet: true, MaxPositionSet: false,
  // SwapExecutor: an approved aggregator may be handed the vaults' tokens on every routed trade.
  AggregatorAdded: true, AggregatorRemoved: false,
  // Purchase Plan. Instant changes are tightenings (a higher down payment, a
  // lower cap, a delisting, a lower maximum rate): reported, not urgent. Every
  // loosening waits on the timelock and is announced first.
  AssetTermsSet: false, AssetDelisted: false, PlanTermsSet: false,
  MaxAprSet: false, RequiredClaimsSet: false, TreasurySet: true,
};

/**
 * The contracts to watch: the record's own (carry), then its routed
 * deployment's, prefixed "Routed " in alerts. An address appears once, under
 * its first name (the shared identity registry stays "KYCRegistry").
 */
function watchedContracts(record) {
  const out = [];
  const addFrom = (rec, prefix) => {
    if (!rec) return;
    for (const [key, artifact] of WATCHED) {
      const address = rec[key];
      if (!address || out.some((c) => same(c.address, address))) continue;
      out.push({ name: prefix + artifact, artifact, address });
    }
  };
  addFrom(record, "");
  addFrom(record.routed, "Routed ");
  addFrom(record.purchasePlan, "Purchase Plan ");
  return out;
}

const SAFE_IFACE = new ethers.Interface([
  "function execTransaction(address to, uint256 value, bytes data, uint8 operation, uint256 safeTxGas, uint256 baseGas, uint256 gasPrice, address gasToken, address refundReceiver, bytes signatures) returns (bool)",
]);

const same = (a, b) => String(a || "").toLowerCase() === String(b || "").toLowerCase();

function loadAbi(name, artifactsDir) {
  const file = path.join(artifactsDir, "contracts", `${name}.sol`, `${name}.json`);
  if (!fs.existsSync(file)) throw new Error(`No compiled ${name} at ${file}. Run: npx hardhat compile`);
  return JSON.parse(fs.readFileSync(file, "utf8")).abi;
}

/** Plain-words rendering of a call or event's arguments. */
/** A struct argument (an ethers Result) as {field value, ...}. */
function describeStruct(v) {
  const o = v.toObject(true);
  const show = (x) => (x && typeof x === "object" ? `{${Object.entries(x).map(([k, y]) => `${k} ${show(y)}`).join(", ")}}` : String(x));
  return show(o);
}

function describeArgs(fragmentInputs, values) {
  return fragmentInputs.map((inp, i) => {
    const v = values[i];
    const name = inp.name.replace(/^_/, "");
    if (v && typeof v.toObject === "function") return `${name} ${describeStruct(v)}`;
    if (typeof v === "bigint" && /amount|principal/i.test(name) && v >= 10n ** 12n) {
      return `${name} ${ethers.formatUnits(v, 18)} (raw ${v})`;
    }
    if (typeof v === "bigint" && /bps/i.test(name)) return `${name} ${v} (${Number(v) / 100}%)`;
    return `${name} ${v}`;
  }).join(", ");
}

async function sendTelegram(text, env = process.env, log = console.log) {
  const token = env.TELEGRAM_BOT_TOKEN, chatId = env.TELEGRAM_CHAT_ID;
  if (!token || !chatId) { log("[alert, Telegram not configured]", text); return false; }
  const api = env.TELEGRAM_API_BASE || "https://api.telegram.org";
  try {
    const res = await fetch(`${api}/bot${token}/sendMessage`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ chat_id: chatId, text, disable_web_page_preview: true }),
    });
    if (!res.ok) { log(`[alert failed: Telegram HTTP ${res.status}]`, text); return false; }
    return true;
  } catch (e) {
    // A failed alert must never stop the watching.
    log("[alert failed]", e.message, "|", text);
    return false;
  }
}

/**
 * @param {object} o
 * @param {import("ethers").Provider} o.provider
 * @param {object} o.record        the network's entry in deployed-addresses.json
 * @param {string} o.network
 * @param {string} o.statePath
 * @param {function} o.send        async (text) => void
 * @param {string} [o.pendingPath] pending-timelock.json
 * @param {string} [o.artifactsDir]
 * @param {number} [o.fromBlock]   first run only
 * @param {string} [o.timeZone]
 */
function createWatcher(o) {
  const pendingPath = o.pendingPath || path.join(ROOT, "pending-timelock.json");
  const artifactsDir = o.artifactsDir || path.join(ROOT, "artifacts");
  const timeZone = o.timeZone || "Australia/Sydney";
  const tag = `[Covenza watch · ${o.network}]`;
  const say = (text) => o.send(`${tag} ${text}`);

  const contracts = watchedContracts(o.record).map((c) => ({ ...c, iface: new ethers.Interface(loadAbi(c.artifact, artifactsDir)) }));
  if (contracts.length === 0) throw new Error("The deployment record has none of: " + WATCHED.map((w) => w[0]).join(", "));
  const byAddress = (a) => contracts.find((c) => same(c.address, a));

  const when = (ts) => {
    const d = new Date(Number(ts) * 1000);
    return `${d.toLocaleString("en-AU", { timeZone, dateStyle: "medium", timeStyle: "short" })} (${timeZone}) / ${d.toISOString().slice(0, 16).replace("T", " ")} UTC`;
  };
  const inHours = (secs) => (secs >= DAY ? `${(secs / DAY).toFixed(1)} days` : `${(Math.max(0, secs) / 3600).toFixed(1)} hours`);

  function loadState() {
    return fs.existsSync(o.statePath) ? JSON.parse(fs.readFileSync(o.statePath, "utf8")) : null;
  }
  function saveState(s) { fs.writeFileSync(o.statePath, JSON.stringify(s, null, 2)); }

  function recordedPending() {
    if (!fs.existsSync(pendingPath)) return [];
    const all = JSON.parse(fs.readFileSync(pendingPath, "utf8"));
    return Array.isArray(all[o.network]) ? all[o.network] : [];
  }

  /** Decodes `data` as a call on contract `c`; null if it isn't one. */
  function decodeCall(c, data) {
    try {
      const p = c.iface.parseTransaction({ data });
      return p ? { method: p.name, text: `${p.name}(${describeArgs(p.fragment.inputs, p.args)})` } : null;
    } catch { return null; }
  }

  /** What an ActionQueued event announces, and whether our scripts recorded it. */
  async function describeAnnouncement(c, id, txHash) {
    const tx = await o.provider.getTransaction(txHash);
    let data = null, via = "";
    if (tx && same(tx.to, c.address)) {
      data = tx.data;
    } else if (tx) {
      try {
        const s = SAFE_IFACE.parseTransaction({ data: tx.data });
        if (s && same(s.args.to, c.address)) { data = s.args.data; via = ` (through Safe ${tx.to})`; }
      } catch { /* not a Safe call */ }
    }
    const from = tx ? tx.from : "unknown";
    const rec = recordedPending().find((p) => same(p.id, id) && same(p.target, c.address));
    const recDesc = rec ? (decodeCall(c, rec.data)?.text || rec.method) : null;

    const call = data ? decodeCall(c, data) : null;
    if (call && call.method !== "queueAction") {
      // A self-describing announcement (queueAdminWithdraw, queueSetVaultFactory, ...).
      return { label: call.text.replace(/^queue(\w)/, (m, ch) => ch.toLowerCase()), expected: !!rec, from, via };
    }
    if (rec) return { label: `${rec.label}: ${recDesc}`, expected: true, from, via };
    return {
      label: `a change identified only by its fingerprint ${id}. Its content is not in our record, so it cannot be decoded here`,
      expected: false, from, via,
    };
  }

  // Many RPC plans limit how many blocks one log search may cover (Alchemy's free plan: 10).
  // On a refusal, search a smaller range, down to 10 blocks, and keep the smaller size.
  let chunk = BLOCK_CHUNK;
  async function getLogs(fromBlock, toBlock) {
    for (;;) {
      try {
        return { logs: await o.provider.getLogs({ address: contracts.map((c) => c.address), fromBlock, toBlock }), toBlock };
      } catch (e) {
        if (toBlock - fromBlock + 1 <= MIN_CHUNK) throw e;
        chunk = Math.max(MIN_CHUNK, Math.floor((toBlock - fromBlock + 1) / 5));
        toBlock = fromBlock + chunk - 1;
      }
    }
  }

  async function scan(from, to, s, quiet) {
    for (let start = from; start <= to;) {
      const r = await getLogs(start, Math.min(to, start + chunk - 1));
      const logs = r.logs, end = r.toBlock;
      for (const lg of logs) {
        const c = byAddress(lg.address);
        let ev;
        try { ev = c.iface.parseLog(lg); } catch { continue; }
        if (!ev) continue;
        const key = ev.name.startsWith("Action") ? `${c.address.toLowerCase()}:${ev.args[0]}` : null;
        if (ev.name === "ActionQueued") {
          const id = ev.args.id, executableAt = Number(ev.args.executableAt);
          const d = await describeAnnouncement(c, id, lg.transactionHash);
          s.pending[key] = { contract: c.name, id, label: d.label, expected: d.expected, executableAt, lapsesAt: executableAt + EXECUTION_WINDOW, reminded: false };
          if (!quiet) {
            await say((d.expected ? "📣 Announced" : "🚨 ANNOUNCED, NOT IN OUR SCRIPTS' RECORD") +
              ` on ${c.name}: ${d.label}.\nBy ${d.from}${d.via}. Executable from ${when(executableAt)}; lapses if not executed by ${when(executableAt + EXECUTION_WINDOW)}.` +
              (d.expected ? "" : "\nIf nobody on the team proposed this, cancel it from the operator Safe before it matures."));
          }
        } else if (ev.name === "ActionCancelled" || ev.name === "ActionExecuted") {
          const p = s.pending[key];
          delete s.pending[key];
          if (!quiet) {
            await say(`${ev.name === "ActionExecuted" ? "✅ Executed" : "✖️ Cancelled"} on ${c.name}: ${p ? p.label : `announcement ${ev.args.id}`}.`);
          }
        } else if (/TransferStarted$/.test(ev.name) && ev.args.to === ethers.ZeroAddress) {
          if (!quiet) await say(`⚙️ ${c.name}: the pending ${ev.name.startsWith("Owner") ? "owner" : "operator"} nomination was withdrawn.`);
        } else if (Object.prototype.hasOwnProperty.call(INSTANT_EVENTS, ev.name) && !quiet) {
          await say(`${INSTANT_EVENTS[ev.name] ? "🚨" : "⚙️"} ${c.name}: ${ev.name}(${describeArgs(ev.fragment.inputs, ev.args)}). Not timelocked: already in effect.`);
        }
      }
      start = end + 1;
    }
  }

  /** Announcements our scripts recorded that are still queued on chain (first run). */
  async function seedFromRecord(s) {
    for (const p of recordedPending()) {
      const c = byAddress(p.target);
      if (!c) continue;
      const key = `${c.address.toLowerCase()}:${p.id}`;
      if (s.pending[key]) continue;
      const k = new ethers.Contract(c.address, ["function queuedAt(bytes32) view returns (uint256)", "function timelockDelay() view returns (uint256)"], o.provider);
      const q = Number(await k.queuedAt(p.id));
      if (q === 0) continue;
      const executableAt = q + Number(await k.timelockDelay());
      s.pending[key] = { contract: c.name, id: p.id, label: `${p.label}: ${decodeCall(c, p.data)?.text || p.method}`, expected: true, executableAt, lapsesAt: executableAt + EXECUTION_WINDOW, reminded: false };
    }
  }

  /** One check. Returns the number of alerts it caused. */
  async function poll() {
    const latest = await o.provider.getBlockNumber();
    const now = Number((await o.provider.getBlock(latest)).timestamp);
    let s = loadState();
    const firstRun = !s;
    if (firstRun) {
      let from = o.fromBlock;
      if (from === undefined) {
        // Look back LOOKBACK_SECONDS, estimating the block time from the last 1,000 blocks.
        const back = Math.min(1000, latest);
        const earlier = Number((await o.provider.getBlock(latest - back)).timestamp);
        const perBlock = back > 0 && now > earlier ? (now - earlier) / back : 12;
        from = Math.max(0, latest - Math.ceil(LOOKBACK_SECONDS / perBlock));
      }
      s = { network: o.network, lastBlock: from - 1, pending: {}, lastDailyAt: now };
    }
    let lookbackNote = "";
    if (firstRun) {
      // Find how many blocks this RPC searches at once, then keep the look-back to at most
      // FIRST_RUN_BUDGET searches, so a restrictive RPC does not hold up the first start for hours.
      chunk = BLOCK_CHUNK;
      await getLogs(Math.max(0, latest - BLOCK_CHUNK + 1), latest);
      const earliest = Math.max(0, latest - chunk * FIRST_RUN_BUDGET + 1);
      if (s.lastBlock + 1 < earliest) {
        lookbackNote = `\nThis RPC searches only ${chunk} blocks at a time, so the look-back covers blocks ${earliest} to ${latest}, ` +
          `not the full 16 days. Announcements our scripts recorded are listed from the record; one made outside our scripts ` +
          `before block ${earliest} would not be: check the contracts on the block explorer.`;
        s.lastBlock = earliest - 1;
      }
      await scan(s.lastBlock + 1, latest, s, true);
      await seedFromRecord(s);
    } else if (latest > s.lastBlock) {
      await scan(s.lastBlock + 1, latest, s, false);
    }
    s.lastBlock = latest;

    // Reminders and lapses, against chain time.
    for (const [key, p] of Object.entries(s.pending)) {
      if (now > p.lapsesAt) {
        if (!firstRun) await say(`⌛ Lapsed on ${p.contract} (not executed within 14 days; it would have to be announced again): ${p.label}.`);
        delete s.pending[key];
      } else if (!p.reminded && p.executableAt - now <= REMIND_BEFORE) {
        p.reminded = true;
        if (!firstRun) {
          await say((p.executableAt <= now ? "⏰ Now executable" : `⏰ Executable in ${inHours(p.executableAt - now)}`) +
            ` on ${p.contract}: ${p.label}${p.expected ? "" : " — 🚨 NOT IN OUR SCRIPTS' RECORD"}.`);
        }
      }
    }

    const pend = Object.values(s.pending);
    const list = pend.map((p) => `• ${p.expected ? "" : "🚨 "}${p.contract}: ${p.label} — executable ${p.executableAt <= now ? "now" : `in ${inHours(p.executableAt - now)}`}`).join("\n");
    if (firstRun) {
      await say(`Started watching ${contracts.map((c) => c.name).join(", ")} from block ${latest}. ` +
        (pend.length ? `${pend.length} announcement(s) pending:\n${list}` : "No announcements pending.") + lookbackNote);
    } else if (now - s.lastDailyAt >= DAY) {
      s.lastDailyAt = now;
      await say(`Still watching, block ${latest}. ` + (pend.length ? `${pend.length} announcement(s) pending:\n${list}` : "No announcements pending."));
    }
    saveState(s);
    return s;
  }

  /** poll() with failure counting, as the long-running loop uses it. */
  const health = { failures: 0 };
  async function tick() {
    try {
      await poll();
      if (health.failures >= ALERT_AFTER_FAILURES) await say(`Recovered after ${health.failures} failed checks.`);
      health.failures = 0;
      return true;
    } catch (e) {
      health.failures++;
      (o.log || console.error)(`[check failed ${health.failures}] ${e.shortMessage || e.message}`);
      if (health.failures === ALERT_AFTER_FAILURES) {
        await say(`⚠️ ${health.failures} checks failed in a row. Announcements are NOT being watched until this clears. Last error: ${e.shortMessage || e.message}`);
      }
      return false;
    }
  }

  return { poll, tick, health };
}

async function main() {
  const network = process.env.WATCH_NETWORK;
  if (!network || !NETWORKS[network]) {
    throw new Error(`Set WATCH_NETWORK to one of: ${Object.keys(NETWORKS).join(", ")}`);
  }
  const { envFileFor } = require("./lib/production-env");
  require("dotenv").config({ path: envFileFor(network, ROOT) });
  const args = process.argv.slice(2);
  if (args.includes("--test-alert")) {
    await sendTelegram(`[Covenza watch · ${network}] Test message: alerts are working.`);
    return;
  }

  const net = NETWORKS[network];
  const rpc = process.env[net.rpcEnv] || net.rpcDefault;
  if (!rpc) throw new Error(`No RPC URL: set ${net.rpcEnv} in ${path.basename(envFileFor(network, ROOT))}.`);
  const addressesPath = process.env.ADDRESSES_FILE || path.join(ROOT, "deployed-addresses.json");
  const record = JSON.parse(fs.readFileSync(addressesPath, "utf8"))[network];
  if (!record) throw new Error(`No deployment recorded for "${network}" in ${addressesPath}.`);

  // Kept in cache/, which git already ignores. If cache/ is cleared (npx hardhat clean), the next
  // start is a first run again: it looks back 16 days and sends a fresh summary, so nothing is lost.
  const stateDir = path.join(ROOT, "cache");
  fs.mkdirSync(stateDir, { recursive: true });
  const watcher = createWatcher({
    provider: new ethers.JsonRpcProvider(rpc),
    record, network,
    statePath: path.join(stateDir, `timelock-watch-state.${network}.json`),
    send: (t) => sendTelegram(t),
    fromBlock: process.env.WATCH_FROM_BLOCK ? Number(process.env.WATCH_FROM_BLOCK) : undefined,
    timeZone: process.env.WATCH_TIMEZONE,
  });

  if (args.includes("--once")) {
    const ok = await watcher.tick();
    if (!ok) process.exitCode = 1;
    return;
  }
  const interval = Number(process.env.WATCH_INTERVAL_SECONDS || 300) * 1000;
  let stopping = false;
  for (const sig of ["SIGINT", "SIGTERM"]) {
    process.on(sig, async () => {
      if (stopping) return;
      stopping = true;
      await sendTelegram(`[Covenza watch · ${network}] Stopped (${sig}). Announcements are not being watched.`);
      process.exit(0);
    });
  }
  for (;;) {
    await watcher.tick();
    await new Promise((r) => setTimeout(r, interval));
  }
}

if (require.main === module) {
  main().catch(async (e) => {
    console.error(e.message || e);
    await sendTelegram(`[Covenza watch · ${process.env.WATCH_NETWORK || "?"}] Watcher exited: ${e.message || e}`);
    process.exitCode = 1;
  });
}

module.exports = { createWatcher, sendTelegram, watchedContracts, INSTANT_EVENTS, NETWORKS };
