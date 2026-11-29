const { expect } = require("chai");
const { ethers } = require("hardhat");
const { mine, time } = require("@nomicfoundation/hardhat-toolbox/network-helpers");
const { survey, findV4Pools, setRequestTimeout, poolId, sortedKey, hookPermissions, wethUsdFromSqrt, measureBlockTime, historyVerdict, poolHistory, UNI } = require("../scripts/survey-robinhood-v4");
const FACTORY_ARTIFACT = require("@uniswap/v3-core/artifacts/contracts/UniswapV3Factory.sol/UniswapV3Factory.json");
const POOL_ARTIFACT = require("@uniswap/v3-core/artifacts/contracts/UniswapV3Pool.sol/UniswapV3Pool.json");

/**
 * Aggregator build step 3b research: the helpers inside
 * scripts/survey-robinhood-v4.js, checked locally. The survey itself reads
 * Robinhood Chain mainnet, which only Jamie's machine can reach.
 */
describe("survey-robinhood-v4.js helpers (step 3b research)", function () {
  const A = "0x00000000000000000000000000000000000000a1";
  const B = "0x00000000000000000000000000000000000000b2";

  it("computes a Uniswap V4 pool id exactly as v4-core does", async function () {
    const helper = await (await ethers.getContractFactory("MockPoolIdHelper")).deploy();
    for (const key of [
      sortedKey(B, A, 3000, 60),
      sortedKey(A, ethers.ZeroAddress, 500, 10),
      sortedKey(A, B, 0x800000, 1, "0x00000000000000000000000000000000000020C0"),
      sortedKey(A, B, 100, -1 + 2, "0x1234567890123456789012345678901234560088"),
    ]) {
      expect(poolId(key)).to.equal(await helper.toId(key));
    }
  });

  it("orders the two currencies as V4 does: lower address first, native ETH (zero) always first", function () {
    const k = sortedKey(B, A, 3000, 60);
    expect([k.currency0, k.currency1]).to.deep.equal([ethers.getAddress(A), ethers.getAddress(B)]);
    expect(sortedKey(A, ethers.ZeroAddress, 500, 10).currency0).to.equal(ethers.ZeroAddress);
  });

  it("reads a hook's permissions from its address and classes the risk", function () {
    expect(hookPermissions(ethers.ZeroAddress).cls).to.equal("no hook");
    const liqOnly = hookPermissions("0x0000000000000000000000000000000000000a00");   // bits 11 and 9
    expect(liqOnly.flags).to.deep.equal(["beforeAddLiquidity", "beforeRemoveLiquidity"]);
    expect(liqOnly.cls).to.match(/does not run on swaps/);
    const swaps = hookPermissions("0x00000000000000000000000000000000000000C0");    // bits 7 and 6
    expect(swaps.flags).to.deep.equal(["beforeSwap", "afterSwap"]);
    expect(swaps.cls).to.match(/can refuse a swap; cannot change its amounts/);
    const takes = hookPermissions("0x0000000000000000000000000000000000000088");    // bits 7 and 3
    expect(takes.flags).to.deep.equal(["beforeSwap", "beforeSwapReturnsDelta"]);
    expect(takes.cls).to.match(/CAN CHANGE SWAP AMOUNTS/);
  });

  it("prices WETH in dollars from a WETH/USDG pool's sqrt price, whichever token sorts first", function () {
    const isqrt = (n) => { let x = n, y = (x + 1n) / 2n; while (y < x) { x = y; y = (x + n / x) / 2n; } return x; };
    const Q192 = 2n ** 192n;
    const weth = { address: "0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73", decimals: 18 };
    const usdg = { address: "0x5fc5360d0400a0fd4f2af552add042d716f1d168", decimals: 6 };
    // WETH is token0 here: price = 3,000 USDG (6 dp) per WETH (18 dp).
    const sqrt = isqrt((3000n * 10n ** 6n * Q192) / 10n ** 18n);
    expect(Number(ethers.formatUnits(wethUsdFromSqrt(sqrt, weth, usdg), 18))).to.be.closeTo(3000, 0.01);
    // The same market with the order swapped (a USDG address below WETH's).
    const usdgLow = { address: "0x0000000000000000000000000000000000000001", decimals: 6 };
    const sqrt2 = isqrt((10n ** 18n * Q192) / (3000n * 10n ** 6n));
    expect(Number(ethers.formatUnits(wethUsdFromSqrt(sqrt2, weth, usdgLow), 18))).to.be.closeTo(3000, 0.01);
  });

  it("refuses to run anywhere but Robinhood Chain", async function () {
    let err;
    try { await survey({ provider: ethers.provider, log: () => {} }); } catch (e) { err = e; }
    expect(String(err && err.message)).to.match(/not Robinhood Chain \(4663\)/);
  });

  describe("the pool search (stand-in PoolManager at the real address)", function () {
    const T1 = "0x00000000000000000000000000000000000000d1";
    const T2 = "0x00000000000000000000000000000000000000d2";
    const OTHER = "0x00000000000000000000000000000000000000ee";
    const HOOK = "0x00000000000000000000000000000000000000C0";
    let pm, from, to;

    before(async function () {
      const art = await ethers.getContractFactory("MockV4InitEmitter");
      const tmp = await art.deploy();
      await ethers.provider.send("hardhat_setCode", [UNI.v4PoolManager, await ethers.provider.getCode(await tmp.getAddress())]);
      pm = await ethers.getContractAt("MockV4InitEmitter", UNI.v4PoolManager);
      from = await ethers.provider.getBlockNumber() + 1;
      await pm.emitInit(T1, OTHER, 3000, 60, ethers.ZeroAddress);     // T1 as currency0
      await mine(50);
      await pm.emitInit(OTHER, T2, 0x800000, 1, HOOK);                 // T2 as currency1, hooked, dynamic fee
      await mine(50);
      await pm.emitInit(OTHER, ethers.Wallet.createRandom().address, 500, 10, ethers.ZeroAddress);   // neither: ignored
      to = await ethers.provider.getBlockNumber();
    });
    after(function () { setRequestTimeout(30_000); });

    it("finds pools naming any token as either currency, in one search for all tokens, and ignores the rest", async function () {
      const lines = [];
      const r = await findV4Pools(ethers.provider, [T1, T2], from, to, { maxSearches: 50, chunk: 1_000_000, log: (m) => lines.push(m) });
      expect(r.covered).to.equal(true);
      expect(r.found).to.have.length(2);
      expect(r.found.map((a) => a.hooks)).to.deep.equal([ethers.ZeroAddress, ethers.getAddress(HOOK)]);
      expect(Number(r.found[1].fee)).to.equal(0x800000);
      expect(r.searches).to.equal(2);                                   // one per currency position
      expect(lines.some((l) => /100% of the chain/.test(l))).to.equal(true);
    });

    it("shrinks its batch when the RPC refuses a range, and still finds everything", async function () {
      let refused = 0;
      const fussy = { getLogs: async (f) => {
        if (f.toBlock - f.fromBlock + 1 > 40) { refused++; throw new Error("range too large"); }
        return ethers.provider.getLogs(f);
      } };
      const r = await findV4Pools(fussy, [T1, T2], from, to, { maxSearches: 200, chunk: 1_000, minChunk: 10 });
      expect(refused).to.be.greaterThan(0);
      expect(r.covered).to.equal(true);
      expect(r.found).to.have.length(2);
    });

    it("gives up on a request that never answers, and on a used-up budget, saying why and how far it got", async function () {
      setRequestTimeout(100);
      const silent = { getLogs: () => new Promise(() => {}) };
      const r = await findV4Pools(silent, [T1], from, to, { maxSearches: 50, chunk: 1_000_000 });
      expect(r.covered).to.equal(false);
      expect(r.stopped).to.match(/refused even 10,000 blocks: no answer within 0.1 s/);
      setRequestTimeout(30_000);
      const tight = await findV4Pools(ethers.provider, [T1, T2], from, to, { maxSearches: 1, chunk: 1_000_000 });
      expect(tight.covered).to.equal(false);
      expect(tight.stopped).to.match(/search budget of 1 used up/);
    });
  });

  describe("block time and price-history coverage (added 29 Nov 2026)", function () {
    it("works out what a pool's history would cover if someone traded in every block, and the slots it needs", function () {
      // Robinhood-like: 0.1 s blocks. 7,200 slots cover only 12 minutes of trading in every block.
      const fast = historyVerdict({ slots: 7200, oldestAgeSeconds: 4 * 3600, blockSeconds: 0.1 });
      expect(fast.worstCaseSeconds).to.be.closeTo(720, 1e-9);
      expect(fast.nowOk).to.equal(true);            // fine today, because the pool is quiet
      expect(fast.worstOk).to.equal(false);         // but an attacker could cycle it
      expect(fast.slotsNeeded).to.equal(22501);     // 1,800 s / 0.1 s x 1.25, plus one
      expect(fast.growBy).to.equal(22501 - 7200);
      // Ethereum-like: 12 s blocks. The audited 1,801 slots reach far beyond 30 minutes.
      const slow = historyVerdict({ slots: 1801, oldestAgeSeconds: 6 * 3600, blockSeconds: 12 });
      expect(slow.worstOk).to.equal(true);
      expect(slow.growBy).to.equal(0);
      // History that does not reach 30 minutes back right now: the price cannot be read now.
      expect(historyVerdict({ slots: 50, oldestAgeSeconds: 600, blockSeconds: 2 }).nowOk).to.equal(false);
    });

    it("measures time per block over a long and a recent span, and keeps the faster", async function () {
      const blocks = (secs) => ({ getBlock: async (n) => ({ timestamp: Math.floor(n * secs(n)) }) });
      const steady = await measureBlockTime(blocks(() => 0.25), 2_000_000);
      expect(steady.avgSeconds).to.be.closeTo(0.25, 1e-6);
      expect(steady.fastestSeconds).to.be.closeTo(0.25, 1e-6);
      // A chain that sped up recently: the recent span decides.
      const fake = { getBlock: async (n) => ({ timestamp: n <= 1_999_000 ? n : 1_999_000 + (n - 1_999_000) * 0.1 }) };
      const sped = await measureBlockTime(fake, 2_000_000);
      expect(sped.recentSeconds).to.be.closeTo(0.1, 1e-6);
      expect(sped.fastestSeconds).to.be.closeTo(0.1, 1e-6);
      expect(sped.avgSeconds).to.be.greaterThan(0.9);
    });

    it("reads a real V3 pool's oldest history record, before and after the ring wraps", async function () {
      const [deployer] = await ethers.getSigners();
      const Mock = await ethers.getContractFactory("MockERC20");
      const a = await Mock.deploy("A", "A", 18), b = await Mock.deploy("B", "B", 18);
      const factory = await new ethers.ContractFactory(FACTORY_ARTIFACT.abi, FACTORY_ARTIFACT.bytecode, deployer).deploy();
      await factory.createPool(await a.getAddress(), await b.getAddress(), 3000);
      const poolAddr = await factory.getPool(await a.getAddress(), await b.getAddress(), 3000);
      const pool = new ethers.Contract(poolAddr, POOL_ARTIFACT.abi, deployer);
      await pool.initialize(2n ** 96n);                         // writes the first record
      const t0 = await time.latest();
      await pool.increaseObservationCardinalityNext(3);
      const lp = await (await ethers.getContractFactory("UniswapLiquidityHelper")).deploy();
      for (const t of [a, b]) await t.mint(await lp.getAddress(), 10n ** 30n);
      const write = async () => { await time.increase(600); await lp.addFullRangeLiquidity(poolAddr, 10n ** 18n); };
      const read = async () => {
        const p = new ethers.Contract(poolAddr, ["function slot0() view returns (uint160, int24, uint16 observationIndex, uint16 observationCardinality, uint16, uint8, bool)",
          "function observations(uint256) view returns (uint32 blockTimestamp, int56, uint160, bool initialized)"], deployer);
        return poolHistory(p, await p.slot0(), await time.latest(), 1);
      };
      await write();                                            // the first mint only switches the 3 slots on
      let h = await read();
      expect(h.oldestAgeSeconds).to.equal((await time.latest()) - t0);   // not wrapped: the record from initialisation
      for (let i = 0; i < 4; i++) await write();                // 4 more records into 3 slots: the ring has wrapped
      h = await read();
      expect(h.slots).to.equal(3);
      expect(h.oldestAgeSeconds).to.be.lessThan((await time.latest()) - t0);
      expect(h.oldestAgeSeconds).to.be.at.least(1200);          // the oldest live record is two writes back
      expect(h.worstCaseSeconds).to.equal(3);                   // 3 slots x 1 s blocks
      expect(h.worstOk).to.equal(false);
    });
  });
});
