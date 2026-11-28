const { expect } = require("chai");
const { time } = require("@nomicfoundation/hardhat-toolbox/network-helpers");
const { ethers } = require("hardhat");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { setupCarryPool } = require("../scripts/setup-sepolia-carry-pool");
const { deployCarry, loadChainFile } = require("../scripts/deploy-ethereum-carry");
const { deployRouted } = require("../scripts/deploy-routed");
const { readPending, writePending, clearPending } = require("../scripts/lib/timelock");
const { createWatcher, watchedContracts } = require("../scripts/timelock-watch");

/**
 * Security follow-up to the aggregator build (28 Nov 2026): the watcher
 * (security review S4) covers the ROUTED product as well. A carry deployment
 * and a routed deployment sharing its identity registry are made by the real
 * deploy scripts with Ethereum's 2-day timelock; the watcher reads both from
 * one record. Telegram is replaced by a list.
 *
 * It found a bug in the pending record (scripts/lib/timelock.js): the same
 * call announced on two contracts has the same id, and the record matched on
 * the id alone, so the routed announcement replaced the carry one. Entries are
 * now matched by contract and id.
 *
 * In order, as one story: the first summary lists both products' pending
 * announcements; the routed announcements execute, and the aggregator's
 * approval raises 🚨; an aggregator announced outside our scripts raises 🚨;
 * removing an aggregator, a size cap and a nomination on the routed
 * contracts are reported.
 */
describe("timelock-watch.js watches the routed product too (security follow-up)", function () {
  this.timeout(600_000);
  const NET = "hardhat";
  const DELAY = 2 * 86400;
  const quiet = () => {};
  let deployer, outsider, chainFile, addressesPath, statePath, record, routed, agg, watcher, msgs;

  const newMsgs = async () => { const n = msgs.length; await watcher.poll(); return msgs.slice(n); };

  before(async function () {
    [deployer, , , , outsider] = await ethers.getSigners();
    const stamp = Date.now();
    chainFile = path.join(os.tmpdir(), `covenza-chain-watch-routed-${stamp}.json`);
    addressesPath = path.join(os.tmpdir(), `covenza-addresses-watch-routed-${stamp}.json`);
    statePath = path.join(os.tmpdir(), `covenza-watch-state-routed-${stamp}.json`);
    const setup = await setupCarryPool({ ethers, deployer, outPath: chainFile, log: quiet });
    await time.increase(1860);
    const carry = await deployCarry({ ethers, deployer, network: NET, chain: loadChainFile(chainFile), timelockDelay: DELAY, addressesPath,
      attesterKey: deployer.address, treasury: deployer.address, log: quiet });

    const Feed = await ethers.getContractFactory("MockChainlinkFeed");
    const ethUsd = await Feed.deploy(8, 3000n * 10n ** 8n);
    const stEthEth = await Feed.deploy(18, ethers.parseEther("1"));
    const rate = await (await ethers.getContractFactory("MockRateSource")).deploy(ethers.parseEther("1.25"));
    agg = await (await ethers.getContractFactory("MockAggregator")).deploy();
    routed = await deployRouted({ ethers, deployer, network: NET, treasury: deployer.address, kycRegistry: await carry.kyc.getAddress(),
      timelockDelay: DELAY, addressesPath, log: quiet,
      chain: { ...setup.chain, chainId: BigInt(setup.chain.chainId),
        wethUsdFeed: { feed: await ethUsd.getAddress(), maxAge: 3600 }, pairCheckFeed: { feed: await stEthEth.getAddress(), maxAge: 86400 },
        rateSource: await rate.getAddress(), rateSelector: ethers.id("stEthPerToken()").slice(0, 10), pairGapBps: 50,
        maxPositionUsd: 1_000_000n * 10n ** 18n,
        aggregators: [{ name: "Test aggregator", target: await agg.getAddress(), spender: await agg.getAddress(), functions: [ethers.id("swap(address,address,uint256)").slice(0, 10)] }] } });
    record = JSON.parse(fs.readFileSync(addressesPath, "utf8"))[NET];
    msgs = [];
    watcher = createWatcher({ provider: ethers.provider, record, network: NET, statePath, send: async (t) => { msgs.push(t); }, fromBlock: 0 });
  });

  after(function () {
    const all = readPending(); delete all[NET]; writePending(all);
    for (const f of [chainFile, addressesPath, statePath]) if (f && fs.existsSync(f)) fs.unlinkSync(f);
  });

  it("watches nine contracts: the carry four, then the routed registry, reserve, factory, PriceRouter and SwapExecutor; the shared identity registry once", function () {
    const names = watchedContracts(record).map((c) => c.name);
    expect(names).to.deep.equal(["AssetRegistry", "InsurancePool", "KYCRegistry", "VaultFactory",
      "Routed AssetRegistry", "Routed InsurancePool", "Routed VaultFactory", "Routed PriceRouter", "Routed SwapExecutor"]);
    expect(watchedContracts({ routed: record.routed }).map((c) => c.name)).to.include("Routed KYCRegistry");   // a routed-only record
  });

  it("the record keeps the SAME call announced on two contracts as two entries (the bug this test found), and clears only the one asked", function () {
    // Both registries announce setOutageConfig(0, 0, 0): identical calls, identical ids.
    const off = (readPending()[NET] || []).filter((p) => p.method === "setOutageConfig");
    expect(off).to.have.length(2);
    expect(off[0].id).to.equal(off[1].id);
    expect(off.map((p) => p.target.toLowerCase()).sort()).to.deep.equal([record.assetRegistry, record.routed.assetRegistry].map((a) => a.toLowerCase()).sort());
    expect(() => clearPending(NET, off[0].id)).to.throw(/needs the contract as well as the id/);
    const saved = readPending();
    clearPending(NET, off[0].id, record.routed.assetRegistry);
    const left = (readPending()[NET] || []).filter((p) => p.method === "setOutageConfig");
    expect(left).to.have.length(1);
    expect(left[0].target.toLowerCase()).to.equal(record.assetRegistry.toLowerCase());
    writePending(saved);                                                // put the record back for the story below
  });

  it("first run: one summary listing both products' five pending announcements, all in our record, the aggregator approval among them", async function () {
    const m = await newMsgs();
    expect(m).to.have.length(1);
    expect(m[0]).to.match(/Started watching AssetRegistry, InsurancePool, KYCRegistry, VaultFactory, Routed AssetRegistry, Routed InsurancePool, Routed VaultFactory, Routed PriceRouter, Routed SwapExecutor/);
    expect(m[0]).to.match(/5 announcement\(s\) pending/);
    expect(m[0]).to.match(/Routed SwapExecutor: aggregator Test aggregator .*addAggregator\(target 0x/);
    expect(m[0]).to.match(/Routed InsurancePool: setVaultFactory/);
    expect(m[0]).to.not.match(/🚨/);
    console.log("      [" + m[0].split("\n")[0] + "]");
  });

  it("after 2 days the announcements execute: each is reported, and the aggregator's approval raises 🚨", async function () {
    await time.increase(DELAY + 60);
    const all = readPending();
    for (const p of all[NET] || []) await (await deployer.sendTransaction({ to: p.target, data: p.data })).wait();
    all[NET] = []; writePending(all);
    const m = await newMsgs();
    expect(m.filter((x) => /✅ Executed on Routed SwapExecutor: aggregator Test aggregator/.test(x))).to.have.length(1);
    expect(m.filter((x) => /✅ Executed on Routed InsurancePool/.test(x))).to.have.length(1);
    const added = m.find((x) => /🚨 Routed SwapExecutor: AggregatorAdded\(target 0x/.test(x));
    expect(added, "an aggregator approval must raise 🚨").to.not.equal(undefined);
    expect(added).to.include(await agg.getAddress());
    console.log("      [" + added.replace(/^\[[^\]]+\] /, "").slice(0, 140) + "…]");
  });

  it("🚨 an aggregator announced outside our scripts: flagged as not in our record", async function () {
    const rogue = await (await ethers.getContractFactory("MockAggregator")).deploy();
    const data = routed.executor.interface.encodeFunctionData("addAggregator", [await rogue.getAddress(), await rogue.getAddress(), [ethers.id("swap(address,address,uint256)").slice(0, 10)]]);
    await routed.executor.queueAction(ethers.keccak256(data));         // straight to the contract, not through our scripts
    const m = await newMsgs();
    expect(m).to.have.length(1);
    expect(m[0]).to.match(/🚨 ANNOUNCED, NOT IN OUR SCRIPTS' RECORD on Routed SwapExecutor/);
    expect(m[0]).to.match(/cancel it from the operator Safe before it matures/);
  });

  it("reports instant changes on the routed contracts: an aggregator removed, a size cap lowered, an operator nominated (🚨)", async function () {
    await routed.executor.removeAggregator(await agg.getAddress());
    await routed.router.setMaxPositionUsd(record.routed.tokens.wstETH, 500_000n * 10n ** 18n);
    await routed.executor.transferOperator(outsider.address);
    const m = await newMsgs();
    expect(m.some((x) => /⚙️ Routed SwapExecutor: AggregatorRemoved\(target 0x/.test(x))).to.equal(true);
    expect(m.some((x) => /⚙️ Routed PriceRouter: MaxPositionSet\(/.test(x))).to.equal(true);
    expect(m.some((x) => /🚨 Routed SwapExecutor: OperatorTransferStarted\(/.test(x) && x.includes(outsider.address))).to.equal(true);
  });

  it("sends nothing when nothing has happened, and nothing to the chain", async function () {
    const block = await ethers.provider.getBlockNumber();
    expect(await newMsgs()).to.have.length(0);
    expect(await ethers.provider.getBlockNumber()).to.equal(block);
  });
});
