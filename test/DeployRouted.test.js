const { expect } = require("chai");
const { time, takeSnapshot } = require("@nomicfoundation/hardhat-toolbox/network-helpers");
const { ethers } = require("hardhat");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { setupCarryPool } = require("../scripts/setup-sepolia-carry-pool");
const { deployRouted, ETHEREUM_ROUTED } = require("../scripts/deploy-routed");
const { readPending, writePending } = require("../scripts/lib/timelock");

/**
 * Aggregator build step 4a: scripts/deploy-routed.js, then whole loans run
 * through what it deployed (NOT AUDITED code: RoutedVault, PriceRouter,
 * SwapExecutor).
 *
 * Everything is real except the outside world: real Uniswap V3 (a
 * twstETH/tWETH 0.01% pool at 1.25 with full price history), the real
 * AssetRegistry, protection reserve, identity registry, VaultFactory,
 * PriceRouter and SwapExecutor, deployed by the script with a 1-hour
 * timelock. Stand-ins: the Chainlink feeds (ETH/USD, stETH/ETH), the
 * stEthPerToken rate, and the aggregators.
 *
 * Feeds are refreshed after each jump in time, since real feeds keep updating.
 */
describe("Routed product: deploy-routed.js and whole loans (step 4a, NOT AUDITED)", function () {
  this.timeout(600_000);
  const NET = "hardhat";
  const E = ethers.parseEther;
  const F = (x) => Number(ethers.formatEther(x));
  const quiet = () => {};
  const DELAY = 3600;
  const FEE = 100;
  const WINDOW = 1800;
  const SWAP_SEL = ethers.id("swap(address,address,uint256)").slice(0, 10);

  const P = E("200");          // principal: inside the $1,000,000 cap at $3,000 per ETH (333 WETH)
  const D = E("25");           // 12.5% deposit
  const APR = 200;             // 2%
  const TERM = 90;             // days
  const RESERVE = E("1000");

  let deployer, lender, borrower, keeper, market, outsider;
  let setup, weth, wst, W, T, ethUsd, stEthEth, rate, agg, d, record, addressesPath, chainFile, chain, carryKyc;
  let ready;   // snapshot: deployed, timelocked actions executed, reserve funded

  const refresh = async () => { for (const f of [ethUsd, stEthEth]) await f.setAnswer(await f.answer()); };
  const via = (a, tokenIn, tokenOut, amount) => ({ target: a.target, data: a.interface.encodeFunctionData("swap", [tokenIn, tokenOut, amount]) });
  const FALLBACK = { target: ethers.ZeroAddress, data: "0x" };

  /** As scripts/execute-timelocked.js does: every recorded announcement whose delay has passed. */
  async function executePending() {
    const all = readPending();
    const done = [];
    for (const p of all[NET] || []) {
      await (await deployer.sendTransaction({ to: p.target, data: p.data })).wait();
      done.push(p.label);
    }
    all[NET] = [];
    writePending(all);
    return done;
  }

  // sqrtPriceX96 for `price` WETH per wstETH.
  const Q192 = 2n ** 192n;
  const isqrt = (n) => { if (n < 2n) return n; let x = n, y = (x + 1n) / 2n; while (y < x) { x = y; y = (x + n / x) / 2n; } return x; };
  function sqrtPriceFor(price) {
    const p = BigInt(Math.round(price * 1e9));
    return BigInt(T) < BigInt(W) ? isqrt((p * Q192) / 1_000_000_000n) : isqrt((1_000_000_000n * Q192) / p);
  }
  /** The market trades the pool to `price`, the 30-minute average catches up, and the stETH/ETH feed follows. */
  async function movePair(price) {
    const target = sqrtPriceFor(price);
    const [current] = await setup.pool.slot0();
    if (target !== current) {
      const zeroForOne = target < current;
      const token0 = (await setup.pool.token0()).toLowerCase();
      const [tokenIn, tokenOut] = zeroForOne ? [token0, token0 === T.toLowerCase() ? W : T] : [token0 === T.toLowerCase() ? W : T, token0];
      await setup.router.connect(market).exactInputSingle({
        tokenIn, tokenOut, fee: FEE, recipient: market.address,
        amountIn: E("100000000"), amountOutMinimum: 0n, sqrtPriceLimitX96: target,
      });
    }
    await time.increase(WINDOW + 60);
    await setup.lp.addFullRangeLiquidity(await setup.pool.getAddress(), 1000n);
    await stEthEth.setAnswer(BigInt(Math.round(price / 1.25 * 1e9)) * 10n ** 9n);   // check = feed x 1.25
    await ethUsd.setAnswer(await ethUsd.answer());
  }

  async function openLoan({ principal = P, deposit = D } = {}) {
    await weth.mint(lender.address, principal);
    await weth.connect(lender).approve(await d.factory.getAddress(), principal);
    await d.factory.connect(lender).deployVaultWithTier(W, borrower.address, principal, APR, TERM, false, deposit, ethers.ZeroAddress, 0);
    const vault = await ethers.getContractAt("RoutedVault", await d.factory.allVaults((await d.factory.totalVaults()) - 1n));
    const premium = await vault.insurancePremium();
    await weth.mint(borrower.address, deposit + premium);
    await weth.connect(borrower).approve(await vault.getAddress(), deposit + premium);
    await vault.connect(borrower).payDeposit();
    return { vault, premium };
  }

  const outcome = async (vault) => ({
    returned: await vault.settledTotalReturned(),
    draw: await vault.settledInsuranceDraw(),
    lender: await vault.settledLenderPayout(),
    borrower: await vault.settledBorrowerPayout(),
    fee: await vault.settledFee(),
  });

  /** Holds to the deadline (refreshing feeds), moving the pair to `endPrice` just before it. */
  async function toDeadline(vault, endPrice = 1.25) {
    const deadline = await vault.deadline();
    await time.increaseTo(deadline - 3n * 3600n);
    await movePair(endPrice);
    await time.increaseTo(deadline + 1n);
    await refresh();
  }

  async function expectRejects(promise, re) {
    let err;
    try { await promise; } catch (e) { err = e; }
    expect(err, `expected a rejection matching ${re}`).to.not.equal(undefined);
    expect(String(err.message)).to.match(re);
  }

  before(async function () {
    [deployer, lender, borrower, keeper, market, outsider] = await ethers.getSigners();
    const stamp = Date.now();
    chainFile = path.join(os.tmpdir(), `covenza-chain-routed-${stamp}.json`);
    addressesPath = path.join(os.tmpdir(), `covenza-addresses-routed-${stamp}.json`);
    setup = await setupCarryPool({ ethers, deployer, outPath: chainFile, log: quiet });
    weth = setup.weth; wst = setup.wst;
    W = await weth.getAddress(); T = await wst.getAddress();
    for (const t of [weth, wst]) {
      await t.mint(market.address, E("1000000000"));
      await t.connect(market).approve(await setup.router.getAddress(), ethers.MaxUint256);
    }
    await time.increase(1860);   // 30 minutes of history on top (KRAIT-004)

    const Feed = await ethers.getContractFactory("MockChainlinkFeed");
    ethUsd = await Feed.deploy(8, 3000n * 10n ** 8n);
    stEthEth = await Feed.deploy(18, E("1"));
    rate = await (await ethers.getContractFactory("MockRateSource")).deploy(E("1.25"));
    agg = await (await ethers.getContractFactory("MockAggregator")).deploy();
    await agg.setRate(801, 1000);                      // 1 WETH -> 0.801 wstETH: 0.1% better than the pool, whatever the run's timing
    await wst.mint(await agg.getAddress(), E("100000"));

    // "The carry product's" identity registry, to show it is shared, not copied.
    carryKyc = await (await ethers.getContractFactory("KYCRegistry")).deploy(deployer.address, deployer.address, 0);
    for (const s of [lender, borrower]) await carryKyc.verify(s.address, 7, ethers.id("case"));

    chain = {
      ...setup.chain,
      chainId: BigInt(setup.chain.chainId),
      wethUsdFeed: { feed: await ethUsd.getAddress(), maxAge: 3600 },
      pairCheckFeed: { feed: await stEthEth.getAddress(), maxAge: 86400 },
      rateSource: await rate.getAddress(), rateSelector: ethers.id("stEthPerToken()").slice(0, 10),
      pairGapBps: 50,
      maxPositionUsd: 1_000_000n * 10n ** 18n,
      aggregators: [{ name: "Test aggregator", target: await agg.getAddress(), spender: await agg.getAddress(), functions: [SWAP_SEL] }],
    };
  });

  after(function () {
    const all = readPending(); delete all[NET]; writePending(all);
    for (const f of [chainFile, addressesPath]) if (f && fs.existsSync(f)) fs.unlinkSync(f);
  });

  describe("Refusals: nothing is sent", function () {
    it("refuses production runs that are missing a setting, aimed at Robinhood, or carry a custom chain", async function () {
      const nonce = await ethers.provider.getTransactionCount(deployer.address);
      // Robinhood has a configuration now (dollar layout), refused until the weekday survey fills in pools and caps.
      await expectRejects(deployRouted({ ethers, deployer, network: "robinhoodMainnet", operatorSafe: outsider.address,
        treasury: market.address, kycRegistry: await carryKyc.getAddress() }), /weekday survey/);
      await expectRejects(deployRouted({ ethers, deployer, network: "arbitrum", treasury: outsider.address }),
        /no production configuration for arbitrum/);
      await expectRejects(deployRouted({ ethers, deployer, network: "mainnet", chain, treasury: outsider.address }),
        /custom chain is refused/);
      await expectRejects(deployRouted({ ethers, deployer, network: "mainnet", treasury: outsider.address, kycRegistry: await carryKyc.getAddress() }),
        /OPERATOR_SAFE must be set/);
      await expectRejects(deployRouted({ ethers, deployer, network: "mainnet", operatorSafe: outsider.address, treasury: outsider.address }),
        /shared KYCRegistry .* must be set/);
      await expectRejects(deployRouted({ ethers, deployer, network: "mainnet", operatorSafe: deployer.address, treasury: outsider.address,
        kycRegistry: await carryKyc.getAddress() }), /operator and the treasury are the same|operator is the deploying EOA/);
      expect(await ethers.provider.getTransactionCount(deployer.address)).to.equal(nonce);
    });

    it("refuses a feed that is stale, and a feed whose description is not the one expected", async function () {
      const stale = await (await ethers.getContractFactory("MockChainlinkFeed")).deploy(8, 3000n * 10n ** 8n);
      await stale.setUpdatedAt((await time.latest()) - 7200);
      const nonce = await ethers.provider.getTransactionCount(deployer.address);
      await expectRejects(deployRouted({ ethers, deployer, network: NET, treasury: deployer.address, addressesPath, log: quiet,
        chain: { ...chain, wethUsdFeed: { feed: await stale.getAddress(), maxAge: 3600 } } }), /last updated .* beyond its 3600s limit/);
      // The mock has no description(), so expecting one fails the same way a wrong address would.
      await expectRejects(deployRouted({ ethers, deployer, network: NET, treasury: deployer.address, addressesPath, log: quiet,
        chain: { ...chain, pairCheckFeed: { ...chain.pairCheckFeed, description: "STETH / ETH" } } }), /./);
      expect(await ethers.provider.getTransactionCount(deployer.address)).to.equal(nonce);
    });

    it("the production configuration is Ethereum's, with feeds checked by description", function () {
      expect(ETHEREUM_ROUTED.wethUsdFeed.description).to.equal("ETH / USD");
      expect(ETHEREUM_ROUTED.pairCheckFeed.description).to.equal("STETH / ETH");
      expect(ETHEREUM_ROUTED.rateSelector).to.equal(ethers.id("stEthPerToken()").slice(0, 10));
      expect(ETHEREUM_ROUTED.aggregators.map((a) => a.functions)).to.deep.equal([["0xe21fd0e9"], ["0x07ed2379"]]);
      // Each aggregator's one function is its general swap, and approval goes to the router itself.
      expect(ethers.id("swap(address,(address,address,address,address,uint256,uint256,uint256),bytes)").slice(0, 10)).to.equal("0x07ed2379");
      for (const a of ETHEREUM_ROUTED.aggregators) expect(a.spender).to.equal(a.target);
    });
  });

  describe("The deployment", function () {
    before(async function () {
      d = await deployRouted({ ethers, deployer, network: NET, chain, treasury: deployer.address, kycRegistry: await carryKyc.getAddress(),
        timelockDelay: DELAY, protocolFeeBps: 0, addressesPath, log: quiet });
      record = JSON.parse(fs.readFileSync(addressesPath, "utf8"))[NET].routed;
    });

    it("has its own registry and reserve, and shares the identity registry", async function () {
      expect(await d.factory.kycRegistry()).to.equal(await carryKyc.getAddress());
      expect(record.kycShared).to.equal(true);
      expect(await d.factory.assetRegistry()).to.equal(await d.registry.getAddress());
      expect(await d.factory.insurancePool()).to.equal(await d.reserve.getAddress());
      expect(await d.executor.vaults()).to.equal(await d.reserve.getAddress());
      expect(await d.template.PRICE_ROUTER()).to.equal(await d.router.getAddress());
      expect(await d.template.SWAP_EXECUTOR()).to.equal(await d.executor.getAddress());
      expect(await d.registry.poolFeeTier(T, W)).to.equal(BigInt(FEE));
      expect(d.named).to.equal(true);
    });

    it("writes the record under routed, with the carry record's key names, the audit status and the aggregator", async function () {
      for (const k of ["assetRegistry", "insurancePool", "vaultFactory", "priceRouter", "swapExecutor", "kycRegistry", "vaultImplementation", "vaultLens"]) {
        expect(ethers.isAddress(record[k]), k).to.equal(true);
      }
      expect(record.tokens).to.deep.equal({ WETH: W, wstETH: T });
      expect(record.auditStatus).to.match(/NOT AUDITED/);
      expect(record.auditStatus).to.match(/Audited by Zealynx — fixes under verification, final report pending/);
      expect(record.aggregators[0].status).to.equal("queued");
    });

    it("announces, and does not yet apply, the three timelocked actions: no loan opens, no aggregator is approved", async function () {
      const labels = (readPending()[NET] || []).map((p) => p.label).join(" | ");
      expect(labels).to.match(/outage detection OFF/);
      expect(labels).to.match(/Routed InsurancePool.setVaultFactory/);
      expect(labels).to.match(/aggregator Test aggregator/);
      const [approved] = await d.executor.aggregator(await agg.getAddress());
      expect(approved).to.equal(false);
      await weth.mint(lender.address, P);
      await weth.connect(lender).approve(await d.factory.getAddress(), P);
      await expect(d.factory.connect(lender).deployVaultWithTier(W, borrower.address, P, APR, TERM, false, D, ethers.ZeroAddress, 0)).to.be.reverted;
    });

    it("after the delay, the announcements execute and the reserve is funded", async function () {
      await time.increase(DELAY + 1);
      await refresh();
      const done = await executePending();
      expect(done.length).to.equal(3);
      expect(await d.reserve.vaultFactory()).to.equal(await d.factory.getAddress());
      const [approved] = await d.executor.aggregator(await agg.getAddress());
      expect(approved).to.equal(true);
      expect(await d.registry.outageGapThreshold()).to.equal(0n);
      await weth.mint(deployer.address, RESERVE);
      await weth.approve(await d.reserve.getAddress(), RESERVE);
      await d.reserve.fund(W, RESERVE);
      const [ok, out] = await d.router.quote(T, W, E("1"));
      expect(ok).to.equal(true);
      expect(F(out)).to.be.closeTo(1.25, 0.001);
      ready = await takeSnapshot();
    });
  });

  describe("Whole loans", function () {
    beforeEach(async function () { await ready.restore(); });

    it("normal quarter: buys through the approved aggregator, settles through the fallback pool, lender paid in full", async function () {
      const { vault } = await openLoan();
      expect(await d.reserve.isRegisteredVault(await vault.getAddress())).to.equal(true);
      // The aggregator pays 0.1% better than the pool, so buying with the whole
      // principal would value the holding just over 100% of it: the exposure budget
      // refuses that, as it should. 199 WETH stays inside.
      await expect(vault.connect(borrower).swap(T, P, 1n, via(agg, W, T, P))).to.be.revertedWith("Holdings exceed exposure budget");
      await expect(vault.connect(borrower).swap(T, E("199"), 1n, via(agg, W, T, E("199"))))
        .to.emit(vault, "RouteUsed").withArgs(W, T, await agg.getAddress());
      expect(await vault.heldAmount(T)).to.equal(E("159.399"));
      await toDeadline(vault);
      await vault.connect(lender).settle([], []);
      const r = await outcome(vault);
      console.log(`      [normal: returned ${F(r.returned).toFixed(2)}, lender ${F(r.lender).toFixed(2)}, borrower ${F(r.borrower).toFixed(2)}, reserve ${F(r.draw).toFixed(2)} WETH]`);
      expect(r.draw).to.equal(0n);
      expect(r.lender).to.equal(P + r.fee);
      expect(await wst.balanceOf(await vault.getAddress())).to.equal(0n);
    });

    it("a 15% loss at settlement: the routed reserve restores the lender's principal, the borrower gets nothing", async function () {
      const { vault } = await openLoan();
      await vault.connect(borrower).swap(T, P, 1n, FALLBACK);
      const reserveBefore = await weth.balanceOf(await d.reserve.getAddress());
      await toDeadline(vault, 1.25 * 0.85);
      await vault.connect(lender).settle([], []);
      const r = await outcome(vault);
      console.log(`      [15% loss: returned ${F(r.returned).toFixed(2)}, reserve paid ${F(r.draw).toFixed(2)}, lender ${F(r.lender).toFixed(2)} WETH]`);
      expect(r.returned).to.be.lessThan(P);
      expect(r.draw).to.equal(P - r.returned);
      expect(r.lender).to.equal(P);
      expect(r.borrower).to.equal(0n);
      expect(reserveBefore - (await weth.balanceOf(await d.reserve.getAddress()))).to.equal(r.draw);
    });

    it("a keeper settles after grace, through the fallback pool only", async function () {
      const { vault } = await openLoan();
      await vault.connect(borrower).swap(T, P, 1n, FALLBACK);
      const grace = await d.registry.swapBackGracePeriod();
      await time.increaseTo((await vault.deadline()) + 1n);
      await refresh();
      await expect(vault.connect(keeper).settle([], [])).to.be.revertedWith("Grace period: only lender or borrower may settle");
      await time.increaseTo((await vault.deadline()) + grace + 3600n);
      await refresh();
      await expect(vault.connect(keeper).settle([T], [via(agg, T, W, E("160"))])).to.be.revertedWith("Only the parties may choose routes");
      await vault.connect(keeper).settle([], []);
      expect(await vault.isSettled()).to.equal(true);
      const r = await outcome(vault);
      expect(r.lender).to.equal(P + r.fee);
    });

    it("an unreadable price mid-loan blocks purchases, and settlement waits until it is readable again", async function () {
      const { vault } = await openLoan();
      await vault.connect(borrower).swap(T, E("100"), 1n, FALLBACK);
      await stEthEth.setAnswer(E("0.99"));                  // the market feed and the pool now differ by 1%: beyond the 0.5% gap
      const [ok] = await d.router.quote(T, W, E("1"));
      expect(ok).to.equal(false);
      await expect(vault.connect(borrower).swap(T, E("50"), 1n, FALLBACK)).to.be.revertedWith("Price unavailable");
      await time.increaseTo((await vault.deadline()) + 1n);
      await ethUsd.setAnswer(await ethUsd.answer()); await stEthEth.setAnswer(E("0.99"));
      await expect(vault.connect(lender).settle([], [])).to.be.revertedWith("Price unavailable");
      await stEthEth.setAnswer(E("1"));
      await vault.connect(lender).settle([], []);
      expect((await outcome(vault)).lender).to.equal(P + (await vault.settledFee()));
    });

    it("a stale feed also makes the price unreadable", async function () {
      const { vault } = await openLoan();
      await time.increase(86400 + 60);                       // past the stETH/ETH age limit, with no update
      await ethUsd.setAnswer(await ethUsd.answer());
      await expect(vault.connect(borrower).swap(T, E("50"), 1n, FALLBACK)).to.be.revertedWith("Price unavailable");
      await refresh();
      await vault.connect(borrower).swap(T, E("50"), 1n, FALLBACK);
    });

    it("the size cap holds: lowered at once to $300,000 (100 WETH), a 200 WETH purchase is refused", async function () {
      await d.router.setMaxPositionUsd(T, 300_000n * 10n ** 18n);      // lowering is immediate
      const { vault } = await openLoan();
      await expect(vault.connect(borrower).swap(T, P, 1n, FALLBACK)).to.be.revertedWith("Exceeds the size cap for this asset");
      await vault.connect(borrower).swap(T, E("100"), 1n, FALLBACK);
      // Raising it back waits on the timelock.
      await expect(d.router.setMaxPositionUsd(T, 1_000_000n * 10n ** 18n)).to.be.reverted;
    });

    it("hostile aggregators: an unapproved one is refused; an approved one that pays short fails the entry check", async function () {
      const { vault } = await openLoan();
      const Agg = await ethers.getContractFactory("MockAggregator");
      const rogue = await Agg.deploy(); await rogue.setRate(8, 10); await wst.mint(await rogue.getAddress(), E("1000"));
      await expect(vault.connect(borrower).swap(T, P, 1n, via(rogue, W, T, P))).to.be.reverted;

      // Approving one takes the full timelock.
      const short = await Agg.deploy(); await short.setRate(8, 10); await short.setMode(2); await wst.mint(await short.getAddress(), E("1000"));
      const args = [await short.getAddress(), await short.getAddress(), [SWAP_SEL]];
      await expect(d.executor.addAggregator(...args)).to.be.reverted;
      await d.executor.queueAction(ethers.keccak256(d.executor.interface.encodeFunctionData("addAggregator", args)));
      await time.increase(DELAY + 1); await refresh();
      await d.executor.addAggregator(...args);
      await expect(vault.connect(borrower).swap(T, P, 1n, via(short, W, T, P)))
        .to.be.revertedWith("Execution too far below the reference price");
      // Removing one is immediate.
      await d.executor.removeAggregator(await short.getAddress());
      const [approved] = await d.executor.aggregator(await short.getAddress());
      expect(approved).to.equal(false);
    });

    it("the routed executor refuses anyone but a routed vault", async function () {
      await weth.mint(outsider.address, E("1"));
      await weth.connect(outsider).transfer(await d.executor.getAddress(), E("1"));
      await expect(d.executor.connect(outsider).execute(W, T, E("1"), FALLBACK)).to.be.revertedWith("Only registered vaults");
    });
  });
});
