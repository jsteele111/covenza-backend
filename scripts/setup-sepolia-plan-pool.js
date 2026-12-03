/**
 * Sets up everything market-side the Purchase Plan needs on SEPOLIA, so it can
 * be rehearsed end to end on a public test network (Build Plan v2, step 8;
 * decisions of 3 December 2026).
 *
 * WHY: Sepolia has no deep WETH/USDC pool with price history, and its public
 * test tokens and feeds are scattered and outside our control. As with the
 * carry rehearsal (setup-sepolia-carry-pool.js), we bring our own:
 *
 *   - Test USDC (tUSDC, 6 decimals) and test WETH (tWETH, 18 decimals), both
 *     mintable by anyone. TEST TOKENS: worthless.
 *   - Two stand-in price feeds that report a description, as Chainlink's do:
 *     "USDC / USD" at $1.00 and "ETH / USD" at $3,000. ANYONE CAN CHANGE THEIR
 *     PRICE (setAnswer), which is what lets the rehearsal show a price fall.
 *     They go stale unless refreshed: plan-demo-sepolia.js refreshes them at
 *     every step (PHASE=refresh-feeds does only that).
 *   - REAL Uniswap V3 bytecode (from the npm artifacts): a factory,
 *     SwapRouter02 and QuoterV2 of our own, and a tWETH/tUSDC 0.05% pool at
 *     $3,000 with about $50M on each side (deep enough that the configuration
 *     check's exit-depth test passes at the mainnet sizes), its history grown to 1,801
 *     slots and switched on (KRAIT-004). Swaps also need 30 minutes of history
 *     on top, which only real time provides: wait 31 minutes after this script.
 *
 * Writes purchase-plan-sepolia.json: the chain file deploy-purchase-plan.js
 * reads through CHAIN_FILE on test networks. It carries the TEST SCHEDULE
 * (3 instalments a day apart, a 1-day grace) and the mainnet asset terms (25%
 * down, 0.3% fee, 10% reserve limit, $65,000 largest plan, $650,000 cap). No
 * aggregators: none run on Sepolia, so purchases and sales use the pool.
 *
 * Refuses to run on a production network.
 *
 * Usage:
 *   npx hardhat run scripts/setup-sepolia-plan-pool.js --network sepolia
 */
const fs = require("fs");
const path = require("path");
const { growPoolHistory } = require("./grow-pool-history");

const FACTORY_ARTIFACT = require("@uniswap/v3-core/artifacts/contracts/UniswapV3Factory.sol/UniswapV3Factory.json");
const POOL_ARTIFACT = require("@uniswap/v3-core/artifacts/contracts/UniswapV3Pool.sol/UniswapV3Pool.json");
const ROUTER_ARTIFACT = require("@uniswap/swap-router-contracts/artifacts/contracts/SwapRouter02.sol/SwapRouter02.json");
const QUOTER_ARTIFACT = require("@uniswap/v3-periphery/artifacts/contracts/lens/QuoterV2.sol/QuoterV2.json");

const FEE = 500;                     // 0.05%, as the mainnet WETH/USDC pool
const ETH_USD = 3000;                // the stand-in ETH / USD price, in dollars
const POOL_USD = 50_000_000n;        // each side: deep enough that selling 10x the $65,000 largest plan costs under 2%
const WINDOW = 1800;
const DAY = 86400;
const DEFAULT_OUT = path.join(__dirname, "..", "purchase-plan-sepolia.json");

function isqrt(n) { if (n < 2n) return n; let x = n, y = (x + 1n) / 2n; while (y < x) { x = y; y = (x + n / x) / 2n; } return x; }

/** @returns { chain } as written to the chain file, plus the contracts made. */
async function setupPlanPool({ ethers, deployer, outPath = DEFAULT_OUT, log = console.log }) {
  const net = await ethers.provider.getNetwork();
  if (net.chainId === 1n) throw new Error("Refusing to run on Ethereum mainnet.");
  const A = (c) => c.getAddress();
  const wait = async (p) => (await p).wait();
  log(`Setting up Purchase Plan test tokens, feeds and pool on chain ${net.chainId} from ${deployer.address}`);
  log(`Balance ${ethers.formatEther(await ethers.provider.getBalance(deployer.address))} ETH`);

  const Mock = await ethers.getContractFactory("MockERC20", deployer);
  const usdc = await Mock.deploy("Test USDC", "tUSDC", 6); await usdc.waitForDeployment();
  const weth = await Mock.deploy("Test WETH", "tWETH", 18); await weth.waitForDeployment();
  log(`tUSDC           ${await A(usdc)}  (TEST, anyone can mint)`);
  log(`tWETH           ${await A(weth)}  (TEST, anyone can mint)`);

  const Feed = await ethers.getContractFactory("MockDescribedFeed", deployer);
  const usdcFeed = await Feed.deploy(8, 100_000_000n, "USDC / USD"); await usdcFeed.waitForDeployment();
  const ethFeed = await Feed.deploy(8, BigInt(ETH_USD) * 100_000_000n, "ETH / USD"); await ethFeed.waitForDeployment();
  log(`USDC / USD feed ${await A(usdcFeed)}  (stand-in, $1.00; anyone can set it)`);
  log(`ETH / USD feed  ${await A(ethFeed)}  (stand-in, $${ETH_USD}; anyone can set it)`);

  const factory = await new ethers.ContractFactory(FACTORY_ARTIFACT.abi, FACTORY_ARTIFACT.bytecode, deployer).deploy();
  await factory.waitForDeployment();
  const router = await new ethers.ContractFactory(ROUTER_ARTIFACT.abi, ROUTER_ARTIFACT.bytecode, deployer)
    .deploy(ethers.ZeroAddress, await A(factory), ethers.ZeroAddress, await A(weth));
  await router.waitForDeployment();
  const quoter = await new ethers.ContractFactory(QUOTER_ARTIFACT.abi, QUOTER_ARTIFACT.bytecode, deployer).deploy(await A(factory), await A(weth));
  await quoter.waitForDeployment();
  log(`UniswapV3Factory ${await A(factory)}`);
  log(`SwapRouter02    ${await A(router)}`);
  log(`QuoterV2        ${await A(quoter)}`);

  const lp = await (await ethers.getContractFactory("UniswapLiquidityHelper", deployer)).deploy();
  await lp.waitForDeployment();
  await wait(usdc.mint(await A(lp), 10n ** 15n * 10n ** 6n));
  await wait(weth.mint(await A(lp), 10n ** 9n * 10n ** 18n));

  await wait(factory.createPool(await A(weth), await A(usdc), FEE));
  const poolAddr = await factory.getPool(await A(weth), await A(usdc), FEE);
  const pool = new ethers.Contract(poolAddr, POOL_ARTIFACT.abi, deployer);
  const wethIs0 = BigInt(await A(weth)) < BigInt(await A(usdc));
  const num = BigInt(ETH_USD) * 10n ** 6n, den = 10n ** 18n, Q192 = 2n ** 192n;   // tUSDC units per tWETH unit
  await wait(pool.initialize(wethIs0 ? isqrt((num * Q192) / den) : isqrt((den * Q192) / num)));
  const x = (POOL_USD * 10n ** 18n) / BigInt(ETH_USD), y = POOL_USD * 10n ** 6n;
  await wait(lp.addFullRangeLiquidity(poolAddr, isqrt(x * y)));
  log(`Pool            ${poolAddr}  (tWETH/tUSDC 0.05%, $${ETH_USD}, about $${POOL_USD.toLocaleString("en-AU")} each side)`);

  const g = await growPoolHistory({ ethers, signer: deployer, pool: poolAddr, target: WINDOW + 1, log });
  await wait(lp.addFullRangeLiquidity(poolAddr, 1000n));   // one more entry switches the new slots on
  log(`History         ${(await pool.slot0()).observationCardinality} slots live (${g.gasUsed} gas to grow)`);

  const chain = {
    chainId: Number(net.chainId),
    uniswapFactory: await A(factory),
    swapRouter02: await A(router),
    quoterV2: await A(quoter),
    outageDetection: false,
    loanAsset: { symbol: "USDC", address: await A(usdc), decimals: 6,
      feed: { feed: await A(usdcFeed), maxAge: 24 * 3600, description: "USDC / USD" }, check: { token: "WETH", gapBps: 200 } },
    assets: [
      { symbol: "WETH", address: await A(weth), decimals: 18, poolFee: FEE,
        feed: { feed: await A(ethFeed), maxAge: 2 * 3600, description: "ETH / USD" }, check: null,
        terms: { downPaymentBps: 2500, protectionFeeBps: 30, reserveLimitBps: 1000,
          maxPlanValue: String(65_000n * 10n ** 6n), openPlanCap: String(650_000n * 10n ** 6n) } },
    ],
    aggregators: [],
    testSchedule: { instalmentInterval: DAY, gracePeriod: DAY },
    pool: poolAddr,
    liquidityHelper: await A(lp),
    note: "TEST tokens, stand-in feeds anyone can set, and our own Uniswap V3 on a testnet. Written by setup-sepolia-plan-pool.js.",
    createdAt: new Date().toISOString(),
  };
  fs.writeFileSync(outPath, JSON.stringify(chain, null, 2));
  log(`\nWritten ${path.basename(outPath)}.`);
  log("NEXT: wait at least 31 minutes (the pool needs 30 minutes of price history), then refresh the feeds and deploy:");
  log('  $env:PHASE="refresh-feeds"; npx hardhat run scripts/plan-demo-sepolia.js --network sepolia');
  log('  $env:PHASE=""; $env:CHAIN_FILE="purchase-plan-sepolia.json"; $env:TIMELOCK_DELAY_SECONDS="3600"; $env:REVOKED_POLICY="default-pay-surplus"; npx hardhat run scripts/deploy-purchase-plan.js --network sepolia');
  return { chain, usdc, weth, usdcFeed, ethFeed, factory, router, quoter, pool, lp };
}

async function main() {
  const hre = require("hardhat");
  const { isProduction } = require("./lib/production-guards");
  if (isProduction(hre.network.name)) throw new Error(`Refusing to run on ${hre.network.name}: test networks only.`);
  const [deployer] = await hre.ethers.getSigners();
  if (!deployer) throw new Error(`No signer for ${hre.network.name}. Check DEVTEST_PRIVATE_KEY in .env.`);
  await setupPlanPool({ ethers: hre.ethers, deployer });
}

module.exports = { setupPlanPool, FEE, ETH_USD };

if (require.main === module) {
  main().catch((e) => { console.error(e.message || e); process.exitCode = 1; });
}
