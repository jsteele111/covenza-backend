const { expect } = require("chai");
const { time, mine } = require("@nomicfoundation/hardhat-toolbox/network-helpers");
const { ethers } = require("hardhat");
const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");
const { setupCarryPool } = require("../scripts/setup-sepolia-carry-pool");
const { deployCarry, loadChainFile } = require("../scripts/deploy-ethereum-carry");
const { readPending, writePending, sendOrQueue } = require("../scripts/lib/timelock");
const { createWatcher, sendTelegram } = require("../scripts/timelock-watch");

/**
 * Security review S4: scripts/timelock-watch.js against a carry deployment
 * made by the real deploy script with Ethereum's 2-day timelock. Telegram is
 * replaced by a list that records each message (and, in the last tests, by a
 * local web server standing in for Telegram's API).
 *
 * The tests run in order, as one story: start, wait, execute, a recorded
 * announcement, two that are not in our record, instant changes, a restart,
 * a cancellation, lapses, then RPC failures and the Telegram call itself.
 */
describe("timelock-watch.js (security review S4): alerts on admin announcements and changes", function () {
  this.timeout(600_000);
  const NET = "hardhat";
  const DELAY = 2 * 86400;
  const E = ethers.parseEther;
  const quiet = () => {};
  let deployer, outsider, chainFile, addressesPath, statePath, chain, d, record, watcher, msgs, unrecordedId;

  const newMsgs = async (w = watcher) => { const n = msgs.length; await w.poll(); return msgs.slice(n); };
  const make = () => createWatcher({ provider: ethers.provider, record, network: NET, statePath, send: async (t) => { msgs.push(t); }, fromBlock: 0 });

  before(async function () {
    [deployer, , , , outsider] = await ethers.getSigners();
    const stamp = Date.now();
    chainFile = path.join(os.tmpdir(), `covenza-chain-s4-${stamp}.json`);
    addressesPath = path.join(os.tmpdir(), `covenza-addresses-s4-${stamp}.json`);
    statePath = path.join(os.tmpdir(), `covenza-watch-state-s4-${stamp}.json`);
    await setupCarryPool({ ethers, deployer, outPath: chainFile, log: quiet });
    chain = loadChainFile(chainFile);
    await time.increase(1860);
    d = await deployCarry({
      ethers, deployer, network: NET, chain, timelockDelay: DELAY, addressesPath,
      attesterKey: deployer.address, treasury: deployer.address, log: quiet,
    });
    record = JSON.parse(fs.readFileSync(addressesPath, "utf8"))[NET];
    msgs = [];
    watcher = make();
  });

  after(function () {
    const all = readPending();
    delete all[NET];
    writePending(all);
    for (const f of [chainFile, addressesPath, statePath]) if (f && fs.existsSync(f)) fs.unlinkSync(f);
  });

  it("first run: looks back, sends ONE summary listing the deployment's two pending announcements, both in our record", async function () {
    const m = await newMsgs();
    expect(m).to.have.length(1);
    expect(m[0]).to.match(/^\[Covenza watch · hardhat\] Started watching AssetRegistry, InsurancePool, KYCRegistry, VaultFactory/);
    expect(m[0]).to.match(/2 announcement\(s\) pending/);
    expect(m[0]).to.match(/outage detection OFF/);
    expect(m[0]).to.match(/setVaultFactory/);
    expect(m[0]).to.not.match(/🚨/);
    console.log("      [" + m[0].split("\n")[0] + "]");
  });

  it("sends nothing when nothing has happened", async function () {
    expect(await newMsgs()).to.have.length(0);
  });

  it("reminds once when each is due within 24 hours", async function () {
    await time.increase(86400 + 60);
    const m = await newMsgs();
    expect(m.filter((x) => /⏰ Executable in/.test(x))).to.have.length(2);
    expect(await newMsgs()).to.have.length(0);
  });

  it("reports each execution, the changes it made, and a daily 'still watching'", async function () {
    await time.increase(86400);
    for (const p of readPending()[NET]) {
      await (await deployer.sendTransaction({ to: p.target, data: p.data })).wait();   // execute-timelocked.js
    }
    const m = await newMsgs();
    expect(m.filter((x) => /✅ Executed/.test(x))).to.have.length(2);
    expect(m.some((x) => /⚙️ AssetRegistry: OutageConfigUpdated/.test(x))).to.equal(true);
    expect(m.some((x) => /🚨 InsurancePool: VaultFactoryUpdated/.test(x))).to.equal(true);
    expect(m.some((x) => /Still watching, block \d+\. No announcements pending\./.test(x))).to.equal(true);
  });

  it("describes an announcement our scripts made, in plain words", async function () {
    await sendOrQueue(d.reserve, "setDrawCapBps", [2000], { network: NET, label: "raise the draw cap to 20%" });
    const m = await newMsgs();
    expect(m).to.have.length(1);
    expect(m[0]).to.match(/📣 Announced on InsurancePool: raise the draw cap to 20%: setDrawCapBps\(newBps 2000 \(20%\)\)/);
    expect(m[0]).to.match(/Executable from .* UTC; lapses if not executed by/);
    expect(m[0]).to.not.match(/🚨/);
  });

  it("🚨 flags an announcement that is not in our record", async function () {
    const data = d.reserve.interface.encodeFunctionData("setMaxDrawShareBps", [10000]);
    unrecordedId = ethers.keccak256(data);
    await d.reserve.queueAction(unrecordedId);
    const m = await newMsgs();
    expect(m).to.have.length(1);
    expect(m[0]).to.match(/🚨 ANNOUNCED, NOT IN OUR SCRIPTS' RECORD on InsurancePool/);
    expect(m[0]).to.match(new RegExp(`fingerprint ${unrecordedId}`));
    expect(m[0]).to.match(/cancel it from the operator Safe before it matures/);
  });

  it("🚨 decodes and flags a reserve withdrawal nobody recorded, naming the recipient and amount", async function () {
    await d.reserve.queueAdminWithdraw(record.tokens.WETH, outsider.address, E("5"));
    const m = await newMsgs();
    expect(m).to.have.length(1);
    expect(m[0]).to.match(/🚨 ANNOUNCED, NOT IN OUR SCRIPTS' RECORD on InsurancePool: adminWithdraw\(/);
    expect(m[0]).to.include(`to ${outsider.address}`);
    expect(m[0]).to.match(/amount 5\.0 \(raw 5000000000000000000\)/);
  });

  it("alerts on instant changes: an operator nomination (🚨) and a new listing (⚙️)", async function () {
    await d.registry.transferOperator(outsider.address);
    const usdc = await (await ethers.getContractFactory("MockERC20")).deploy("USD Coin (mock)", "USDC", 18);
    await d.registry.addAssetWithTier(await usdc.getAddress(), 0, 0);
    const m = await newMsgs();
    expect(m.some((x) => /🚨 AssetRegistry: OperatorTransferStarted\(.*to 0x/.test(x) && x.includes(outsider.address))).to.equal(true);
    expect(m.some((x) => /⚙️ AssetRegistry: AssetAdded/.test(x))).to.equal(true);
    await d.registry.cancelOperatorTransfer();
  });

  it("after a restart, repeats nothing and misses nothing: a cancellation is reported by the new process", async function () {
    msgs.push("(restart)");
    watcher = make();
    const first = await newMsgs();   // only what happened since the last check: the nomination being withdrawn
    expect(first).to.have.length(1);
    expect(first[0]).to.match(/⚙️ AssetRegistry: the pending operator nomination was withdrawn/);
    expect(await newMsgs()).to.have.length(0);
    await d.reserve.cancelAction(unrecordedId);
    const m = await newMsgs();
    expect(m).to.have.length(1);
    expect(m[0]).to.match(/✖️ Cancelled on InsurancePool: a change identified only by its fingerprint/);
  });

  it("reports announcements that lapse unexecuted after the 14-day window", async function () {
    await time.increase(DELAY + 14 * 86400 + 60);
    const m = await newMsgs();
    const lapsed = m.filter((x) => /⌛ Lapsed on InsurancePool/.test(x));
    expect(lapsed).to.have.length(2);
    expect(lapsed.some((x) => /draw cap/.test(x))).to.equal(true);
    expect(lapsed.some((x) => /adminWithdraw/.test(x))).to.equal(true);
  });

  it("sends nothing to the chain: the block number does not move", async function () {
    await mine(1);
    const before = await ethers.provider.getBlockNumber();
    await watcher.poll();
    expect(await ethers.provider.getBlockNumber()).to.equal(before);
  });

  it("alerts once after three failed checks, and again when it recovers", async function () {
    let down = true;
    const flaky = new Proxy(ethers.provider, {
      get(target, prop) {
        if (prop === "getBlockNumber") return async () => { if (down) throw new Error("RPC down"); return target.getBlockNumber(); };
        const v = target[prop];
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
    const sp = statePath + ".flaky";
    const out = [];
    const w = createWatcher({ provider: flaky, record, network: NET, statePath: sp, send: async (t) => { out.push(t); } });
    for (let i = 0; i < 4; i++) expect(await w.tick()).to.equal(false);
    expect(out.filter((x) => /⚠️ 3 checks failed in a row/.test(x))).to.have.length(1);
    expect(out[0]).to.match(/Announcements are NOT being watched/);
    down = false;
    expect(await w.tick()).to.equal(true);
    expect(out.some((x) => /Recovered after 4 failed checks/.test(x))).to.equal(true);
    fs.unlinkSync(sp);
  });

  it("copes with an RPC that searches only 10 blocks at a time (Alchemy's free plan)", async function () {
    const searches = [];
    const limited = new Proxy(ethers.provider, {
      get(target, prop) {
        if (prop === "getLogs") {
          return async (f) => {
            searches.push(f.toBlock - f.fromBlock + 1);
            if (f.toBlock - f.fromBlock + 1 > 10) throw new Error("Under the Free tier plan, you can make eth_getLogs requests with up to a 10 block range.");
            return target.getLogs(f);
          };
        }
        const v = target[prop];
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
    // An announcement our scripts record, then a stretch of empty blocks so it is beyond a 3,000-block look-back.
    await sendOrQueue(d.reserve, "setDrawCapBps", [1500], { network: NET, label: "draw cap to 15%" });
    await mine(4000);
    const sp = statePath + ".limited";
    const out = [];
    const w = createWatcher({ provider: limited, record, network: NET, statePath: sp, send: async (t) => { out.push(t); } });
    expect(await w.tick()).to.equal(true);
    expect(out).to.have.length(1);
    expect(out[0]).to.match(/This RPC searches only 10 blocks at a time, so the look-back covers blocks \d+ to \d+/);
    expect(out[0]).to.match(/1 announcement\(s\) pending:\n• InsurancePool: draw cap to 15%: setDrawCapBps\(newBps 1500 \(15%\)\)/);
    expect(searches.filter((n) => n > 10).length).to.be.lessThan(5);    // it learnt the limit quickly
    expect(searches.length).to.be.at.most(310);                          // and kept the look-back short

    // From then on, new events are still seen, ten blocks at a time.
    await d.reserve.queueAdminWithdraw(record.tokens.WETH, outsider.address, E("1"));
    await w.tick();
    expect(out.some((x) => /🚨 ANNOUNCED, NOT IN OUR SCRIPTS' RECORD on InsurancePool: adminWithdraw/.test(x))).to.equal(true);
    fs.unlinkSync(sp);
  });

  it("prints why a check failed, so a single run (--once) is never silent", async function () {
    const printed = [];
    const broken = new Proxy(ethers.provider, {
      get(target, prop) {
        if (prop === "getBlockNumber") return async () => { throw new Error("could not detect network"); };
        const v = target[prop];
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
    const w = createWatcher({ provider: broken, record, network: NET, statePath: statePath + ".broken", send: async () => {}, log: (l) => printed.push(l) });
    expect(await w.tick()).to.equal(false);
    expect(printed[0]).to.equal("[check failed 1] could not detect network");
  });

  it("watches a PriceRouter too: a first source (🚨, in effect at once) and a recorded change, decoded field by field", async function () {
    const PR = await ethers.getContractFactory("PriceRouter", { libraries: { UniswapTwap: record.uniswapTwapLibrary } });
    const router = await PR.deploy(deployer.address, record.assetRegistry, DELAY);
    const Feed = await ethers.getContractFactory("MockChainlinkFeed");
    const ethUsd = await Feed.deploy(8, 3000n * 10n ** 8n);
    const withRouter = { ...record, priceRouter: await router.getAddress() };
    const sp = statePath + ".router";
    const out = [];
    const w = createWatcher({ provider: ethers.provider, record: withRouter, network: NET, statePath: sp, send: async (t) => { out.push(t); } });
    await w.poll();                                                    // first run: summary only
    expect(out[0]).to.match(/Started watching AssetRegistry, InsurancePool, KYCRegistry, VaultFactory, PriceRouter/);

    const src = (age) => ({ fixedOne: false, usd: { feed: ethUsd.target, maxAge: age, minAnswer: 0, maxAnswer: 0 }, checkToken: ethers.ZeroAddress, checkGapBps: 0, stockToken: false });
    await router.setTokenSource(record.tokens.WETH, src(3600));        // first setting: immediate
    await w.poll();
    expect(out.some((x) => /🚨 PriceRouter: TokenSourceSet\(token 0x.*feed 0x/.test(x))).to.equal(true);

    await sendOrQueue(router, "setTokenSource", [record.tokens.WETH, src(7200)], { network: NET, label: "WETH feed age limit to 2 hours" });
    const n = out.length;
    await w.poll();
    const m = out.slice(n);
    expect(m).to.have.length(1);
    expect(m[0]).to.match(/📣 Announced on PriceRouter: WETH feed age limit to 2 hours: setTokenSource\(token 0x[0-9a-fA-F]{40}, s \{fixedOne false, usd \{feed 0x[0-9a-fA-F]{40}, maxAge 7200/);
    fs.unlinkSync(sp);
  });

  it("posts to Telegram's sendMessage with the chat id, and only prints when Telegram is not set up", async function () {
    const got = [];
    const server = http.createServer((req, res) => {
      let body = "";
      req.on("data", (c) => { body += c; });
      req.on("end", () => { got.push({ url: req.url, body: JSON.parse(body) }); res.end("{}"); });
    });
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    const env = { TELEGRAM_BOT_TOKEN: "test-token", TELEGRAM_CHAT_ID: "42", TELEGRAM_API_BASE: `http://127.0.0.1:${server.address().port}` };
    expect(await sendTelegram("hello", env, quiet)).to.equal(true);
    server.close();
    expect(got).to.have.length(1);
    expect(got[0].url).to.equal("/bottest-token/sendMessage");
    expect(got[0].body).to.include({ chat_id: "42", text: "hello" });

    const printed = [];
    expect(await sendTelegram("not sent", {}, (...a) => printed.push(a.join(" ")))).to.equal(false);
    expect(printed[0]).to.match(/Telegram not configured/);
  });
});
