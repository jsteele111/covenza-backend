const { expect } = require("chai");
const { time } = require("@nomicfoundation/hardhat-toolbox/network-helpers");
const { ethers, network } = require("hardhat");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { setupCarryPool } = require("../scripts/setup-sepolia-carry-pool");
const { deployCarry, loadChainFile } = require("../scripts/deploy-ethereum-carry");
const { fundReserve, grant, open } = require("../scripts/carry-demo-loan");
const { readPending, writePending } = require("../scripts/lib/timelock");
const { checkCarryConfig, loadPairs, report } = require("../scripts/check-carry-config");

/**
 * Security review S3: scripts/check-carry-config.js, run against a carry
 * deployment made by the real deploy script on the local network (the same
 * route as the Sepolia rehearsal). Each check is shown passing, then failing
 * for the reason it exists.
 *
 * The deployment: reserve 100 tWETH (plus the premiums paid in); three open loans of 40 tWETH, two that
 * bought twstETH and one that has not bought yet (it still counts).
 */
describe("check-carry-config.js (security review S3): read-only checks on a live carry deployment", function () {
  this.timeout(600_000);
  const NET = "hardhat";
  const DELAY = 3600;
  const E = ethers.parseEther;
  const quiet = () => {};
  let deployer, borrower, chainFile, addressesPath, chain, d, record, pairs, base;

  const run = (cfg = pairs) => checkCarryConfig({ ethers, runner: ethers.provider, record, pairsConfig: cfg });
  const byId = (r, id) => r.checks.find((c) => c.id === id);
  const snap = () => network.provider.send("evm_snapshot", []);
  const revert = (id) => network.provider.send("evm_revert", [id]);

  before(async function () {
    [deployer, borrower] = await ethers.getSigners();
    const stamp = Date.now();
    chainFile = path.join(os.tmpdir(), `covenza-chain-s3-${stamp}.json`);
    addressesPath = path.join(os.tmpdir(), `covenza-addresses-s3-${stamp}.json`);

    await setupCarryPool({ ethers, deployer, outPath: chainFile, log: quiet });
    chain = loadChainFile(chainFile);
    await time.increase(1860);
    d = await deployCarry({
      ethers, deployer, network: NET, chain, timelockDelay: DELAY, addressesPath,
      attesterKey: deployer.address, treasury: deployer.address, log: quiet,
    });
    record = JSON.parse(fs.readFileSync(addressesPath, "utf8"))[NET];

    await grant({ ethers, d: record, lender: deployer, borrower, network: NET, log: quiet });
    await time.increase(DELAY + 60);
    for (const p of readPending()[NET]) {
      await (await deployer.sendTransaction({ to: p.target, data: p.data })).wait();   // execute-timelocked.js
    }
    await fundReserve({ ethers, d: record, lender: deployer, amount: E("100"), log: quiet });

    // Two loans that buy twstETH (the demo-loan script), one that does not buy yet.
    for (let i = 0; i < 2; i++) {
      await open({ ethers, d: record, lender: deployer, borrower, network: NET, addressesPath,
        principal: E("40"), termSeconds: 30 * 86400, log: quiet });
    }
    const weth = await ethers.getContractAt("MockERC20", record.tokens.WETH);
    const factory = await ethers.getContractAt("VaultFactory", record.vaultFactory);
    const deposit = await factory.quoteMinimumDeposit(E("40"), 0, 30 * 86400, true);
    await weth.mint(deployer.address, E("40"));
    await weth.approve(record.vaultFactory, E("40"));
    await factory.deployVaultWithTier(record.tokens.WETH, borrower.address, E("40"), 200, 30 * 86400, true, deposit, ethers.ZeroAddress, 0);

    pairs = loadPairs(path.join(__dirname, "..", "carry-pairs.json"));
    base = await snap();
  });

  afterEach(async function () { await revert(base); base = await snap(); });

  after(function () {
    const all = readPending();
    delete all[NET];
    writePending(all);
    for (const f of [chainFile, addressesPath]) if (f && fs.existsSync(f)) fs.unlinkSync(f);
  });

  it("passes every check on the deployment as made, and reports the headroom under the 10x limit", async function () {
    const r = await run();
    for (const c of r.checks) expect(c.ok, `${c.id} ${c.title}: ${c.detail}`).to.equal(true);
    expect(r.ok).to.equal(true);
    expect(r.checks.map((c) => c.id)).to.include.members(["1", "2 wstETH/WETH", "3", "4 WETH", "5 wstETH"]);
    const x = r.exposure.find((e) => e.token === "wstETH");
    expect(x.open).to.equal(E("120"));          // 40 + 40 bought, + 40 not yet bought: still counts
    const reserve = await d.reserve.reserveOf(record.tokens.WETH);   // 100 funded + the premiums paid in
    expect(reserve).to.be.greaterThan(E("100"));
    expect(x.limit).to.equal(reserve * 10n);    // 10 x the reserve
    expect(x.headroom).to.equal(reserve * 10n - E("120"));
    console.log(`      [open ${ethers.formatEther(x.open)} of a ${ethers.formatEther(x.limit)} limit; headroom ${ethers.formatEther(x.headroom)} tWETH]`);
    const lines = [];
    report(r, (l) => lines.push(l));
    expect(lines.join("\n")).to.match(/^PASS {2}1 /m).and.to.match(/All checks pass\./);
  });

  it("check 1 fails when a token outside the approved pairs is listed", async function () {
    const usdc = await (await ethers.getContractFactory("MockERC20")).deploy("USD Coin (mock)", "USDC", 18);
    await d.registry.addAssetWithTier(await usdc.getAddress(), 0, 0);
    const r = await run();
    expect(byId(r, "1").ok).to.equal(false);
    expect(byId(r, "1").detail).to.match(/NOT APPROVED but listed/);
    expect(r.ok).to.equal(false);
  });

  it("check 1 fails when an approved token has been removed", async function () {
    await d.registry.removeAsset(record.tokens.wstETH);
    const r = await run();
    expect(byId(r, "1").ok).to.equal(false);
    expect(byId(r, "1").detail).to.match(/approved but not listed: wstETH/);
  });

  it("check 2 fails when the approved list expects a pool at another fee tier", async function () {
    const cfg = { ...pairs, pairs: [{ ...pairs.pairs[0], fee: 500 }] };
    const r = await run(cfg);
    expect(byId(r, "2 wstETH/WETH").ok).to.equal(false);
    expect(byId(r, "2 wstETH/WETH").detail).to.match(/approved fee tier is 100, expected 500/);
  });

  it("check 3 fails when the matched-pair tier's minimum deposit is back at 5%", async function () {
    const c = await d.registry.tierConfig(0);
    await d.registry.setTierConfig(0, c.assumedVolBps, 500, c.maxTermSeconds, c.maxExposureBps, c.insurancePremiumBps);
    const r = await run();
    expect(byId(r, "3").ok).to.equal(false);
    expect(byId(r, "3").detail).to.match(/is \[500, 500, .*approved \[500, 1250/);
  });

  it("check 4 fails when the reserve is less than twice the largest open loan", async function () {
    const cfg = { ...pairs, limits: { ...pairs.limits, reserveToLargestLoan: 3 } };   // 3 x 40 = 120 > 100
    const r = await run(cfg);
    expect(byId(r, "4 WETH").ok).to.equal(false);
    expect(byId(r, "4 WETH").detail).to.match(/needs 120/);
  });

  it("check 4 also fails on the real 2x rule once a loan is larger than half the reserve", async function () {
    await open({ ethers, d: record, lender: deployer, borrower, network: NET, addressesPath,
      principal: E("60"), termSeconds: 30 * 86400, log: quiet });
    const r = await run();
    expect(byId(r, "4 WETH").ok).to.equal(false);
    expect(byId(r, "4 WETH").detail).to.match(/largest open loan 60/);
  });

  it("check 5 fails when open carry passes the limit, and says what to do", async function () {
    const cfg = { ...pairs, limits: { ...pairs.limits, openCarryToReserve: 1 } };   // limit ~100 < 120 open
    const r = await run(cfg);
    const c = byId(r, "5 wstETH");
    expect(c.ok).to.equal(false);
    expect(c.detail).to.match(/OVER THE LIMIT by 19\.9\d/);
    expect(c.detail).to.match(/stop new offers now, or lower the matched-pair tier's exposure cap/);
    expect(r.exposure[0].headroom).to.equal(0n);
    const lines = [];
    report(r, (l) => lines.push(l));
    expect(lines.join("\n")).to.match(/^FAIL {2}5 wstETH/m).and.to.match(/1 check\(s\) FAILED\./);
  });

  it("settled loans drop out of the totals", async function () {
    const factory = await ethers.getContractAt("VaultFactory", record.vaultFactory);
    const v = await ethers.getContractAt("Vault", await factory.allVaults(0));
    await time.increaseTo((await v.deadline()) + 1n);
    await v.connect(deployer).settle();
    const r = await run();
    expect(r.exposure[0].open).to.equal(E("80"));
  });

  it("sends nothing: the block number does not move", async function () {
    const before = await ethers.provider.getBlockNumber();
    await run();
    expect(await ethers.provider.getBlockNumber()).to.equal(before);
  });
});
