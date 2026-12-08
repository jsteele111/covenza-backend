const { expect } = require("chai");
const { time } = require("@nomicfoundation/hardhat-toolbox/network-helpers");
const { ethers } = require("hardhat");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { setupPlanPool } = require("../scripts/setup-sepolia-plan-pool");
const { deployPurchasePlan, listPurchasePlanAssets, loadPlanChainFile, launchFor, LAUNCH } = require("../scripts/deploy-purchase-plan");
const { runPhase } = require("../scripts/plan-demo-sepolia");
const { checkPurchasePlanConfig } = require("../scripts/check-purchase-plan-config");
const { readPending, writePending } = require("../scripts/lib/timelock");
const { transferControl, rolesFor } = require("../scripts/transfer-control");
const { acceptRoles } = require("../scripts/safe-accept-roles");

/**
 * Purchase Plan build step 8: the Sepolia rehearsal scripts, run locally end
 * to end before anything goes to Sepolia. The same order Jamie will run them
 * in, with the 1-hour timelock and the test schedule (3 daily instalments,
 * a 1-day grace; decisions of 3 December 2026).
 */
describe("Sepolia rehearsal for the Purchase Plan, run locally end to end (build step 8)", function () {
  this.timeout(900_000);
  const NET = "hardhat";
  const DELAY = 3600;
  const DAY = 86400;
  let lender, buyer, seller, chainFile, addressesPath, lines;
  const log = (l) => lines.push(l);
  const record = () => JSON.parse(fs.readFileSync(addressesPath, "utf8"))[NET];
  async function executePending() {
    const all = readPending();
    for (const p of all[NET] || []) await (await lender.sendTransaction({ to: p.target, data: p.data })).wait();
    all[NET] = []; writePending(all);
  }
  const phase = (p, extra = {}) => runPhase({ ethers, phase: p, network: NET, addressesPath, log, ...extra });

  before(async function () {
    [lender, buyer, seller] = await ethers.getSigners();
    const stamp = `${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
    chainFile = path.join(os.tmpdir(), `purchase-plan-sepolia-${stamp}.json`);
    addressesPath = path.join(os.tmpdir(), `covenza-addresses-pp-rehearsal-${stamp}.json`);
    const all = readPending(); delete all[NET]; writePending(all);
    lines = [];
  });
  after(function () {
    const all = readPending(); delete all[NET]; writePending(all);
    for (const f of [chainFile, addressesPath]) if (fs.existsSync(f)) fs.unlinkSync(f);
  });

  it("the test schedule: daily instalments and a 1-day grace on a test network, never on production, never below the contracts' limits", function () {
    const t = launchFor({ testSchedule: { instalmentInterval: DAY, gracePeriod: DAY } }, false);
    expect([t.instalmentCount, t.instalmentInterval, t.plan.gracePeriod]).to.deep.equal([3, DAY, DAY]);
    expect(t.plan.lateFeeUnits).to.equal(LAUNCH.plan.lateFeeUnits);
    expect(launchFor({}, true)).to.equal(LAUNCH);
    expect(() => launchFor({ testSchedule: { instalmentInterval: DAY, gracePeriod: DAY } }, true)).to.throw(/refused on a production network/);
    expect(() => launchFor({ testSchedule: { instalmentInterval: 3600, gracePeriod: DAY } }, false)).to.throw(/1 to 31 days/);
    expect(() => launchFor({ testSchedule: { instalmentInterval: DAY, gracePeriod: 3600 } }, false)).to.throw(/1 to 7 days/);
  });

  it("setup-sepolia-plan-pool.js: test tokens, stand-in feeds, our own Uniswap V3 with a 0.05% pool and 1,801 history slots; writes the chain file", async function () {
    const { chain, pool } = await setupPlanPool({ ethers, deployer: lender, outPath: chainFile, log });
    expect((await pool.slot0()).observationCardinality).to.equal(1801n);
    const c = loadPlanChainFile(chainFile);
    expect(c.assets.map((a) => a.symbol)).to.deep.equal(["WETH"]);
    expect(c.aggregators).to.deep.equal([]);
    expect(c.testSchedule).to.deep.equal({ instalmentInterval: DAY, gracePeriod: DAY });
    expect(c.assets[0].terms.maxPlanValue).to.equal(String(65_000n * 10n ** 6n));
    expect(chain.quoterV2).to.match(/^0x[0-9a-fA-F]{40}$/);
    expect(lines.join("\n")).to.contain("wait at least 31 minutes");
  });

  it("deploy-purchase-plan.js reads the chain file: 1-hour timelock, test schedule; the announcements execute after the hour and WETH is listed", async function () {
    await time.increase(1860);   // 30 minutes of price history
    await phase("refresh-feeds").catch(() => {});   // nothing recorded yet: refreshing needs a deployment
    const chain = loadPlanChainFile(chainFile);
    for (const f of [chain.loanAsset.feed.feed, chain.assets[0].feed.feed]) {
      const feed = await ethers.getContractAt("MockDescribedFeed", f);
      await feed.setAnswer(await feed.answer());
    }
    await deployPurchasePlan({ ethers, deployer: lender, network: NET, chain, treasury: lender.address,
      revokedPolicy: "default-pay-surplus", timelockDelay: DELAY, addressesPath, log });
    expect(lines.join("\n")).to.contain("TEST SCHEDULE: 3 instalments every 1 day(s), grace 1 day(s)");
    const r = record().purchasePlan;
    expect(r.launch.instalmentInterval).to.equal(DAY);
    expect(r.launch.plan.gracePeriod).to.equal(DAY);
    const settings = await ethers.getContractAt("PlanAssetSettings", r.planAssetSettings);
    expect(await settings.instalmentInterval()).to.equal(BigInt(DAY));
    expect((await settings.planTerms()).gracePeriod).to.equal(BigInt(DAY));

    await time.increase(DELAY + 1);
    await phase("refresh-feeds");
    await executePending();
    await listPurchasePlanAssets({ ethers, deployer: lender, network: NET, record: record().purchasePlan, chain, log });
    await time.increase(DELAY + 1);
    await phase("refresh-feeds");
    expect(await listPurchasePlanAssets({ ethers, deployer: lender, network: NET, record: record().purchasePlan, chain, log })).to.equal(true);
    expect((await settings.assetTerms(chain.assets[0].address)).listed).to.equal(true);
  });

  it("fund-reserve and grant (the grants wait the hour), then the configuration check passes on the rehearsal deployment, all but the second route (none on Sepolia)", async function () {
    await phase("fund-reserve");
    expect(lines.join("\n")).to.contain("Protection reserve now holds 20000.0 tUSDC");
    await phase("grant");
    await time.increase(DELAY + 1);
    await phase("refresh-feeds");
    await executePending();
    const kyc = await ethers.getContractAt("KYCRegistry", record().purchasePlan.kycRegistry);
    expect(await kyc.isEligible(buyer.address, 7)).to.equal(true);
    expect(await kyc.isEligible(lender.address, 7)).to.equal(true);
    // Every check passes except the second route: no aggregator runs on Sepolia,
    // so the rehearsal buys and sells through the pool only. That is expected there.
    const r = await checkPurchasePlanConfig({ ethers, runner: ethers.provider, record: record() });
    expect(r.checks.filter((c) => !c.ok).map((c) => c.id)).to.deep.equal(["L5 WETH"]);
    expect(r.checks.find((c) => c.id === "L4 WETH").ok).to.equal(true);
  });

  it("open: the lender posts an offer; the buyer starts plans A and B through the pool; both are recorded", async function () {
    await phase("open");
    const demo = record().purchasePlan.demo;
    expect(demo.planA).to.match(/^0x/);
    expect(demo.planB).to.match(/^0x/);
    for (const a of [demo.planA, demo.planB]) {
      const v = await ethers.getContractAt("PurchasePlanVault", a);
      expect(await v.state()).to.equal(1n);   // Active
      expect(await v.assetHeld()).to.be.greaterThan(0n);
      expect((await v.dueDate(2)) - (await v.dueDate(1))).to.equal(BigInt(DAY));
    }
    expect(lines.join("\n")).to.match(/Down payment 500\.0 and fee 6\.0 tUSDC per plan; loan 1500\.0 each/);
  });

  it("pay-off: plan A is paid off and its tWETH delivered; no approval is left behind", async function () {
    const demo = record().purchasePlan.demo;
    const weth = await ethers.getContractAt("MockERC20", record().purchasePlan.tokens.WETH);
    const held = await (await ethers.getContractAt("PurchasePlanVault", demo.planA)).assetHeld();
    const before = await weth.balanceOf(buyer.address);
    await phase("pay-off");
    const v = await ethers.getContractAt("PurchasePlanVault", demo.planA);
    expect(await v.state()).to.equal(2n);   // PaidOff
    expect((await weth.balanceOf(buyer.address)) - before).to.equal(held);
    const usdc = await ethers.getContractAt("MockERC20", record().purchasePlan.tokens.USDC);
    expect(await usdc.allowance(buyer.address, demo.planA)).to.equal(0n);
  });

  it("sell: refused before plan B's grace has ended, with the time it opens; on day 2 the seller sells it through the pool, lender paid in full", async function () {
    expect(await phase("sell")).to.equal(false);
    expect(lines[lines.length - 1]).to.match(/Plan B cannot be sold yet: its grace period ends \d{4}-/);
    const demo = record().purchasePlan.demo;
    const v = await ethers.getContractAt("PurchasePlanVault", demo.planB);
    await time.increaseTo((await v.dueDate(1)) + BigInt(DAY) + 3600n);
    expect(await phase("sell")).to.equal(true);
    expect(await v.state()).to.equal(3n);   // Sold
    const s = await v.sale();
    expect(s.lenderFromSale).to.equal(s.owedToLender);
    expect(s.reserveDrawn).to.equal(0n);
    expect(s.soldBy).to.equal(seller.address);
    expect(lines[lines.length - 1]).to.match(/^Plan B: Sold for [\d.]+ tUSDC\. Lender [\d.]+ \(owed [\d.]+\), reserve 0\.0/);
  });

  it("sell with PLAN (6 Dec 2026): refuses a non-address, an address that is not a plan, and a closed plan, sending no sale; sells a named open plan after its grace", async function () {
    const r = record().purchasePlan;
    const demo = r.demo;
    const refused = async (plan, re) => {
      let err;
      try { await phase("sell", { plan }); } catch (e) { err = e; }
      expect(String(err && err.message)).to.match(re);
    };
    await refused("0x1234", /PLAN is not an address/);
    await refused(lender.address, /is not a plan made by this deployment's factory/);
    await refused(demo.planA, /is already closed/);   // paid off
    await refused(demo.planB, /is already closed/);   // sold

    // A plan started outside the script, as from the website: a new offer, a new plan.
    const usdc = await ethers.getContractAt("MockERC20", r.tokens.USDC);
    const factory = await ethers.getContractAt("PurchasePlanFactory", r.planFactory);
    const price = 1_111n * 10n ** 6n;
    const [down, fee, loan] = await factory.quoteStart(r.tokens.WETH, price);
    await (await usdc.mint(lender.address, loan)).wait();
    await (await usdc.approve(r.planFactory, loan)).wait();
    await phase("refresh-feeds");
    const posted = await (await factory.postOffer(r.tokens.WETH, 1200, 1_000_000n, loan, loan, 30 * DAY, false)).wait();
    const offerId = factory.interface.parseLog(posted.logs.find((l) => l.address.toLowerCase() === r.planFactory.toLowerCase())).args.id;
    await (await usdc.connect(buyer).mint(buyer.address, down + fee)).wait();
    await (await usdc.connect(buyer).approve(r.planFactory, down + fee)).wait();
    const started = await (await factory.connect(buyer).startPlan(offerId, price, { target: ethers.ZeroAddress, data: "0x" }, 1n)).wait();
    const planD = started.logs.filter((l) => l.address.toLowerCase() === r.planFactory.toLowerCase())
      .map((l) => factory.interface.parseLog(l)).find((e) => e && e.name === "PlanCreated").args.vault;

    expect(await phase("sell", { plan: planD.toLowerCase() })).to.equal(false);   // any letter case is accepted
    expect(lines[lines.length - 1]).to.match(new RegExp(`Plan ${planD} cannot be sold yet`));
    const v = await ethers.getContractAt("PurchasePlanVault", planD);
    await time.increaseTo((await v.dueDate(1)) + BigInt(DAY) + 3600n);
    expect(await phase("sell", { plan: planD })).to.equal(true);
    expect(await v.state()).to.equal(3n);   // Sold
    const s = await v.sale();
    expect(s.soldBy).to.equal(seller.address);
    expect(s.lenderFromSale).to.equal(s.owedToLender);
    expect(s.bounty).to.be.greaterThan(0n);   // a keeper, not a party, so the reward is paid
    expect(lines[lines.length - 1]).to.match(new RegExp(`^Plan ${planD}: Sold for`));

    await phase("status", { plan: planD });
    expect(lines[lines.length - 1]).to.match(new RegExp(`Plan named by PLAN ${planD}: Sold`));
  });

  it("status shows both plans; and the demo refuses a production network", async function () {
    await phase("status");
    const t = lines.slice(-2).join("\n");
    expect(t).to.match(/Plan A 0x[0-9a-fA-F]{40}: PaidOff/);
    expect(t).to.match(/Plan B 0x[0-9a-fA-F]{40}: Sold/);
    let err;
    try { await runPhase({ ethers, phase: "status", network: "mainnet", addressesPath, log }); } catch (e) { err = e; }
    expect(String(err && err.message)).to.match(/Refusing to run on mainnet/);
  });

  it("handover (8 Dec 2026): PRODUCT=plan nominates every Purchase Plan role to the operator Safe, the Safe accepts, then the old key is refused and the Safe governs", async function () {
    const quiet = () => {};
    const r = record();
    const Safe = await ethers.getContractFactory("MockExecSafe");
    const opSafe = await (await Safe.deploy([lender.address], 1)).getAddress();
    const ownSafe = await (await Safe.deploy([lender.address], 1)).getAddress();
    const roles = rolesFor(r, "plan");
    expect(roles).to.have.length(7);   // six plan contracts and this deployment's own identity registry

    const dry = await transferControl({ ethers, signer: lender, record: r, network: NET, product: "plan", operatorSafe: opSafe, ownerSafe: ownSafe, dryRun: true, log: quiet });
    expect(dry.wouldNominate).to.have.length(7);

    await transferControl({ ethers, signer: lender, record: r, network: NET, product: "plan", operatorSafe: opSafe, ownerSafe: ownSafe, log: quiet });
    const factory = await ethers.getContractAt("PurchasePlanFactory", r.purchasePlan.planFactory);
    expect(await factory.operator()).to.equal(lender.address);   // nominated, not yet accepted
    expect(await factory.pendingOperator()).to.equal(opSafe);

    const acc = await acceptRoles({ ethers, signer: lender, record: r, network: NET, product: "plan", operatorSafe: opSafe, ownerSafe: ownSafe, log: quiet });
    expect(acc.executed).to.have.length(7);
    for (const role of roles) {
      const c = new ethers.Contract(role.address, ["function operator() view returns (address)"], ethers.provider);
      expect(await c.operator()).to.equal(opSafe);
    }

    // The old key is refused; the Safe can act (lowering the highest rate is immediate).
    await expect(factory.connect(lender).setMaxAprBps(1500)).to.be.revertedWith("Caller is not the operator");
    const safe = await ethers.getContractAt("MockExecSafe", opSafe);
    const sig = ethers.concat([ethers.zeroPadValue(lender.address, 32), ethers.zeroPadValue("0x00", 32), "0x01"]);
    const data = factory.interface.encodeFunctionData("setMaxAprBps", [1500]);
    await expect(safe.execTransaction(r.purchasePlan.planFactory, 0, data, 0, 0, 0, 0, ethers.ZeroAddress, ethers.ZeroAddress, sig))
      .to.emit(safe, "ExecutionSuccess");
    expect(await factory.maxAprBps()).to.equal(1500n);

    // A second run sends nothing: every role is already with its Safe.
    const again = await transferControl({ ethers, signer: lender, record: r, network: NET, product: "plan", operatorSafe: opSafe, ownerSafe: ownSafe, log: quiet });
    expect(again.nominated).to.have.length(0);
    expect(again.skipped).to.have.length(7);
  });
});
