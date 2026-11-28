const { expect } = require("chai");
const { time } = require("@nomicfoundation/hardhat-toolbox/network-helpers");
const { ethers, network } = require("hardhat");
const { ETHEREUM } = require("../scripts/deploy-ethereum-carry");
const { inspectPool, growPoolHistory } = require("../scripts/grow-pool-history");

/**
 * PriceRouter (aggregator build step 2, NOT AUDITED) against the REAL
 * Ethereum mainnet: the real Uniswap V3 wstETH/WETH 0.01% pool, the real
 * Chainlink ETH/USD and stETH/ETH feeds, and wstETH's real stEthPerToken().
 * On a fork, so nothing is sent to the real chain.
 *
 * Opt-in:  ETHEREUM_MAINNET_RPC_URL in .env, and FORK_ETHEREUM=1 for the run.
 *
 * A small stand-in registry supplies what the AssetRegistry would (the
 * approved pool and its minimum depth), so this test needs no deployment.
 */
const RPC = process.env.ETHEREUM_MAINNET_RPC_URL;
const ENABLED = !!RPC && process.env.FORK_ETHEREUM === "1";
const FORK_BLOCK = 26_462_600;   // the block the other Ethereum fork tests use
const E = ethers.parseEther;

// Chainlink proxies on Ethereum mainnet. The test checks each feed's own description.
const ETH_USD = "0x5f4eC3Df9cbd43714FE2740f5E3616155c5b8419";
const STETH_ETH = "0x86392dC19c0b719886221c78AB11eb8Cf5c52812";
const FEED_ABI = [
  "function description() view returns (string)",
  "function decimals() view returns (uint8)",
  "function latestRoundData() view returns (uint80, int256, uint256, uint256, uint80)",
  "function aggregator() view returns (address)",
];
const AGG_ABI = ["function minAnswer() view returns (int192)", "function maxAnswer() view returns (int192)"];

async function bounds(addr) {
  try {
    const agg = new ethers.Contract(await new ethers.Contract(addr, FEED_ABI, ethers.provider).aggregator(), AGG_ABI, ethers.provider);
    return [await agg.minAnswer(), await agg.maxAnswer()];
  } catch { return [0n, 0n]; }
}

(ENABLED ? describe : describe.skip)("PriceRouter on an Ethereum mainnet fork: real pool, real Chainlink feeds", function () {
  this.timeout(1_800_000);
  let deployer, reg, router, report = [];

  before(async function () {
    await network.provider.request({ method: "hardhat_reset", params: [{ forking: { jsonRpcUrl: RPC, blockNumber: FORK_BLOCK } }] });
    [deployer] = await ethers.getSigners();
    const lib = await (await ethers.getContractFactory("UniswapTwap")).deploy();
    reg = await (await ethers.getContractFactory("MockRegistryForPrices")).deploy(ETHEREUM.uniswapFactory);
    await reg.setPool(ETHEREUM.wstETH, ETHEREUM.weth, ETHEREUM.poolFee, 1n);
    const PR = await ethers.getContractFactory("PriceRouter", { libraries: { UniswapTwap: await lib.getAddress() } });
    router = await PR.deploy(deployer.address, await reg.getAddress(), 0);
  });

  after(async function () {
    console.log("\n      " + report.join("\n      ") + "\n");
    await network.provider.request({ method: "hardhat_reset", params: [] });
  });

  it("the feeds are the ones we think they are, and read cleanly", async function () {
    const ethUsd = new ethers.Contract(ETH_USD, FEED_ABI, ethers.provider);
    const stEth = new ethers.Contract(STETH_ETH, FEED_ABI, ethers.provider);
    expect(await ethUsd.description()).to.equal("ETH / USD");
    expect(await stEth.description()).to.equal("STETH / ETH");
    const now = await time.latest();
    const [, a1, , u1] = await ethUsd.latestRoundData();
    const [, a2, , u2] = await stEth.latestRoundData();
    report.push(`Fork block ${FORK_BLOCK}. ETH/USD ${ethers.formatUnits(a1, 8)} (updated ${now - Number(u1)}s before), ` +
      `stETH/ETH ${ethers.formatUnits(a2, 18)} (updated ${Math.round((now - Number(u2)) / 60)} min before)`);
  });

  it("sets the sources: WETH in dollars, wstETH/WETH as a matched pair checked against stETH/ETH x stEthPerToken (0.5%)", async function () {
    const [min1, max1] = await bounds(ETH_USD);
    const [min2, max2] = await bounds(STETH_ETH);
    report.push(`Feed bounds read from the aggregators: ETH/USD ${min1}..${max1}; stETH/ETH ${min2}..${max2}`);
    // Age limits: the feed's heartbeat plus a margin, and room for the test's own time travel.
    await router.setTokenSource(ETHEREUM.weth, { fixedOne: false, usd: { feed: ETH_USD, maxAge: 2 * 3600, minAnswer: min1, maxAnswer: max1 }, checkToken: ethers.ZeroAddress, checkGapBps: 0, stockToken: false });
    await router.setPairSource(ETHEREUM.wstETH, ETHEREUM.weth, {
      check: { feed: STETH_ETH, maxAge: 86400 + 3600, minAnswer: min2, maxAnswer: max2 },
      rate: ETHEREUM.wstETH, rateSelector: ethers.id("stEthPerToken()").slice(0, 10), gapBps: 50,
    });
  });

  it("as the real pool stands (400 history slots), the pair is unreadable: the audited KRAIT-004 check", async function () {
    const [ok] = await router.quote(ETHEREUM.wstETH, ETHEREUM.weth, E("1"));
    expect(ok).to.equal(false);
    report.push("As it stands: wstETH/WETH unreadable (400 history slots; KRAIT-004 needs more than 1,800).");
  });

  it("once the history is extended and live, prices wstETH both ways within 0.5% of the market feed x rate", async function () {
    const cfg = { factory: ETHEREUM.uniswapFactory, tokenA: ETHEREUM.wstETH, tokenB: ETHEREUM.weth, fee: ETHEREUM.poolFee, window: 1800 };
    let r = await inspectPool({ ethers, ...cfg });
    await growPoolHistory({ ethers, signer: deployer, pool: r.pool, target: r.target });
    r = await inspectPool({ ethers, ...cfg });
    // Stand in for the market until the new slots switch on (as in the deploy rehearsal).
    const lp = await (await ethers.getContractFactory("UniswapLiquidityHelper", deployer)).deploy();
    const weth = new ethers.Contract(ETHEREUM.weth, ["function deposit() payable", "function transfer(address,uint256) returns (bool)"], deployer);
    const wst = new ethers.Contract(ETHEREUM.wstETH, ["function transfer(address,uint256) returns (bool)", "function balanceOf(address) view returns (uint256)", "function stEthPerToken() view returns (uint256)"], deployer);
    await weth.deposit({ value: E("2") });
    await weth.transfer(await lp.getAddress(), E("2"));
    await deployer.sendTransaction({ to: ETHEREUM.wstETH, value: E("2") });
    await wst.transfer(await lp.getAddress(), await wst.balanceOf(deployer.address));
    const pool = new ethers.Contract(r.pool, ["function slot0() view returns (uint160, int24 tick, uint16, uint16, uint16, uint8, bool)"], deployer);
    for (let i = 0; i < r.entriesToSwitchOn; i++) {
      const tick = Number((await pool.slot0()).tick);
      await lp.addRangeLiquidity(r.pool, tick - 10, tick + 10, 1000n);
    }
    await time.increase(1860);

    const [ok, out] = await router.quote(ETHEREUM.wstETH, ETHEREUM.weth, E("1"));
    expect(ok, "wstETH -> WETH should be readable").to.equal(true);
    const [ok2, back] = await router.quote(ETHEREUM.weth, ETHEREUM.wstETH, out);
    expect(ok2).to.equal(true);
    expect(Number(ethers.formatEther(back))).to.be.closeTo(1, 0.0001);

    const [, steth] = await new ethers.Contract(STETH_ETH, FEED_ABI, ethers.provider).latestRoundData();
    const rate = await wst.stEthPerToken();
    const check = (Number(ethers.formatEther(steth)) * Number(ethers.formatEther(rate)));
    const pool30 = Number(ethers.formatEther(out));
    const gapPct = Math.abs(pool30 - check) / check * 100;
    report.push(`Pool 30-min average: 1 wstETH = ${pool30.toFixed(5)} WETH; check (stETH/ETH x stEthPerToken ${Number(ethers.formatEther(rate)).toFixed(5)}) = ${check.toFixed(5)}; gap ${gapPct.toFixed(3)}% (limit 0.5%)`);
    expect(gapPct).to.be.lessThan(0.5);
  });

  it("converts a $1,000,000 size cap into WETH at the real ETH/USD price", async function () {
    await router.setMaxPositionUsd(ETHEREUM.wstETH, E("1000000"));
    const cap = await router.maxPosition(ETHEREUM.wstETH, ETHEREUM.weth);
    const [, p] = await router.usdPrice(ETHEREUM.weth);
    expect(cap).to.be.greaterThan(0n);
    report.push(`Size cap $1,000,000 = ${Number(ethers.formatEther(cap)).toFixed(2)} WETH at $${Number(ethers.formatEther(p)).toFixed(2)}`);
  });
});
