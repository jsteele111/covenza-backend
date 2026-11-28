const { expect } = require("chai");
const { time } = require("@nomicfoundation/hardhat-toolbox/network-helpers");
const { ethers } = require("hardhat");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { setupCarryPool } = require("../scripts/setup-sepolia-carry-pool");
const { deployCarry, loadChainFile } = require("../scripts/deploy-ethereum-carry");
const { readPending, writePending } = require("../scripts/lib/timelock");

/**
 * Aggregator build step 3: contracts/SwapExecutor.sol (NOT AUDITED).
 *
 * The fallback route is a real Uniswap V3 pool (twstETH/tWETH, 0.01%) approved
 * in a real AssetRegistry by the deploy script, traded through SwapRouter02.
 * Aggregators are test stand-ins, honest and hostile. A test signer plays the
 * registered vault: it sends the tokens, then calls execute(), as a vault does.
 *
 * Decisions (28 Nov 2026): KyberSwap and 1inch as the two aggregators; only
 * registered vaults may call; the Uniswap V3 pool is the fallback for now
 * (V4 for Robinhood Stock Tokens is step 3b).
 */
describe("SwapExecutor (aggregator build step 3, NOT AUDITED)", function () {
  this.timeout(600_000);
  const NET = "hardhat";
  const E = ethers.parseEther;
  const DAY = 86400;
  const FALLBACK = { target: ethers.ZeroAddress, data: "0x" };
  const quiet = () => {};

  let deployer, vault, stranger, elsewhere, chainFile, addressesPath, setup, record, weth, wst, usd;
  let list, exe, agg, aggAddr, swapSel, vc;

  const A = (c) => c.getAddress();
  const bal = async (t, who) => t.balanceOf(typeof who === "string" ? who : await A(who));
  const route = async (tIn, tOut, amt) => ({ target: aggAddr, data: agg.interface.encodeFunctionData("swap", [await A(tIn), await A(tOut), amt]) });
  /** The vault's two steps, in one transaction: send the tokens, then call execute(). */
  const trade = async (tIn, tOut, amt, r, e = exe) => vc.trade(await A(e), await A(tIn), await A(tOut), amt, r);
  const deployExecutor = async (delay = DAY) =>
    (await ethers.getContractFactory("SwapExecutor")).deploy(deployer.address, record.assetRegistry, await A(list), delay);

  before(async function () {
    [deployer, vault, stranger, elsewhere] = await ethers.getSigners();
    const stamp = Date.now();
    chainFile = path.join(os.tmpdir(), `covenza-chain-se-${stamp}.json`);
    addressesPath = path.join(os.tmpdir(), `covenza-addresses-se-${stamp}.json`);
    setup = await setupCarryPool({ ethers, deployer, outPath: chainFile, log: quiet });
    await time.increase(1860);
    await deployCarry({ ethers, deployer, network: NET, chain: loadChainFile(chainFile), timelockDelay: 3600, addressesPath,
      attesterKey: deployer.address, treasury: deployer.address, log: quiet });
    record = JSON.parse(fs.readFileSync(addressesPath, "utf8"))[NET];
    weth = setup.weth; wst = setup.wst;
    usd = await (await ethers.getContractFactory("MockERC20")).deploy("Test USD", "tUSD", 18);

    vc = await (await ethers.getContractFactory("MockVaultCaller")).deploy();
    list = await (await ethers.getContractFactory("MockVaultList")).deploy();
    await list.setRegistered(await A(vc), true);
    exe = await deployExecutor();

    agg = await (await ethers.getContractFactory("MockHostileAggregator")).deploy();
    aggAddr = await A(agg);
    swapSel = agg.interface.getFunction("swap").selector;
    await agg.setRate(5, 4);                                           // 1 twstETH = 1.25 tWETH
    await agg.setElsewhere(elsewhere.address);
    await weth.mint(aggAddr, E("1000000"));
    for (const t of [wst, weth, usd]) await t.mint(await A(vc), E("1000000"));
  });

  after(function () {
    const all = readPending(); delete all[NET]; writePending(all);
    for (const f of [chainFile, addressesPath]) if (f && fs.existsSync(f)) fs.unlinkSync(f);
  });

  describe("The fallback pool (the approved Uniswap V3 pool)", function () {
    it("sells through the pool and returns everything to the vault, leaving no balance and no allowance", async function () {
      const before = await bal(weth, vc);
      await trade(wst, weth, E("10"), FALLBACK);
      const got = (await bal(weth, vc)) - before;
      expect(Number(ethers.formatEther(got))).to.be.closeTo(12.5, 0.01);
      expect(await bal(wst, exe)).to.equal(0n);
      expect(await bal(weth, exe)).to.equal(0n);
      expect(await wst.allowance(await A(exe), setup.chain.swapRouter02)).to.equal(0n);
    });

    it("hasFallback follows the registry's approved pools", async function () {
      expect(await exe.hasFallback(await A(wst), await A(weth))).to.equal(true);
      expect(await exe.hasFallback(await A(weth), await A(wst))).to.equal(true);
      expect(await exe.hasFallback(await A(wst), await A(usd))).to.equal(false);
    });

    it("refuses a pair with no approved pool, and route data on a fallback trade", async function () {
      await expect(trade(wst, usd, E("1"), FALLBACK)).to.be.revertedWith("No fallback pool");
      await expect(trade(wst, weth, E("1"), { target: ethers.ZeroAddress, data: "0x1234" })).to.be.revertedWith("The fallback takes no route data");
      expect(await bal(wst, exe)).to.equal(0n);                  // a refused trade leaves nothing behind
    });
  });

  describe("Who may call", function () {
    it("only a registered vault", async function () {
      await wst.mint(stranger.address, E("1"));
      await expect(exe.connect(stranger).execute(await A(wst), await A(weth), E("1"), FALLBACK)).to.be.revertedWith("Only registered vaults");
    });

    it("the tokens must be here: a vault that sent nothing is refused", async function () {
      await expect(vc.executeOnly(await A(exe), await A(usd), await A(weth), E("1"), FALLBACK)).to.be.revertedWith("Send the tokens first");
    });
  });

  describe("Approved aggregators and functions", function () {
    it("refuses an aggregator that is not approved", async function () {
      await expect(trade(wst, weth, E("1"), await route(wst, weth, E("1")))).to.be.revertedWith("Aggregator not approved");
    });

    it("adding one waits on the timelock, bound to the exact aggregator, spender and functions", async function () {
      await expect(exe.addAggregator(aggAddr, aggAddr, [swapSel])).to.be.revertedWith("Action was not queued");
      const data = exe.interface.encodeFunctionData("addAggregator", [aggAddr, aggAddr, [swapSel]]);
      await exe.queueAction(ethers.keccak256(data));
      await expect(exe.addAggregator(aggAddr, aggAddr, [swapSel])).to.be.revertedWith("Timelock has not elapsed");
      await time.increase(DAY + 1);
      const drainSel = agg.interface.getFunction("drain").selector;
      await expect(exe.addAggregator(aggAddr, aggAddr, [swapSel, drainSel])).to.be.revertedWith("Action was not queued");
      await exe.addAggregator(aggAddr, aggAddr, [swapSel]);
      const [approved, spender, fns] = await exe.aggregator(aggAddr);
      expect(approved).to.equal(true);
      expect(spender).to.equal(aggAddr);
      expect(fns).to.deep.equal([swapSel]);
    });

    it("an honest route: the vault gets the output, the executor keeps nothing, the approval is back to zero", async function () {
      await agg.setMode(0);
      const before = await bal(weth, vc);
      await trade(wst, weth, E("8"), await route(wst, weth, E("8")));
      expect((await bal(weth, vc)) - before).to.equal(E("10"));
      expect(await bal(wst, exe)).to.equal(0n);
      expect(await wst.allowance(await A(exe), aggAddr)).to.equal(0n);
    });

    it("refuses any function that was not approved, such as one that would move the aggregator's money", async function () {
      const data = agg.interface.encodeFunctionData("drain", [await A(weth), stranger.address]);
      await expect(trade(wst, weth, E("1"), { target: aggAddr, data })).to.be.revertedWith("Function not approved");
      await expect(trade(wst, weth, E("1"), { target: aggAddr, data: "0x12" })).to.be.revertedWith("No function in route");
    });

    it("can never approve a token function (approve, transfer, transferFrom) on any target", async function () {
      const e2 = await deployExecutor(0);
      const approveSel = weth.interface.getFunction("approve").selector;
      await expect(e2.addAggregator(aggAddr, aggAddr, [approveSel])).to.be.revertedWith("Token functions cannot be approved");
    });

    it("removing one is immediate", async function () {
      const e2 = await deployExecutor(0);
      await e2.addAggregator(aggAddr, aggAddr, [swapSel]);
      await e2.removeAggregator(aggAddr);
      expect(await e2.approvedFunction(aggAddr, swapSel)).to.equal(false);
      await expect(trade(wst, weth, E("1"), await route(wst, weth, E("1")), e2)).to.be.revertedWith("Aggregator not approved");
    });

    it("only the operator may change the list", async function () {
      await expect(exe.connect(stranger).removeAggregator(aggAddr)).to.be.reverted;
      await expect(exe.connect(stranger).queueAction(ethers.ZeroHash)).to.be.reverted;
    });
  });

  describe("Hostile aggregators", function () {
    afterEach(async function () { await agg.setMode(0); });

    it("one that tries to take more than it was approved for: refused, and its own error is not passed on", async function () {
      await agg.setMode(1);
      await expect(trade(wst, weth, E("5"), await route(wst, weth, E("5")))).to.be.revertedWith("Route failed");
    });

    it("one that takes only part: the unsold rest goes back to the vault, and the unused approval is cleared", async function () {
      await agg.setMode(4);
      const wstBefore = await bal(wst, vc);
      await trade(wst, weth, E("10"), await route(wst, weth, E("10")));
      expect(wstBefore - (await bal(wst, vc))).to.equal(E("1"));       // only a tenth was sold
      expect(await wst.allowance(await A(exe), aggAddr)).to.equal(0n);
      expect(await bal(wst, exe)).to.equal(0n);
    });

    it("one that pays someone else: the executor reports zero received (the vault's own floor then undoes the trade)", async function () {
      await agg.setMode(2);
      const tx = await trade(wst, weth, E("4"), await route(wst, weth, E("4")));
      await expect(tx).to.emit(exe, "Executed").withArgs(await A(vc), aggAddr, await A(wst), await A(weth), E("4"), 0n, 0n);
    });

    it("one that calls back into the executor mid-trade: refused", async function () {
      await agg.setMode(3);
      await expect(trade(wst, weth, E("2"), await route(wst, weth, E("2")))).to.be.revertedWith("Route failed");
      expect(await bal(wst, exe)).to.equal(0n);
    });
  });

  describe("Tokens that were already sitting in the executor", function () {
    it("are never counted as the vault's and never sent: only the amount traded and its proceeds move", async function () {
      await wst.connect(stranger).transfer(await A(exe), E("1"));     // sent by mistake
      await weth.mint(await A(exe), E("3"));
      const wBefore = await bal(weth, vc);
      await trade(wst, weth, E("4"), await route(wst, weth, E("4")));
      expect((await bal(weth, vc)) - wBefore).to.equal(E("5"));        // 4 x 1.25, not 5 + the stray 3
      expect(await bal(wst, exe)).to.equal(E("1"));                     // the stray twstETH stays
      expect(await bal(weth, exe)).to.equal(E("3"));                    // and so does the stray tWETH
    });
  });

  it("reports its size (limit 24,576 bytes)", async function () {
    const a = require("../artifacts/contracts/SwapExecutor.sol/SwapExecutor.json");
    const size = (a.deployedBytecode.length - 2) / 2;
    console.log(`      [SwapExecutor ${size} bytes, ${24576 - size} to spare]`);
    expect(size).to.be.lessThan(24576);
  });
});
