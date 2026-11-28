const { expect } = require("chai");
const { ethers } = require("hardhat");
const { mine } = require("@nomicfoundation/hardhat-toolbox/network-helpers");
const { survey, findV4Pools, setRequestTimeout, poolId, sortedKey, hookPermissions, wethUsdFromSqrt, UNI } = require("../scripts/survey-robinhood-v4");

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
});
