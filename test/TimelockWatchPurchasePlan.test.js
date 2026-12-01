const { expect } = require("chai");
const { time } = require("@nomicfoundation/hardhat-toolbox/network-helpers");
const { ethers } = require("hardhat");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { listPurchasePlanAssets } = require("../scripts/deploy-purchase-plan");
const { readPending, writePending } = require("../scripts/lib/timelock");
const { createWatcher, watchedContracts, INSTANT_EVENTS } = require("../scripts/timelock-watch");
const { setupPurchasePlan } = require("./helpers/purchasePlanSetup");

/**
 * Purchase Plan build step 6b-2: the timelock watcher (security review S4)
 * covers the Purchase Plan too. Deployed by the real deploy-purchase-plan.js;
 * Telegram is replaced by a list.
 *
 * In order, as one story: the first summary lists the deployment's pending
 * announcements, all in our record; they execute, and the aggregator's
 * approval raises 🚨; the asset listings are announced and executed; a
 * change announced outside our scripts raises 🚨; the instant changes (a
 * delisting, a lower maximum rate, a nomination) are reported.
 */
describe("timelock-watch.js watches the Purchase Plan too (build step 6b-2)", function () {
  this.timeout(900_000);
  const NET = "hardhat";
  const DELAY = 2 * 86400;
  let deployer, outsider, s, record, statePath, watcher, msgs;

  const newMsgs = async () => { const n = msgs.length; await watcher.poll(); return msgs.slice(n); };

  before(async function () {
    [deployer, , , , outsider] = await ethers.getSigners();
    s = await setupPurchasePlan({ ethers, deployer, network: NET, delay: DELAY, keepPending: true });
    record = s.readRecord();
    statePath = path.join(os.tmpdir(), `covenza-watch-state-pp-${Date.now()}.json`);
    msgs = [];
    watcher = createWatcher({ provider: ethers.provider, record, network: NET, statePath, send: async (t) => { msgs.push(t); }, fromBlock: 0 });
  });

  after(function () {
    s.cleanup();
    if (fs.existsSync(statePath)) fs.unlinkSync(statePath);
  });

  it("watches the Purchase Plan's registry, reserve, identity registry, price module, swap module, settings and factory", function () {
    expect(watchedContracts(record).map((c) => c.name)).to.deep.equal([
      "Purchase Plan AssetRegistry", "Purchase Plan InsurancePool", "Purchase Plan KYCRegistry",
      "Purchase Plan PriceRouter", "Purchase Plan SwapExecutor", "Purchase Plan PlanAssetSettings", "Purchase Plan PurchasePlanFactory"]);
    // Beside a carry deployment, the shared identity registry is watched once, under its carry name.
    const pp = record.purchasePlan;
    const withCarry = { assetRegistry: ethers.Wallet.createRandom().address, insurancePool: ethers.Wallet.createRandom().address,
      kycRegistry: pp.kycRegistry, vaultFactory: ethers.Wallet.createRandom().address, purchasePlan: pp };
    const names = watchedContracts(withCarry).map((c) => c.name);
    expect(names).to.include("KYCRegistry").and.to.not.include("Purchase Plan KYCRegistry");
    expect(names.filter((n) => n.startsWith("Purchase Plan"))).to.have.length(6);
  });

  it("knows the Purchase Plan's instant events, and a treasury change is urgent", function () {
    for (const e of ["AssetTermsSet", "AssetDelisted", "PlanTermsSet", "MaxAprSet", "RequiredClaimsSet"]) expect(INSTANT_EVENTS[e], e).to.equal(false);
    expect(INSTANT_EVENTS.TreasurySet).to.equal(true);
  });

  it("first run: one summary of the deployment's pending announcements, all in our record, the aggregator and reserve wiring among them", async function () {
    const m = await newMsgs();
    expect(m).to.have.length(1);
    expect(m[0]).to.match(/Started watching Purchase Plan AssetRegistry, Purchase Plan InsurancePool/);
    expect(m[0]).to.match(/Purchase Plan SwapExecutor: aggregator Test aggregator/);
    expect(m[0]).to.match(/Purchase Plan InsurancePool: setVaultFactory/);
    expect(m[0]).to.not.match(/🚨/);
    console.log("      [" + m[0].split("\n")[0] + "]");
  });

  it("after 2 days they execute: each is reported, and the aggregator's approval raises 🚨", async function () {
    await time.increase(DELAY + 60);
    await s.refreshFeeds();
    await s.executePending();
    const m = await newMsgs();
    expect(m.filter((x) => /✅ Executed on Purchase Plan InsurancePool/.test(x)).length).to.be.at.least(1);
    expect(m.some((x) => /🚨 Purchase Plan SwapExecutor: AggregatorAdded\(target 0x/.test(x))).to.equal(true);
  });

  it("listing an asset: announced on the settings, then executed, then reported as set", async function () {
    await listPurchasePlanAssets({ ethers, deployer, network: NET, record: record.purchasePlan, chain: s.chain, log: () => {} });
    let m = await newMsgs();
    const announced = m.filter((x) => /📣 Announced on Purchase Plan PlanAssetSettings: list cbBTC/.test(x));
    expect(announced, m.join("\n")).to.have.length(1);
    expect(announced[0]).to.match(/Executable from/);
    await time.increase(DELAY + 60);
    await s.refreshFeeds();
    await listPurchasePlanAssets({ ethers, deployer, network: NET, record: record.purchasePlan, chain: s.chain, log: () => {} });
    m = await newMsgs();
    expect(m.some((x) => /✅ Executed on Purchase Plan PlanAssetSettings: list cbBTC/.test(x))).to.equal(true);
    expect(m.some((x) => /⚙️ Purchase Plan PlanAssetSettings: AssetTermsSet\(/.test(x))).to.equal(true);
  });

  it("🚨 a change announced outside our scripts: flagged as not in our record", async function () {
    const p = await s.d.settings.planTerms();
    const looser = { gracePeriod: p.gracePeriod, lateFee: p.lateFee, inKindWait: p.inKindWait,
      bountyRatePerHourBps: p.bountyRatePerHourBps, bountyCapBps: p.bountyCapBps, protocolFeeBps: 5000 };
    const data = s.d.settings.interface.encodeFunctionData("setPlanTerms", [looser]);
    await s.d.settings.queueAction(ethers.keccak256(data));              // straight to the contract
    const m = await newMsgs();
    expect(m).to.have.length(1);
    expect(m[0]).to.match(/🚨 ANNOUNCED, NOT IN OUR SCRIPTS' RECORD on Purchase Plan PlanAssetSettings/);
    expect(m[0]).to.match(/cancel it from the operator Safe before it matures/);
  });

  it("reports instant changes: a delisting and a lower maximum rate (⚙️), an operator nominated on the factory (🚨)", async function () {
    await s.d.settings.delist(s.weth);
    await s.d.factory.setMaxAprBps(1500);
    await s.d.factory.transferOperator(outsider.address);
    const m = await newMsgs();
    expect(m.some((x) => /⚙️ Purchase Plan PlanAssetSettings: AssetDelisted\(/.test(x))).to.equal(true);
    expect(m.some((x) => /⚙️ Purchase Plan PurchasePlanFactory: MaxAprSet\(/.test(x))).to.equal(true);
    expect(m.some((x) => /🚨 Purchase Plan PurchasePlanFactory: OperatorTransferStarted\(/.test(x) && x.includes(outsider.address))).to.equal(true);
  });

  it("sends nothing when nothing has happened, and nothing to the chain", async function () {
    const block = await ethers.provider.getBlockNumber();
    expect(await newMsgs()).to.have.length(0);
    expect(await ethers.provider.getBlockNumber()).to.equal(block);
    const p = readPending(); p[NET] = []; writePending(p);
  });
});
