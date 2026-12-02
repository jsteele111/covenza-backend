/**
 * Bebop RFQ purchase route (Purchase Plan build step 7b-2; Build Plan v2,
 * design choice 4; "Covenza RFQ Venue Review - Bebop v1").
 *
 * What is approved in the swap module: the BebopRouter only, and only its
 * `swap` function. Never `settle` (it can take tokens from an owner who is not
 * the caller, against a signature), and never the older BebopSettlement
 * contract directly. Quotes are self-executed (gasless=false), so a quote is
 * firm once signed and settles inside the plan-start transaction.
 *
 * This file is used by the tests and, later, the frontend (step 9). It asks
 * Bebop for a quote with our swap module as the taker AND the receiver, and
 * the buyer as the origin, then refuses any quote that does not say exactly
 * that, before the buyer is asked to sign anything. The contracts check the
 * result regardless (the 1% entry limit, measured on arrival); this check
 * stops a bad quote from wasting the buyer's transaction.
 */
const { ethers } = require("ethers");

const BEBOP = {
  // All EVM chains Bebop supports except zkSync Era (Bebop's settlement page).
  router: "0xBeb0009ACa35087ce7cCF11637E24dd1Aad3bf2A",
  settlement: "0xbbbbbBB520d69a9775E85b458C58c648259FAD5F",   // never approved: quotes pointing here are refused
  swapSelector: "0x9586d0e8",
  settleSelector: "0xafbf9fa9",
  chainNames: { 1: "ethereum", 8453: "base", 42161: "arbitrum" },
  api: "https://api.bebop.xyz/pmm",
};

/** The approved-route entry for the swap module (through the timelock). */
const BEBOP_RFQ_ROUTE = { name: "Bebop (RFQ)", target: BEBOP.router, spender: BEBOP.router, functions: [BEBOP.swapSelector] };

// The router's `swap` and `settle`, as in BebopRouter.sol (commit cde98215).
const ORDER = "tuple(uint256 fromAmount, uint256 toAmount, int256 limitAmount, address fromToken, address toToken, address pmmFromToken, address pmmToToken, address tokensOwner, address receiver, address originAddress, address oracle, address checker, uint256 info, uint256 routerNonce, uint256 unsignedFlags)";
const HOOKS = "tuple(address targetContract, bytes data, bytes hookSignature, uint256 flags)[]";
const ROUTER_ABI = [
  `function swap(int256 exactAmount, ${ORDER} order, bytes extraInfo, bytes routerSignature, bytes bebopPmmCalldata, ${HOOKS} hooks) payable`,
  `function settle(int256 exactAmount, ${ORDER} order, bytes extraInfo, bytes routerSignature, bytes bebopPmmCalldata, ${HOOKS} hooks, bytes userSignature)`,
];
const routerInterface = new ethers.Interface(ROUTER_ABI);

const same = (a, b) => String(a || "").toLowerCase() === String(b || "").toLowerCase();

/**
 * Checks a Bebop quote's transaction before it is used as a plan's route.
 * Returns { target, data, toAmount, hooks } or throws, saying why.
 */
function checkBebopRoute({ tx, approvalTarget, executor, buyer, sellToken, buyToken, sellAmount }) {
  if (!tx || !tx.to || !tx.data) throw new Error("Bebop: the quote has no transaction.");
  if (same(tx.to, BEBOP.settlement)) throw new Error("Bebop: the quote points at the BebopSettlement contract, which is not approved. Use another route.");
  if (!same(tx.to, BEBOP.router)) throw new Error(`Bebop: the quote points at ${tx.to}, not the BebopRouter.`);
  if (approvalTarget && !same(approvalTarget, BEBOP.router)) throw new Error(`Bebop: the quote asks for approval of ${approvalTarget}, not the BebopRouter.`);
  if (tx.value && BigInt(tx.value) !== 0n) throw new Error("Bebop: the quote sends ETH; a plan never does.");
  const selector = tx.data.slice(0, 10).toLowerCase();
  if (selector === BEBOP.settleSelector) throw new Error("Bebop: the quote calls settle, which is never approved.");
  if (selector !== BEBOP.swapSelector) throw new Error(`Bebop: the quote calls ${selector}, not swap.`);
  const [exactAmount, order, , , , hooks] = routerInterface.decodeFunctionData("swap", tx.data);
  const problems = [];
  if (BigInt(exactAmount) !== BigInt(sellAmount)) problems.push(`it sells ${exactAmount}, not exactly ${sellAmount}`);
  if (!same(order.fromToken, sellToken)) problems.push(`it sells ${order.fromToken}, not ${sellToken}`);
  if (!same(order.toToken, buyToken)) problems.push(`it buys ${order.toToken}, not ${buyToken}`);
  if (!same(order.tokensOwner, executor)) problems.push(`its taker is ${order.tokensOwner}, not our swap module ${executor}`);
  if (!same(order.receiver, executor)) problems.push(`it pays ${order.receiver}, not our swap module ${executor}`);
  if (!same(order.originAddress, buyer)) problems.push(`its origin is ${order.originAddress}, not the buyer ${buyer}`);
  if (problems.length) throw new Error(`Bebop: the quote is refused: ${problems.join("; ")}.`);
  return { target: BEBOP.router, data: tx.data, toAmount: BigInt(order.toAmount), hooks: hooks.length };
}

/**
 * Asks Bebop for a firm quote (self-executed) and checks it. `apiKey` is
 * Covenza's Bebop key (from the environment; never written to any file).
 */
async function bebopQuote({ chainId, sellToken, buyToken, sellAmount, executor, buyer, apiKey, fetchImpl = fetch }) {
  if (!apiKey) throw new Error("Bebop: no API key. Set BEBOP_API_KEY.");
  const chain = BEBOP.chainNames[Number(chainId)];
  if (!chain) throw new Error(`Bebop: chain ${chainId} is not supported here.`);
  const q = new URLSearchParams({
    sell_tokens: sellToken, buy_tokens: buyToken, sell_amounts: String(sellAmount),
    taker_address: executor, receiver_address: executor, origin_address: buyer,
    gasless: "false", approval_type: "Standard",
  });
  const res = await fetchImpl(`${BEBOP.api}/${chain}/v3/quote?${q}`, { headers: { Authorization: `Bearer ${apiKey}` } });
  const body = await res.json();
  if (!body || !body.tx) throw new Error(`Bebop: no quote (${JSON.stringify(body).slice(0, 200)})`);
  return { ...checkBebopRoute({ tx: body.tx, approvalTarget: body.approvalTarget, executor, buyer, sellToken, buyToken, sellAmount }),
    quoteId: body.quoteId, expiry: body.expiry };
}

module.exports = { BEBOP, BEBOP_RFQ_ROUTE, routerInterface, checkBebopRoute, bebopQuote };
