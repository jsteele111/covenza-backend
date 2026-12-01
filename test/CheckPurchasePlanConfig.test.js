const { expect } = require("chai");
const { time } = require("@nomicfoundation/hardhat-toolbox/network-helpers");
const { ethers } = require("hardhat");
const { checkPurchasePlanConfig, reportPurchasePlan, MANUAL_ITEMS } = require("../scripts/check-purchase-plan-config");
const { sendOrQueue, readPending, writePending } = require("../scripts/lib/timelock");
const { setupPurchasePlan } = require("./helpers/purchasePlanSetup");

/**
 * Purchase Plan build step 6b-2: scripts/check-purchase-plan-config.js.
 *
 * A Purchase Plan deployed and listed by the real deploy-purchase-plan.js over
 * real Uniswap V3 pools (about $50M each side) and Uniswap's real QuoterV2;
 * then the checker is run on it as each thing is changed.
 */
describe("check-purchase-plan-config.js: the Purchase Plan against its record and the listing standard", function () {
  this.timeout(900_000);
  const NET = "hardhat";
  const DELAY = 3600;
  const POOL = { target: ethers.ZeroAddress, data: "0x" };
  let deployer, buyer, lender, s, record;

  const run = async (rec = record) => checkPurchasePlanConfig({ ethers, runner: ethers.provider, record: rec });
  const byId = (r, id) => r.checks.find((c) => c.id === id);
  const failed = (r) => r.checks.filter((c) => !c.ok).map((c) => c.id);
  const copy = (x) => JSON.parse(JSON.stringify(x));

  before(async function () {
    [deployer, buyer, lender] = await ethers.getSigners();
    s = await setupPurchasePlan({ ethers, deployer, buyer, lender, network: NET, delay: DELAY });
    record = s.readRecord();
  });
  after(() => s.cleanup());
  beforeEach(async () => s.refreshFeeds());

  it("before the reserve is funded, only the reserve check fails: it holds less than one largest plan's reserve limit", async function () {
    const r = await run();
    expect(failed(r)).to.deep.equal(["P5"]);
    expect(byId(r, "P5").detail).to.contain("holds 0 USDC, less than one largest").and.contain("5,000 USDC").and.contain("fund it before launch");
  });

  it("once funded, every check passes: separation, wiring, terms, reserve, prices, and the listing standard for cbBTC and WETH", async function () {
    await s.usdc.mint(deployer.address, s.USDC(1_000_000));
    await s.usdc.approve(s.d.reserve, ethers.MaxUint256);
    await s.d.reserve.fund(s.usdc, s.USDC(100_000));
    const r = await run();
    expect(failed(r)).to.deep.equal([]);
    expect(r.ok).to.equal(true);
    expect(r.checks.map((c) => c.id)).to.deep.equal(["P1", "P2", "P3", "P4", "P5", "P6",
      "L3 cbBTC", "L4 cbBTC", "L5 cbBTC", "L9 cbBTC", "L3 WETH", "L4 WETH", "L5 WETH", "L9 WETH"]);
    expect(byId(r, "P3").detail).to.contain("3 instalments every 7 days; grace 2 days; late fee 10 USDC").and.contain("maximum rate 20%")
      .and.contain("revoked identity: default-pay-surplus");
    expect(byId(r, "P5").detail).to.contain("holds 100,000 USDC");
    expect(byId(r, "L3 cbBTC").detail).to.contain("BTC / USD");
    // Ten times the largest plan ($500,000) into a $50M pool: about 1%, under the 2% limit.
    const exit = byId(r, "L4 cbBTC").detail;
    expect(exit).to.match(/selling 10x the largest plan \(500,000 USDC\) returns [\d,.]+ USDC: cost 1(\.\d+)?%/);
    expect(byId(r, "L5 WETH").detail).to.contain("Test aggregator");
    console.log("      [" + exit + "]");
  });

  it("prints the listing standard's other items to confirm for each asset, not counted as passing", async function () {
    const r = await run();
    expect(r.manual.map((m) => m.asset)).to.deep.equal(["cbBTC", "WETH"]);
    const lines = [];
    reportPurchasePlan(r, (l) => lines.push(l));
    const text = lines.join("\n");
    expect(text).to.contain("All checks pass.");
    expect(text).to.contain("TO CONFIRM IN EACH ASSET'S LISTING MEMO");
    for (const i of MANUAL_ITEMS) expect(text).to.contain(`[ ] ${i}`);
    expect(text).to.contain("8. Legal");
  });

  it("checks every plan is on the Purchase Plan reserve, and sends nothing to the chain", async function () {
    await s.usdc.mint(lender.address, s.USDC(100_000));
    await s.usdc.mint(buyer.address, s.USDC(100_000));
    await s.usdc.connect(lender).approve(s.d.factory, s.USDC(50_000));
    await s.usdc.connect(buyer).approve(s.d.factory, ethers.MaxUint256);
    const tx = await s.d.factory.connect(lender).postOffer(s.cbbtc, 1200, s.USDC(1_000), s.USDC(42_500), s.USDC(50_000), 30 * 86400, true);
    const offerId = s.d.factory.interface.parseLog((await tx.wait()).logs.find((l) => l.address === s.d.factory.target)).args.id;
    await s.d.factory.connect(buyer).startPlan(offerId, s.USDC(10_000), POOL, 1n);

    const block = await ethers.provider.getBlockNumber();
    const nonce = await ethers.provider.getTransactionCount(deployer.address);
    const r = await run();
    expect(byId(r, "P2").ok).to.equal(true);
    expect(byId(r, "P2").detail).to.contain("1 plan(s), all on the Purchase Plan reserve");
    expect(await ethers.provider.getBlockNumber()).to.equal(block);
    expect(await ethers.provider.getTransactionCount(deployer.address)).to.equal(nonce);
  });

  it("a tightening passes the record check, but a down payment off the 5% steps fails listing standard 9", async function () {
    const t = await s.d.settings.assetTerms(s.cbbtc);
    const next = { listed: true, downPaymentBps: 1700, protectionFeeBps: t.protectionFeeBps, reserveLimitBps: t.reserveLimitBps,
      maxPlanValue: t.maxPlanValue, openPlanCap: t.openPlanCap };
    await s.d.settings.setAssetTerms(s.cbbtc, next);                     // tightening: instant
    let r = await run();
    expect(failed(r)).to.deep.equal(["L9 cbBTC"]);
    expect(byId(r, "L9 cbBTC").detail).to.equal("17%: not a whole step of 5%");
    await s.d.settings.setAssetTerms(s.cbbtc, { ...next, downPaymentBps: 2000 });
    r = await run();
    expect(failed(r)).to.deep.equal([]);
    expect(byId(r, "P4").detail).to.contain("cbBTC: 20% down");
  });

  it("a feed gone quiet fails the price checks: that token cannot be priced, so new plans and sales wait", async function () {
    await time.increase(2 * 3600 + 60);
    await s.feeds.USDC.setAnswer(await s.feeds.USDC.answer());
    await s.feeds.cbBTC.setAnswer(await s.feeds.cbBTC.answer());       // only ETH / USD is left stale
    const r = await run();
    expect(failed(r)).to.include.members(["P6", "L3 WETH"]);
    expect(byId(r, "P6").detail).to.contain("WETH cannot be priced now");
    expect(byId(r, "L3 WETH").detail).to.match(/latest update is \d+s old, older than its 7200s limit/);
    expect(failed(r)).to.not.include("L3 cbBTC");
  });

  it("a largest plan raised through the timelock fails the record check and the exit-depth test (selling 10x costs over 2%)", async function () {
    const t = await s.d.settings.assetTerms(s.weth);
    const big = { listed: true, downPaymentBps: t.downPaymentBps, protectionFeeBps: t.protectionFeeBps, reserveLimitBps: t.reserveLimitBps,
      maxPlanValue: s.USDC(2_000_000), openPlanCap: s.USDC(2_000_000) };
    expect(await sendOrQueue(s.d.settings, "setAssetTerms", [await s.weth.getAddress(), big], { network: NET, label: "raise WETH largest plan", log: () => {} }))
      .to.equal("queued");
    await time.increase(DELAY + 1);
    await s.refreshFeeds();
    await s.executePending();
    const r = await run();
    expect(failed(r)).to.include.members(["P4", "L4 WETH"]);
    expect(byId(r, "P4").detail).to.contain("WETH largest plan 2,000,000 USDC, above the recorded 50,000 USDC");
    expect(byId(r, "L4 WETH").detail).to.match(/selling 10x the largest plan \(20,000,000 USDC\) returns [\d,.]+ USDC: cost \d+(\.\d+)?%, over the 2% limit/);
    console.log("      [" + byId(r, "L4 WETH").detail.slice(0, 150) + "…]");
    // Put it back: lowering is a tightening, so instant.
    await s.d.settings.setAssetTerms(s.weth, { ...big, maxPlanValue: s.USDC(50_000), openPlanCap: s.USDC(500_000) });
    expect(failed(await run())).to.deep.equal([]);
  });

  it("an asset listed outside the record, a missing quoter, and a shared reserve are each caught", async function () {
    const noWeth = copy(record);
    delete noWeth.purchasePlan.assetTerms.WETH;
    let r = await run(noWeth);
    expect(byId(r, "P4").ok).to.equal(false);
    expect(byId(r, "P4").detail).to.contain(`${await s.weth.getAddress()} is listed but is not in the record`);

    const noQuoter = copy(record);
    noQuoter.purchasePlan.uniswap.quoterV2 = null;
    r = await run(noQuoter);
    expect(byId(r, "L4 cbBTC").ok).to.equal(false);
    expect(byId(r, "L4 cbBTC").detail).to.contain("no QuoterV2 address in the record");

    const shared = copy(record);
    shared.routed = { assetRegistry: ethers.Wallet.createRandom().address, insurancePool: record.purchasePlan.insurancePool,
      vaultFactory: ethers.Wallet.createRandom().address };
    r = await run(shared);
    expect(byId(r, "P1").ok).to.equal(false);
    expect(byId(r, "P1").detail).to.contain("IS the routed protection reserve").and.contain("stop and investigate");
  });

  it("a draw share below 100% fails the reserve check (the Purchase Plan pays draws in order until empty)", async function () {
    // Every draw-share change waits on the timelock (audited reserve).
    expect(await sendOrQueue(s.d.reserve, "setMaxDrawShareBps", [500], { network: NET, label: "draw share 5%" })).to.equal("queued");
    await time.increase(DELAY + 1);
    await s.refreshFeeds();
    await s.executePending();
    const r = await run();
    expect(failed(r)).to.deep.equal(["P5"]);
    expect(byId(r, "P5").detail).to.contain("draw share 5%");
    const p = readPending(); p[NET] = []; writePending(p);
  });

  it("block-time rule: on a chain making several blocks a second, 1801 history slots no longer cover 30 minutes", async function () {
    await ethers.provider.send("hardhat_mine", ["0xc8", "0x0"]);         // 200 blocks in the same second
    await s.refreshFeeds();
    const r = await run();
    expect(byId(r, "L4 cbBTC").ok).to.equal(false);
    expect(byId(r, "L4 cbBTC").detail).to.match(/1801 history slots cover \d+s at 0\.\d+s a block, less than the 1800s window \(block-time rule\)/);
  });
});
