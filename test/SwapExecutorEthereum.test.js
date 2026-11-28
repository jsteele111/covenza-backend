const { expect } = require("chai");
const { ethers, network } = require("hardhat");
const { ETHEREUM } = require("../scripts/deploy-ethereum-carry");

/**
 * SwapExecutor (aggregator build step 3, NOT AUDITED) against the REAL
 * Ethereum mainnet, on a fork at the latest block: a live KyberSwap route,
 * fetched from KyberSwap's public API for this block and run through the real
 * MetaAggregationRouterV2, compared with the fallback (the real Uniswap V3
 * wstETH/WETH 0.01% pool through the real SwapRouter02). Nothing is sent to
 * the real chain.
 *
 * Opt-in:  ETHEREUM_MAINNET_RPC_URL in .env, FORK_ETHEREUM=1 for the run.
 * Needs internet access to aggregator-api.kyberswap.com (no account needed).
 * Run it promptly after starting: a route is built for the chain as it is now.
 */
const RPC = process.env.ETHEREUM_MAINNET_RPC_URL;
const ENABLED = !!RPC && process.env.FORK_ETHEREUM === "1";
const E = ethers.parseEther;

const KYBER_ROUTER = "0x6131B5fae19EA4f9D964eAc0408E4408b66337b5";   // MetaAggregationRouterV2, same on every chain (KyberSwap docs)
const SWAP_ROUTER02 = "0x68b3465833fb72A70ecDF485E0e4C7bD8665Fc45";  // Uniswap V3 SwapRouter02 on Ethereum
const KYBER_API = "https://aggregator-api.kyberswap.com/ethereum/api/v1";

async function kyberRoute(tokenIn, tokenOut, amountIn, executor) {
  const q = await fetch(`${KYBER_API}/routes?tokenIn=${tokenIn}&tokenOut=${tokenOut}&amountIn=${amountIn}`, { headers: { "x-client-id": "covenza-test" } });
  const qj = await q.json();
  if (!qj.data || !qj.data.routeSummary) throw new Error(`KyberSwap quote failed: ${JSON.stringify(qj).slice(0, 200)}`);
  const b = await fetch(`${KYBER_API}/route/build`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-client-id": "covenza-test" },
    body: JSON.stringify({ routeSummary: qj.data.routeSummary, sender: executor, recipient: executor, slippageTolerance: 50 }),
  });
  const bj = await b.json();
  if (!bj.data || !bj.data.data) throw new Error(`KyberSwap build failed: ${JSON.stringify(bj).slice(0, 200)}`);
  return { router: bj.data.routerAddress, data: bj.data.data, quotedOut: BigInt(qj.data.routeSummary.amountOut) };
}

(ENABLED ? describe : describe.skip)("SwapExecutor on an Ethereum mainnet fork: a live KyberSwap route and the real fallback pool", function () {
  this.timeout(600_000);
  let deployer, exe, vc, report = [];
  const erc20 = (a) => new ethers.Contract(a, ["function balanceOf(address) view returns (uint256)", "function transfer(address,uint256) returns (bool)", "function deposit() payable"], deployer);

  before(async function () {
    await network.provider.request({ method: "hardhat_reset", params: [{ forking: { jsonRpcUrl: RPC } }] });
    [deployer] = await ethers.getSigners();
    expect(await ethers.provider.getCode(KYBER_ROUTER)).to.not.equal("0x");
    expect(await ethers.provider.getCode(SWAP_ROUTER02)).to.not.equal("0x");
    const reg = await (await ethers.getContractFactory("MockRegistryForSwaps")).deploy(SWAP_ROUTER02);
    await reg.setPool(ETHEREUM.wstETH, ETHEREUM.weth, ETHEREUM.poolFee);
    vc = await (await ethers.getContractFactory("MockVaultCaller")).deploy();
    const list = await (await ethers.getContractFactory("MockVaultList")).deploy();
    await list.setRegistered(await vc.getAddress(), true);
    exe = await (await ethers.getContractFactory("SwapExecutor")).deploy(deployer.address, await reg.getAddress(), await list.getAddress(), 0);
    const weth = erc20(ETHEREUM.weth);
    await weth.deposit({ value: E("10") });
    await weth.transfer(await vc.getAddress(), E("10"));
    report.push(`Fork of Ethereum mainnet at block ${await ethers.provider.getBlockNumber()}`);
  });

  after(async function () {
    console.log("\n      " + report.join("\n      ") + "\n");
    await network.provider.request({ method: "hardhat_reset", params: [] });
  });

  it("the fallback: 1 WETH through the real Uniswap V3 wstETH/WETH pool", async function () {
    const wst = erc20(ETHEREUM.wstETH);
    const before = await wst.balanceOf(await vc.getAddress());
    await vc.trade(await exe.getAddress(), ETHEREUM.weth, ETHEREUM.wstETH, E("1"), { target: ethers.ZeroAddress, data: "0x" });
    const got = (await wst.balanceOf(await vc.getAddress())) - before;
    expect(got).to.be.greaterThan(0n);
    report.push(`Fallback pool: 1 WETH -> ${ethers.formatEther(got)} wstETH`);
  });

  it("a live KyberSwap route: approved with the function KyberSwap's API uses, run, and everything returned", async function () {
    const route = await kyberRoute(ETHEREUM.weth, ETHEREUM.wstETH, E("1").toString(), await exe.getAddress());
    expect(route.router.toLowerCase()).to.equal(KYBER_ROUTER.toLowerCase());
    const selector = route.data.slice(0, 10);
    await exe.addAggregator(KYBER_ROUTER, KYBER_ROUTER, [selector]);   // the timelock is 0 on this fork
    const wst = erc20(ETHEREUM.wstETH);
    const before = await wst.balanceOf(await vc.getAddress());
    await vc.trade(await exe.getAddress(), ETHEREUM.weth, ETHEREUM.wstETH, E("1"), { target: KYBER_ROUTER, data: route.data });
    const got = (await wst.balanceOf(await vc.getAddress())) - before;
    expect(got).to.be.greaterThan(0n);
    expect(await wst.balanceOf(await exe.getAddress())).to.equal(0n);
    expect(await erc20(ETHEREUM.weth).balanceOf(await exe.getAddress())).to.equal(0n);
    const allowance = await new ethers.Contract(ETHEREUM.weth, ["function allowance(address,address) view returns (uint256)"], deployer)
      .allowance(await exe.getAddress(), KYBER_ROUTER);
    expect(allowance).to.equal(0n);
    report.push(`KyberSwap route (function ${selector}): 1 WETH -> ${ethers.formatEther(got)} wstETH (KyberSwap quoted ${ethers.formatEther(route.quotedOut)})`);
    report.push("Executor left holding nothing, approval back to zero.");
  });
});
