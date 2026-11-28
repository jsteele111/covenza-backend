const { expect } = require("chai");
const { time } = require("@nomicfoundation/hardhat-toolbox/network-helpers");
const { ethers, network } = require("hardhat");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { setupCarryPool } = require("../scripts/setup-sepolia-carry-pool");
const { deployCarry, loadChainFile } = require("../scripts/deploy-ethereum-carry");
const { deployRouted } = require("../scripts/deploy-routed");
const { readPending, writePending, sendOrQueue } = require("../scripts/lib/timelock");
const { checkRoutedConfig, loadPairs, report } = require("../scripts/check-carry-config");

/**
 * Security follow-up to the aggregator build (28 Nov 2026):
 * scripts/check-carry-config.js on the ROUTED product. A carry deployment and
 * a routed deployment sharing its identity registry are made by the real
 * deploy scripts; the routed reserve holds 100 WETH, with two open routed
 * loans of 40 WETH that bought wstETH. Each routed check is shown passing,
 * then failing for the reason it exists.
 */
describe("check-carry-config.js on the routed product (security follow-up)", function () {
  this.timeout(600_000);
  const NET = "hardhat";
  const E = ethers.parseEther;
  const quiet = () => {};
  let deployer, lender, borrower, chainFile, addressesPath, record, routed, carry, agg, stEthEth, pairs, base;

  const run = (rec = record) => checkRoutedConfig({ ethers, runner: ethers.provider, record: rec, pairsConfig: pairs });
  const byId = (r, id) => r.checks.find((c) => c.id === id);
  const snap = () => network.provider.send("evm_snapshot", []);
  const revert = (id) => network.provider.send("evm_revert", [id]);

  before(async function () {
    [deployer, lender, borrower] = await ethers.getSigners();
    const stamp = Date.now();
    chainFile = path.join(os.tmpdir(), `covenza-chain-cr-${stamp}.json`);
    addressesPath = path.join(os.tmpdir(), `covenza-addresses-cr-${stamp}.json`);
    const setup = await setupCarryPool({ ethers, deployer, outPath: chainFile, log: quiet });
    await time.increase(1860);
    carry = await deployCarry({ ethers, deployer, network: NET, chain: loadChainFile(chainFile), timelockDelay: 3600, addressesPath,
      attesterKey: deployer.address, treasury: deployer.address, log: quiet });

    const Feed = await ethers.getContractFactory("MockChainlinkFeed");
    const ethUsd = await Feed.deploy(8, 3000n * 10n ** 8n);
    stEthEth = await Feed.deploy(18, E("1"));
    const rate = await (await ethers.getContractFactory("MockRateSource")).deploy(E("1.25"));
    agg = await (await ethers.getContractFactory("MockAggregator")).deploy();
    routed = await deployRouted({ ethers, deployer, network: NET, treasury: deployer.address, kycRegistry: await carry.kyc.getAddress(),
      timelockDelay: 0, protocolFeeBps: 0, addressesPath, log: quiet,
      chain: { ...setup.chain, chainId: BigInt(setup.chain.chainId),
        wethUsdFeed: { feed: await ethUsd.getAddress(), maxAge: 3600 }, pairCheckFeed: { feed: await stEthEth.getAddress(), maxAge: 86400 },
        rateSource: await rate.getAddress(), rateSelector: ethers.id("stEthPerToken()").slice(0, 10), pairGapBps: 50,
        maxPositionUsd: 1_000_000n * 10n ** 18n,
        aggregators: [{ name: "Test aggregator", target: await agg.getAddress(), spender: await agg.getAddress(), functions: [ethers.id("swap(address,address,uint256)").slice(0, 10)] }] } });
    record = JSON.parse(fs.readFileSync(addressesPath, "utf8"))[NET];
    // Identity grants wait on the carry identity registry's 1-hour timelock.
    for (const s of [lender, borrower]) await sendOrQueue(carry.kyc, "verify", [s.address, 7, ethers.id("case")], { network: NET, label: "identity grant" });
    await time.increase(3660);
    for (const p of readPending()[NET] || []) await (await deployer.sendTransaction({ to: p.target, data: p.data })).wait();
    await ethUsd.setAnswer(await ethUsd.answer()); await stEthEth.setAnswer(await stEthEth.answer());

    // The routed reserve: 100 WETH. Two routed loans of 40 WETH that bought wstETH.
    const weth = await ethers.getContractAt("MockERC20", record.routed.tokens.WETH);
    await weth.mint(deployer.address, E("100"));
    await weth.approve(record.routed.insurancePool, E("100"));
    await routed.reserve.fund(record.routed.tokens.WETH, E("100"));
    for (let i = 0; i < 2; i++) {
      await weth.mint(lender.address, E("40"));
      await weth.connect(lender).approve(record.routed.vaultFactory, E("40"));
      await routed.factory.connect(lender).deployVaultWithTier(record.routed.tokens.WETH, borrower.address, E("40"), 200, 30, false, E("5"), ethers.ZeroAddress, 0);
      const vault = await ethers.getContractAt("RoutedVault", await routed.factory.allVaults(i));
      const due = E("5") + (await vault.insurancePremium());
      await weth.mint(borrower.address, due);
      await weth.connect(borrower).approve(await vault.getAddress(), due);
      await vault.connect(borrower).payDeposit();
      await vault.connect(borrower).swap(record.routed.tokens.wstETH, E("39"), 1n, { target: ethers.ZeroAddress, data: "0x" });
    }
    pairs = loadPairs(path.join(__dirname, "..", "carry-pairs.json"));
    base = await snap();
  });

  afterEach(async function () { await revert(base); base = await snap(); });

  after(function () {
    const all = readPending(); delete all[NET]; writePending(all);
    for (const f of [chainFile, addressesPath]) if (f && fs.existsSync(f)) fs.unlinkSync(f);
  });

  it("passes every check on the routed deployment as made: checks 1-5 on its own reserve and loans, then R1-R4", async function () {
    const r = await run();
    const lines = [];
    report(r, (m) => lines.push(m));
    if (!r.ok) console.log(lines.join("\n"));
    expect(r.ok).to.equal(true);
    expect(r.checks.map((c) => c.id)).to.include.members(["1", "2 wstETH/WETH", "3", "4 WETH", "5 wstETH", "R1", "R2", "R3", "R4"]);
    expect(byId(r, "4 WETH").detail).to.match(/reserve 100(\.\d+)? WETH; largest open loan 40 \(2 open\)/);
    expect(byId(r, "R2").detail).to.match(/2 routed loan\(s\), all on the routed reserve/);
    console.log("      [" + byId(r, "R4").detail + "]");
  });

  it("R1 fails when the routed record points at the carry reserve or registry", async function () {
    const r = await run({ ...record, routed: { ...record.routed, insurancePool: record.insurancePool } });
    expect(byId(r, "R1").ok).to.equal(false);
    expect(byId(r, "R1").detail).to.match(/the routed protection reserve IS the carry protection reserve/);
    const r2 = await run({ ...record, routed: { ...record.routed, assetRegistry: record.assetRegistry } });
    expect(byId(r2, "R1").detail).to.match(/the routed asset registry IS the carry asset registry/);
  });

  it("R2 fails when the record names a swap executor the template does not use", async function () {
    const other = await (await ethers.getContractFactory("SwapExecutor")).deploy(deployer.address, record.routed.assetRegistry, record.routed.insurancePool, 0);
    const r = await run({ ...record, routed: { ...record.routed, swapExecutor: await other.getAddress() } });
    expect(byId(r, "R2").ok).to.equal(false);
    expect(byId(r, "R2").detail).to.match(/the template trades through 0x[0-9a-fA-F]{40}, not/);
  });

  it("R3 fails when a recorded aggregator has been removed, or is approved with other functions", async function () {
    await routed.executor.removeAggregator(await agg.getAddress());
    let r = await run();
    expect(byId(r, "R3").ok).to.equal(false);
    expect(byId(r, "R3").detail).to.match(/Test aggregator .* is not approved/);
    await routed.executor.addAggregator(await agg.getAddress(), await agg.getAddress(), ["0x12345678"]);   // no timelock here
    r = await run();
    expect(byId(r, "R3").detail).to.match(/approved with spender .* and functions 0x12345678, recorded/);
  });

  it("R4 fails when the size cap is raised or removed, the gap widened, or the price unreadable now", async function () {
    await routed.router.setMaxPositionUsd(record.routed.tokens.wstETH, 2_000_000n * 10n ** 18n);   // no timelock here
    let r = await run();
    expect(byId(r, "R4").detail).to.match(/size cap is \$2000000\.0, above the recorded \$1000000\.0/);
    await routed.router.setMaxPositionUsd(record.routed.tokens.wstETH, 1_000_000n * 10n ** 18n);
    await stEthEth.setAnswer(E("0.99"));                                  // 1% from the pool: beyond the 0.5% gap
    r = await run();
    expect(byId(r, "R4").ok).to.equal(false);
    expect(byId(r, "R4").detail).to.match(/cannot be priced right now/);
    const wider = { ...record, routed: { ...record.routed, prices: { ...record.routed.prices, pairGapBps: 25 } } };
    await stEthEth.setAnswer(E("1"));
    r = await run(wider);
    expect(byId(r, "R4").detail).to.match(/gap 0\.5% is wider than the recorded 0\.25%/);
  });

  it("checks 1-5 apply to the routed product too: a cross-pair listing on the routed registry fails check 1", async function () {
    const usdc = await (await ethers.getContractFactory("MockERC20")).deploy("USD Coin", "USDC", 6);
    await routed.registry.addAssetWithTier(await usdc.getAddress(), 0, 0);
    const r = await run();
    expect(byId(r, "1").ok).to.equal(false);
    expect(byId(r, "1").detail).to.match(/NOT APPROVED but listed/);
  });

  it("sends nothing: the block number does not move", async function () {
    const b = await ethers.provider.getBlockNumber();
    await run();
    expect(await ethers.provider.getBlockNumber()).to.equal(b);
  });
});
