const { expect } = require("chai");
const { time } = require("@nomicfoundation/hardhat-toolbox/network-helpers");
const { ethers } = require("hardhat");
const { BEBOP, BEBOP_RFQ_ROUTE, routerInterface, checkBebopRoute, bebopQuote } = require("../scripts/lib/bebop");
const { setupPurchasePlan } = require("./helpers/purchasePlanSetup");

/**
 * Purchase Plan build step 7b-2: Bebop's RFQ router as an approved purchase
 * route (Build Plan v2 design choice 4; "Covenza RFQ Venue Review - Bebop v1").
 *
 * A stand-in Bebop router with the real `swap` and `settle` signatures
 * (contracts/mocks/MockBebopRouter.sol) is approved in the swap module the way
 * the deploy settings approve the real one: the router only, `swap` only.
 * Everything else is real: the Purchase Plan contracts, Uniswap V3, the
 * price module and the 1% entry limit.
 */
describe("Bebop RFQ purchase route (build step 7b-2)", function () {
  this.timeout(900_000);
  const PRICE = 10_000;
  const POOL = { target: ethers.ZeroAddress, data: "0x" };
  let deployer, buyer, lender, other, attacker, s, bebop, executor, offerId;

  before(async function () {
    [deployer, buyer, lender, other, attacker] = await ethers.getSigners();
    bebop = await (await ethers.getContractFactory("MockBebopRouter")).deploy();
    const b = await bebop.getAddress();
    s = await setupPurchasePlan({ ethers, deployer, buyer, lender,
      extraAggregators: [{ name: "Bebop (RFQ)", target: b, spender: b, functions: [BEBOP.swapSelector] }] });
    executor = await s.d.executor.getAddress();
    await s.usdc.mint(deployer.address, s.USDC(1_000_000));
    await s.usdc.approve(s.d.reserve, ethers.MaxUint256);
    await s.d.reserve.fund(s.usdc, s.USDC(100_000));
    await s.usdc.mint(lender.address, s.USDC(500_000));
    await s.usdc.mint(buyer.address, s.USDC(500_000));
    await s.usdc.connect(lender).approve(s.d.factory, ethers.MaxUint256);
    await s.usdc.connect(buyer).approve(s.d.factory, ethers.MaxUint256);
    await s.weth.mint(b, ethers.parseEther("1000"));   // the market maker's side
    const tx = await s.d.factory.connect(lender).postOffer(s.weth, 1200, s.USDC(1_000), s.USDC(PRICE), s.USDC(PRICE * 20), 30 * 86400, false);
    offerId = s.d.factory.interface.parseLog((await tx.wait()).logs.find((l) => l.address === s.d.factory.target)).args.id;
  });
  after(() => s.cleanup());
  beforeEach(async () => s.refreshFeeds());

  /** A Bebop `swap` call as the API would build it, with any field changed. */
  async function quote(change = {}) {
    const price = s.USDC(PRICE);
    const [, ref] = await s.d.router.quote(s.usdc, s.weth, price);
    const o = {
      fromAmount: price, toAmount: ref, limitAmount: 0n,
      fromToken: await s.usdc.getAddress(), toToken: await s.weth.getAddress(),
      pmmFromToken: await s.usdc.getAddress(), pmmToToken: await s.weth.getAddress(),
      tokensOwner: executor, receiver: executor, originAddress: buyer.address,
      oracle: ethers.ZeroAddress, checker: ethers.ZeroAddress,
      info: BigInt(await time.latest()) + 60n, routerNonce: 1n, unsignedFlags: 0n,
      ...(change.order || {}),
    };
    if (change.toAmountBps) o.toAmount = (ref * BigInt(change.toAmountBps)) / 10000n;
    const data = routerInterface.encodeFunctionData(change.fn || "swap",
      change.fn === "settle" ? [price, o, "0x", "0x", "0x", change.hooks || [], "0x"] : [price, o, "0x", "0x", "0x", change.hooks || []]);
    return { route: { target: await bebop.getAddress(), data }, ref, order: o };
  }
  const start = (route, from = buyer) => s.d.factory.connect(from).startPlan(offerId, s.USDC(PRICE), route, 1n);
  async function planOf(tx) {
    const rc = await tx.wait();
    const ev = rc.logs.filter((l) => l.address === s.d.factory.target).map((l) => s.d.factory.interface.parseLog(l)).find((e) => e && e.name === "PlanCreated");
    return ethers.getContractAt("PurchasePlanVault", ev.args.vault);
  }

  it("the stand-in has the real router's selectors: swap 0x9586d0e8, settle 0xafbf9fa9", function () {
    expect(bebop.interface.getFunction("swap").selector).to.equal(BEBOP.swapSelector);
    expect(bebop.interface.getFunction("settle").selector).to.equal(BEBOP.settleSelector);
    expect(routerInterface.getFunction("swap").selector).to.equal(BEBOP.swapSelector);
    expect(BEBOP_RFQ_ROUTE).to.deep.equal({ name: "Bebop (RFQ)", target: BEBOP.router, spender: BEBOP.router, functions: ["0x9586d0e8"] });
  });

  it("an honest quote buys the plan's asset, and leaves nothing in the swap module and no approval behind", async function () {
    const { route, ref } = await quote();
    const plan = await planOf(await start(route));
    expect(await plan.assetHeld()).to.equal(ref);
    expect(await s.weth.balanceOf(executor)).to.equal(0n);
    expect(await s.usdc.balanceOf(executor)).to.equal(0n);
    expect(await s.usdc.allowance(executor, await bebop.getAddress())).to.equal(0n);
  });

  it("a quote that pays anyone but the swap module delivers nothing, so the purchase is undone", async function () {
    const { route } = await quote({ order: { receiver: attacker.address } });
    const before = await s.usdc.balanceOf(buyer.address);
    await expect(start(route)).to.be.reverted;
    expect(await s.usdc.balanceOf(buyer.address)).to.equal(before);
    expect(await s.weth.balanceOf(attacker.address)).to.equal(0n);
  });

  it("a quote made out to another taker is refused by the router", async function () {
    const { route } = await quote({ order: { tokensOwner: other.address } });
    await expect(start(route)).to.be.reverted;
  });

  it("a quote for one buyer cannot be used by anyone else (the origin check)", async function () {
    const { route } = await quote({ order: { originAddress: buyer.address } });
    await s.usdc.mint(other.address, s.USDC(50_000));
    await s.usdc.connect(other).approve(s.d.factory, ethers.MaxUint256);
    await s.kyc.verify(other.address, 7, ethers.id("other buyer case"));
    await expect(start(route, other)).to.be.reverted;      // another buyer front-running the quote
    await planOf(await start(route));                     // the buyer it was made for
  });

  it("an expired quote is refused", async function () {
    const { route } = await quote({ order: { info: BigInt(await time.latest()) - 1n } });
    await expect(start(route)).to.be.reverted;
  });

  it("a quote 2% short of the reference price is refused by the 1% entry limit; 0.5% short is accepted", async function () {
    await expect(start((await quote({ toAmountBps: 9800 })).route)).to.be.revertedWith("Execution too far below the reference price");
    const ok = await quote({ toAmountBps: 9950 });
    const plan = await planOf(await start(ok.route));
    expect(await plan.assetHeld()).to.equal((ok.ref * 9950n) / 10000n);
  });

  it("a hostile hook cannot take more than the trade: one that skims the sell tokens makes the whole purchase fail", async function () {
    const skim = s.usdc.interface.encodeFunctionData("transferFrom", [executor, attacker.address, 1n]);
    const hooks = [{ targetContract: await s.usdc.getAddress(), data: skim, hookSignature: "0x", flags: 0n }];
    await expect(start((await quote({ hooks })).route)).to.be.reverted;
    expect(await s.usdc.balanceOf(attacker.address)).to.equal(0n);
    expect(await s.usdc.balanceOf(executor)).to.equal(0n);
  });

  it("settle is never callable through the swap module: its function is not approved", async function () {
    await expect(start((await quote({ fn: "settle" })).route)).to.be.reverted;
    const [, , fns] = await s.d.executor.aggregator(await bebop.getAddress());
    expect([...fns]).to.deep.equal([BEBOP.swapSelector]);
  });

  it("after a default, a keeper still may not use a Bebop route: the approved pool only", async function () {
    const { route } = await quote();
    const plan = await planOf(await start(route));
    await time.increaseTo((await plan.dueDate(1)) + 2n * 86400n + 3600n);
    await s.refreshFeeds();
    const sellQuote = await quote();   // any Bebop route data
    await expect(plan.connect(other).sell(sellQuote.route, 1n)).to.be.reverted;
    await plan.connect(other).sell(POOL, 1n);
    expect((await plan.sale()).via).to.equal(ethers.ZeroAddress);
  });

  describe("the quote check (scripts/lib/bebop.js), before the buyer signs", function () {
    let ctx;
    before(async function () {
      ctx = { executor, buyer: buyer.address, sellToken: await s.usdc.getAddress(), buyToken: await s.weth.getAddress(), sellAmount: s.USDC(PRICE) };
    });
    const tx = (route, to = BEBOP.router) => ({ to, data: route.data, value: "0" });

    it("accepts a quote made out to our swap module (taker and receiver) and the buyer (origin)", async function () {
      const { route, ref } = await quote();
      const r = checkBebopRoute({ ...ctx, tx: tx(route), approvalTarget: BEBOP.router });
      expect(r.target).to.equal(BEBOP.router);
      expect(r.toAmount).to.equal(ref);
    });

    it("refuses the BebopSettlement contract, another target or approval, settle, ETH, and every wrong field", async function () {
      const { route } = await quote();
      expect(() => checkBebopRoute({ ...ctx, tx: tx(route, BEBOP.settlement) })).to.throw(/BebopSettlement contract, which is not approved/);
      expect(() => checkBebopRoute({ ...ctx, tx: tx(route, other.address) })).to.throw(/not the BebopRouter/);
      expect(() => checkBebopRoute({ ...ctx, tx: tx(route), approvalTarget: BEBOP.settlement })).to.throw(/asks for approval of/);
      expect(() => checkBebopRoute({ ...ctx, tx: { ...tx(route), value: "1" } })).to.throw(/sends ETH/);
      const settleQuote = await quote({ fn: "settle" });
      expect(() => checkBebopRoute({ ...ctx, tx: tx(settleQuote.route) })).to.throw(/calls settle, which is never approved/);
      for (const [order, re] of [[{ receiver: attacker.address }, /it pays/], [{ tokensOwner: other.address }, /its taker is/],
        [{ originAddress: other.address }, /its origin is/], [{ toToken: await s.usdc.getAddress() }, /it buys/]]) {
        const q = await quote({ order });
        expect(() => checkBebopRoute({ ...ctx, tx: tx(q.route) })).to.throw(re);
      }
      expect(() => checkBebopRoute({ ...ctx, sellAmount: s.USDC(PRICE + 1), tx: tx(route) })).to.throw(/not exactly/);
    });

    it("asks Bebop for a self-executed quote with our swap module as taker and receiver and the buyer as origin, and needs a key", async function () {
      const { route } = await quote();
      let seen;
      const fetchImpl = async (url, opts) => { seen = { url, opts }; return { json: async () => ({ tx: tx(route), approvalTarget: BEBOP.router, quoteId: "q1", expiry: 1 }) }; };
      const r = await bebopQuote({ chainId: 1, ...ctx, apiKey: "test-key", fetchImpl });
      const u = new URL(seen.url);
      expect(u.origin + u.pathname).to.equal("https://api.bebop.xyz/pmm/ethereum/v3/quote");
      expect(u.searchParams.get("taker_address")).to.equal(executor);
      expect(u.searchParams.get("receiver_address")).to.equal(executor);
      expect(u.searchParams.get("origin_address")).to.equal(buyer.address);
      expect(u.searchParams.get("gasless")).to.equal("false");
      expect(seen.opts.headers.Authorization).to.equal("Bearer test-key");
      expect(r.quoteId).to.equal("q1");
      let err;
      try { await bebopQuote({ chainId: 1, ...ctx, apiKey: "", fetchImpl }); } catch (e) { err = e; }
      expect(String(err && err.message)).to.match(/no API key/);
    });
  });
});
