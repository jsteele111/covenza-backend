const { expect } = require("chai");
const { ethers } = require("hardhat");
const { measurePlanExitDepth, measureAsset, scanFeeTiers, describeTiers, surveyChain, SURVEY_CHAINS, describe: describeResults } = require("../scripts/measure-plan-exit-depth");
const { setupPurchasePlan } = require("./helpers/purchasePlanSetup");

/**
 * Purchase Plan build step 7: scripts/measure-plan-exit-depth.js, on real
 * Uniswap V3 pools and Uniswap's real QuoterV2 (the stand-in tokens and feeds
 * of test/helpers/purchasePlanSetup.js). The Ethereum fork test
 * (PurchasePlanEthereum.test.js) runs the same script on the real pools.
 *
 * A full-range pool with $50M each side: selling $X costs about
 * X / ($50M + X) plus the 0.05% fee, so 2% is reached near $990,000, i.e. a
 * largest plan near $99,000.
 */
describe("measure-plan-exit-depth.js: the largest plan each pool can carry (listing standard 4)", function () {
  this.timeout(900_000);
  const USDC = (x) => ethers.parseUnits(String(x), 6);
  let deployer, deep, half;

  before(async function () {
    [deployer] = await ethers.getSigners();
    deep = await setupPurchasePlan({ ethers, deployer, withQuoter: true, poolUsd: 50_000_000 });
  });
  after(() => { deep && deep.cleanup(); half && half.cleanup(); });

  it("finds the largest plan where selling 10x costs at most 2%, and recommends half of it, to a whole $5,000, with a cap of 10x", async function () {
    await deep.refreshFeeds();
    const [btc, eth] = await measurePlanExitDepth({ ethers, runner: ethers.provider, chain: deep.chain });
    for (const r of [btc, eth]) {
      expect(r.measured, r.symbol).to.be.within(USDC(90_000), USDC(105_000));
      expect(r.atMeasured.ok).to.equal(true);
      expect(r.atMeasured.exitBps).to.be.within(190n, 200n);
      expect(r.recommended).to.equal(USDC(45_000));
      expect(r.cap).to.equal(USDC(450_000));
      expect(r.atRecommended.exitBps).to.be.lessThan(120n);
      expect(r.tooThin).to.equal(false);
    }
    const lines = describeResults([btc, eth], deep.chain.loanAsset, ethers);
    expect(lines[1]).to.match(/^  a \$1,000 plan: selling 10x costs 0\.\d\d%, buying 0\.\d\d% \(the pool's gap from Chainlink, plus its fee\)$/);
    expect(lines[2]).to.equal(`  recommended largest plan $45,000 (half, less the pool fee's share, to a whole $5,000): selling 10x costs ${(Number(btc.atRecommended.exitBps) / 100).toFixed(2)}%, buying ${(Number(btc.atRecommended.entryBps) / 100).toFixed(2)}%`);
    expect(lines[3]).to.equal("  recommended cap on open plans $450,000 (10x the largest plan)");
    console.log("      [" + lines[0] + "]");
  });

  it("the measured figure is the edge: $1,000 more fails the 2% test", async function () {
    await deep.refreshFeeds();
    const a = deep.chain.assets[1];
    const r = await measureAsset({ ethers, runner: ethers.provider, quoter: deep.chain.quoterV2, loan: deep.chain.loanAsset, asset: a });
    const edge = await r.check(r.measured + USDC(1_000));
    expect(edge.ok).to.equal(false);
    expect(edge.exitBps).to.be.greaterThan(200n);
  });

  it("the margin works: with the pool at half its depth, the recommended largest plan still passes", async function () {
    half = await setupPurchasePlan({ ethers, deployer, withQuoter: true, poolUsd: 25_000_000 });
    await half.refreshFeeds(); await deep.refreshFeeds();
    const [fullBtc] = await measurePlanExitDepth({ ethers, runner: ethers.provider, chain: deep.chain });
    const [halfBtc] = await measurePlanExitDepth({ ethers, runner: ethers.provider, chain: half.chain });
    expect(halfBtc.measured).to.be.within(USDC(45_000), USDC(52_000));
    expect(halfBtc.measured).to.be.at.least(fullBtc.recommended);
    console.log(`      [full depth: measured $${ethers.formatUnits(fullBtc.measured, 6)}, recommended $${ethers.formatUnits(fullBtc.recommended, 6)}; half depth: measured $${ethers.formatUnits(halfBtc.measured, 6)}]`);
  });

  it("a pool trading 10% below Chainlink counts against the asset: too thin, do not list", async function () {
    await deep.refreshFeeds();
    const f = deep.feeds.cbBTC;
    const was = await f.answer();
    await f.setAnswer((was * 110n) / 100n);
    const [btc] = await measurePlanExitDepth({ ethers, runner: ethers.provider, chain: deep.chain });
    expect(btc.tooThin).to.equal(true);
    expect(btc.measured).to.equal(0n);
    const text = describeResults([btc], deep.chain.loanAsset, ethers);
    expect(text[0]).to.match(/^cbBTC: TOO THIN at the 0\.05% pool\. .* Do not list\.$/);
    expect(text[1]).to.match(/even a \$1,000 plan: selling 10x costs 9\.\d\d%/);
    // The fee-tier scan: only the 0.05% pool exists here.
    const tiers = await scanFeeTiers({ ethers, runner: ethers.provider, quoter: deep.chain.quoterV2, factory: deep.chain.uniswapFactory,
      loan: deep.chain.loanAsset, asset: deep.chain.assets[0] });
    expect(tiers.map((t) => t.pool === null)).to.deep.equal([true, false, true, true]);
    expect(tiers[1].exitBps).to.be.greaterThan(900n);
    expect(describeTiers("cbBTC", "USDC", tiers)[0]).to.equal("  cbBTC/USDC 0.01%: no pool");
    await f.setAnswer(was);
  });

  it("refuses a stale feed rather than measuring against an old price, and sends nothing", async function () {
    const block = await ethers.provider.getBlockNumber();
    const stale = JSON.parse(JSON.stringify(deep.chain, (k, v) => (typeof v === "bigint" ? v.toString() : v)));
    stale.assets[0].feed.maxAge = 1;
    await ethers.provider.send("evm_increaseTime", [5]);
    await ethers.provider.send("evm_mine", []);
    const b2 = await ethers.provider.getBlockNumber();
    let err;
    try { await measurePlanExitDepth({ ethers, runner: ethers.provider, chain: stale }); } catch (e) { err = e; }
    expect(String(err && err.message)).to.match(/over its 1s limit/);
    expect(await ethers.provider.getBlockNumber()).to.equal(b2);
    expect(b2).to.equal(block + 1);
  });

  it("the chain survey: checks the chain and every feed's name, measures, and lists every fee tier, including bitcoin against WETH", async function () {
    await deep.refreshFeeds();
    const chain = { ...deep.chain, chainId: 31337n, extraPairs: [["cbBTC", "WETH"]] };
    const lines = [];
    await surveyChain({ ethers, provider: ethers.provider, name: "local", chain, log: (l) => lines.push(l) });
    const text = lines.join("\n");
    expect(text).to.match(/=== LOCAL \(chain 31337\)/);
    expect(text).to.contain("cbBTC: measured largest plan");
    expect(text).to.contain("  cbBTC/USDC 0.05%: pool 0x");
    expect(text).to.contain("  cbBTC/WETH 0.05%: no pool");

    let err;
    try { await surveyChain({ ethers, provider: ethers.provider, name: "base", chain: SURVEY_CHAINS.base, log: () => {} }); } catch (e) { err = e; }
    expect(String(err && err.message)).to.equal("base: connected to chain 31337, expected 8453.");

    const wrong = { ...chain, assets: [{ ...chain.assets[0], feed: { ...chain.assets[0].feed, description: "cbBTC / USD" } }] };
    err = undefined;
    try { await surveyChain({ ethers, provider: ethers.provider, name: "local", chain: wrong, log: () => {} }); } catch (e) { err = e; }
    expect(String(err && err.message)).to.match(/calls itself "BTC \/ USD", expected "cbBTC \/ USD": wrong address/);
  });

  it("the survey's built-in chains: Ethereum, Base and Arbitrum, each with USDC, a bitcoin token and WETH", function () {
    expect(Object.keys(SURVEY_CHAINS)).to.deep.equal(["ethereum", "base", "arbitrum"]);
    expect(SURVEY_CHAINS.base.assets.map((a) => a.symbol)).to.deep.equal(["cbBTC", "WETH"]);
    expect(SURVEY_CHAINS.arbitrum.assets.map((a) => a.symbol)).to.deep.equal(["WBTC", "WETH"]);
    for (const c of Object.values(SURVEY_CHAINS)) {
      for (const t of [c.loanAsset, ...c.assets]) expect(t.feed.description, t.symbol).to.match(/ \/ USD$/);
    }
  });

  it("against a non-dollar currency (bitcoin/WETH), a $1,000 plan is $1,000 of WETH at its feed, not 1,000 WETH", async function () {
    await deep.refreshFeeds();
    const [cb, w] = deep.chain.assets;
    // No cbBTC/WETH pool here: measure WETH against cbBTC's feed the other way round is not possible either,
    // so check the conversion directly: a "$1,000" plan priced in WETH is 1/3 WETH at $3,000.
    const r = await measureAsset({ ethers, runner: ethers.provider, quoter: deep.chain.quoterV2, loan: w, asset: { ...cb, poolFee: 500 }, maxUsd: 1000n });
    const one = await r.check(ethers.parseEther("1") / 3n);   // what $1,000 means in WETH
    expect(r.baseline.plan).to.equal(one.plan);
  });
});
