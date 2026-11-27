const { expect } = require("chai");
const { ethers, network } = require("hardhat");
const { inspectPool } = require("../scripts/grow-pool-history");

/**
 * Carry pair screening on a fork of Ethereum mainnet at the LATEST block:
 * can the audited contracts (route 1: Uniswap V3 only) carry weETH/WETH, and
 * how does it compare with wstETH/WETH, the pair already tested in depth?
 *
 * Opt-in, read-only, uses a few RPC calls:
 *   ETHEREUM_MAINNET_RPC_URL  in .env
 *   FORK_ETHEREUM=1           in the shell for this run
 *
 * For each pair and each Uniswap V3 fee tier (0.01%, 0.05%, 0.3%) it reports:
 *   1. Whether the pool exists, its liquidity, and the tokens it holds.
 *   2. Price history: slots now, and whether our contracts would accept it
 *      (KRAIT-004 needs more than 1,800); if not, how many more entries and
 *      roughly how long until extended history switches on.
 *   3. Depth: the largest loan (WETH principal) that can ENTER within the 1%
 *      entry-impact cap and EXIT (sell the whole holding back) within the 2%
 *      tolerance, quoted with Uniswap's QuoterV2 against the pool's current
 *      price, fee included. This is a screening check: the contract measures
 *      against the 30-minute average, which matches the current price in a
 *      calm market. The full contract-level run (as in
 *      MatchedPairCarryEthereum.test.js) follows once a pool is chosen.
 *
 * Nothing here touches the real chain: a fork is a private local copy, and
 * every call below is a read (QuoterV2 quotes are simulated, not sent).
 */

const RPC     = process.env.ETHEREUM_MAINNET_RPC_URL;
const ENABLED = !!RPC && process.env.FORK_ETHEREUM === "1";

// Ethereum mainnet addresses. Verify on Etherscan.
const UNI_FACTORY = "0x1F98431c8aD98523631AE4a59f267346ea31F984";  // Uniswap V3 Factory
const QUOTER_V2   = "0x61fFE014bA17989E743c5F6cB21bF9697530B21e";  // Uniswap V3 QuoterV2
const WETH        = "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2";
const PAIRS = [
  { symbol: "weETH",  address: "0xCd5fE23C85820F7B72D0926FC9b05b43E359b7ee", rate: "getRate()" },      // ether.fi wrapped eETH
  { symbol: "wstETH", address: "0x7f39C581F595B53c5cb19bD0b3f8dA6c935E2Ca0", rate: "stEthPerToken()" }, // Lido, baseline
];
const FEES = [100, 500, 3000];
const WINDOW = 1800;
const ENTRY_CAP_BPS = 100;     // AssetRegistry.maxEntryImpactBps
const EXIT_TOL_BPS = 200;      // AssetRegistry.twapToleranceBps
const SIZES = [10, 25, 50, 100, 200, 300, 400, 600, 800, 1000, 1500, 2000, 3000];   // WETH principal

const ERC20_ABI = [
  "function symbol() view returns (string)",
  "function balanceOf(address) view returns (uint256)",
  "function getRate() view returns (uint256)",
  "function stEthPerToken() view returns (uint256)",
];
const POOL_ABI = [
  "function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16 observationIndex, uint16 observationCardinality, uint16 observationCardinalityNext, uint8 feeProtocol, bool unlocked)",
  "function token0() view returns (address)",
];
const QUOTER_ABI = [
  "function quoteExactInputSingle((address tokenIn,address tokenOut,uint256 amountIn,uint24 fee,uint160 sqrtPriceLimitX96)) returns (uint256 amountOut, uint160 sqrtPriceX96After, uint32 initializedTicksCrossed, uint256 gasEstimate)",
];

const E = ethers.parseEther;
const F = (x) => Number(ethers.formatEther(x));
const Q96 = 2n ** 96n;

const results = [];

(ENABLED ? describe : describe.skip)("Carry pair check: weETH/WETH (and wstETH/WETH baseline) on Uniswap V3, mainnet fork at latest block", function () {
  this.timeout(900_000);

  let quoter, blockNumber, blockTime;

  before(async function () {
    await network.provider.request({ method: "hardhat_reset", params: [{ forking: { jsonRpcUrl: RPC } }] });
    const b = await ethers.provider.getBlock("latest");
    blockNumber = b.number;
    blockTime = new Date(b.timestamp * 1000).toISOString().replace("T", " ").slice(0, 16) + " UTC";
    expect(await ethers.provider.getCode(QUOTER_V2)).to.not.equal("0x");
    quoter = new ethers.Contract(QUOTER_V2, QUOTER_ABI, ethers.provider);
  });

  after(async function () {
    await network.provider.request({ method: "hardhat_reset", params: [] });
    printReport(blockNumber, blockTime);
  });

  for (const pair of PAIRS) {
    it(`${pair.symbol}/WETH: pools, history and depth at each fee tier`, async function () {
      const token = new ethers.Contract(pair.address, ERC20_ABI, ethers.provider);
      expect(await token.symbol()).to.equal(pair.symbol);   // the address is the token we think it is
      const rate = F(pair.symbol === "weETH" ? await token.getRate() : await token.stEthPerToken());

      for (const fee of FEES) {
        const r = { pair: `${pair.symbol}/WETH`, fee, rate };
        results.push(r);
        const h = await inspectPool({ ethers, factory: UNI_FACTORY, tokenA: pair.address, tokenB: WETH, fee, window: WINDOW });
        r.exists = h.exists;
        if (!h.exists) continue;

        const pool = new ethers.Contract(h.pool, POOL_ABI, ethers.provider);
        const weth = new ethers.Contract(WETH, ERC20_ABI, ethers.provider);
        const s0 = await pool.slot0();
        const tokenIs0 = (await pool.token0()).toLowerCase() === pair.address.toLowerCase();
        // price of token1 in token0 = (sqrtP / 2^96)^2; we want WETH per token.
        const p10 = Number((s0.sqrtPriceX96 * s0.sqrtPriceX96 * 10n ** 18n) / (Q96 * Q96)) / 1e18;
        const wethPerToken = tokenIs0 ? p10 : 1 / p10;

        Object.assign(r, {
          pool: h.pool, liquidity: h.liquidity, historyOk: h.ok, reason: h.reason,
          cardinality: h.cardinality, cardinalityNext: h.cardinalityNext,
          secondsPerEntry: h.secondsPerEntry,
          tokenHeld: F(await token.balanceOf(h.pool)), wethHeld: F(await weth.balanceOf(h.pool)),
          wethPerToken, premiumToRate: wethPerToken / rate - 1,
          entriesToWrapIfExtended: h.cardinality - h.index,
          sizes: [],
        });

        // Depth. Entry: WETH in, token out, valued at the pool's current price.
        // Exit: sell that whole token amount back for WETH, against the same price.
        for (const size of SIZES) {
          const principal = E(String(size));
          let tokenOut, wethBack;
          try {
            [tokenOut] = await quoter.quoteExactInputSingle.staticCall({ tokenIn: WETH, tokenOut: pair.address, amountIn: principal, fee, sqrtPriceLimitX96: 0 });
            [wethBack] = await quoter.quoteExactInputSingle.staticCall({ tokenIn: pair.address, tokenOut: WETH, amountIn: tokenOut, fee, sqrtPriceLimitX96: 0 });
          } catch (e) {
            r.sizes.push({ size, quoted: false });
            break;
          }
          const fair = F(tokenOut) * wethPerToken;          // value of what we bought, at the current price
          const entryBps = Math.round((1 - fair / size) * 10000);
          const exitBps = Math.round((1 - F(wethBack) / fair) * 10000);
          const fits = entryBps <= ENTRY_CAP_BPS && exitBps <= EXIT_TOL_BPS;
          r.sizes.push({ size, quoted: true, entryBps, exitBps, roundTripBps: Math.round((1 - F(wethBack) / size) * 10000), fits });
          if (!fits) break;
        }
        const fitting = r.sizes.filter((s) => s.fits);
        r.maxSize = fitting.length ? fitting[fitting.length - 1].size : 0;
      }
      expect(results.some((x) => x.pair === `${pair.symbol}/WETH` && x.exists), `no Uniswap V3 pool for ${pair.symbol}/WETH`).to.equal(true);
    });
  }
});

function printReport(blockNumber, blockTime) {
  const L = (s = "") => console.log("    " + s);
  L("");
  L(`CARRY PAIR CHECK — Ethereum mainnet fork, block ${blockNumber} (${blockTime})`);
  L("Depth is a screening quote (QuoterV2, current price, fee included). Entry cap 1%, exit tolerance 2%.");
  for (const r of results) {
    L("");
    L(`${r.pair}, fee ${r.fee / 10000}%: ${r.exists ? r.pool : "no pool"}`);
    if (!r.exists) continue;
    L(`  holds ${r.tokenHeld.toFixed(1)} ${r.pair.split("/")[0]} and ${r.wethHeld.toFixed(1)} WETH; active liquidity ${r.liquidity}`);
    L(`  price ${r.wethPerToken.toFixed(5)} WETH per token; issuer rate ${r.rate.toFixed(5)} (market ${(r.premiumToRate * 100).toFixed(2)}% vs rate)`);
    const pace = r.secondsPerEntry ? `about one entry every ${Math.round(r.secondsPerEntry / 60)} min` : "pace unknown";
    if (r.historyOk) {
      L(`  history: ${r.cardinality} slots, accepted as it stands`);
    } else {
      const eta = r.secondsPerEntry ? `, roughly ${(r.entriesToWrapIfExtended * r.secondsPerEntry / 3600).toFixed(0)} h at the current pace` : "";
      L(`  history: ${r.cardinality} slots (reserved ${r.cardinalityNext}) — refused as it stands (${r.reason}). ` +
        `If extended to ${WINDOW + 1}, switch-on needs ${r.entriesToWrapIfExtended} more entries${eta} (${pace}).`);
    }
    L("  size (WETH)   entry   exit   round trip   result");
    for (const s of r.sizes) {
      if (!s.quoted) { L(`  ${String(s.size).padStart(11)}   quote failed (not enough liquidity)`); continue; }
      L(`  ${String(s.size).padStart(11)}   ${(s.entryBps / 100).toFixed(2).padStart(5)}%  ${(s.exitBps / 100).toFixed(2).padStart(5)}%   ${(s.roundTripBps / 100).toFixed(2).padStart(9)}%   ${s.fits ? "fits" : "too big"}`);
    }
    L(`  largest loan that fits: ${r.maxSize ? r.maxSize + " WETH" : "none of the sizes tried"}`);
  }
  L("");
}
