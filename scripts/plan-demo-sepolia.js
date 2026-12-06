/**
 * Runs two small Purchase Plans on a TEST network deployment, step by step,
 * for the Sepolia rehearsal (Build Plan v2, step 8). Refuses to run on a
 * production network: real plans are started by real buyers through the
 * partner's app, never by this script.
 *
 * Uses the test tokens and stand-in feeds from setup-sepolia-plan-pool.js,
 * which anyone can mint or set. Keys, from .env (never read or printed here):
 *   lender  the first key  (DEVTEST_PRIVATE_KEY)
 *   buyer   the second key (BORROWER_PRIVATE_KEY)
 *   seller  the third key  (KEEPER_PRIVATE_KEY) if set, otherwise the lender
 * Each needs a little Sepolia ETH for gas.
 *
 * Phases, in order (PHASE=…); every one refreshes the stand-in feeds first:
 *   refresh-feeds  only that: re-sets each stand-in feed at its current price,
 *                  so prices stay fresh (ETH / USD may be 2 hours old at most)
 *   fund-reserve   mint test USDC and fund the protection reserve (AMOUNT, default 20000)
 *   grant          announce identity grants for the lender and the buyer; with a
 *                  timelock they apply after the delay, via execute-timelocked.js
 *   open           the lender posts an offer (12% a year); the buyer starts plan A
 *                  and plan B (PRICE each, default 2000 tUSDC) through the pool
 *   pay-off        the buyer pays plan A off in full; the tWETH is delivered
 *   sell           once plan B's first instalment is overdue and its grace has
 *                  ended (day 2 or later), the seller sells it through the pool
 *   status         shows both plans
 *
 * PLAN=<address> (6 December 2026) names another plan for sell and status,
 * instead of plan B: plan B was paid off from the website, so the sale is
 * rehearsed on a plan started there. It must be a plan made by this
 * deployment's factory and still open, or no sale is sent.
 *
 * Every transaction is printed with its Etherscan link, to check there.
 *
 * Usage (PowerShell):
 *   $env:PHASE="open"; npx hardhat run scripts/plan-demo-sepolia.js --network sepolia
 *   $env:PLAN="0x…"; $env:PHASE="sell"; npx hardhat run scripts/plan-demo-sepolia.js --network sepolia
 */
const fs = require("fs");
const path = require("path");
const { isProduction } = require("./lib/production-guards");
const { sendOrQueue } = require("./lib/timelock");

const DEFAULT_ADDRESSES_PATH = path.join(__dirname, "..", "deployed-addresses.json");
const APR_BPS = 1200;
const POOL = { target: "0x0000000000000000000000000000000000000000", data: "0x" };
const STATES = ["None", "Active", "PaidOff", "Sold", "PaidInKind"];
const FEED_ABI = ["function answer() view returns (int256)", "function setAnswer(int256)"];

function explorer(chainId) {
  return Number(chainId) === 11155111 ? "https://sepolia.etherscan.io/tx/" : null;
}

async function ctx({ ethers, record, network, log = console.log }) {
  const pp = record.purchasePlan;
  if (!pp) throw new Error(`No Purchase Plan deployment recorded for ${network}.`);
  const [lender, buyer, third] = await ethers.getSigners();
  if (!buyer) throw new Error("Two keys are needed: the lender (first) and the buyer (second).");
  const seller = third || lender;
  const { chainId } = await ethers.provider.getNetwork();
  const ex = explorer(chainId);
  const tx = async (label, p) => {
    const r = await (await p).wait();
    log(`  ${label}: ${ex ? ex + r.hash : r.hash}`);
    return r;
  };
  const at = (name, a, s = lender) => ethers.getContractAt(name, a, s);
  return {
    pp, lender, buyer, seller, tx, ethers, log,
    usdc: await at("MockERC20", pp.tokens.USDC),
    weth: await at("MockERC20", pp.tokens.WETH),
    factory: await at("PurchasePlanFactory", pp.planFactory),
    reserve: await at("InsurancePool", pp.insurancePool),
    kyc: await at("KYCRegistry", pp.kycRegistry),
    feeds: Object.entries(pp.prices).map(([sym, p]) => ({ sym, feed: new ethers.Contract(p.feed, FEED_ABI, lender) })),
    plan: (a, s) => at("PurchasePlanVault", a, s || lender),
  };
}

/** Re-sets each stand-in feed at its current answer: the price is unchanged, its time is now. */
async function refreshFeeds(c) {
  for (const { sym, feed } of c.feeds) await c.tx(`${sym} feed refreshed`, feed.setAnswer(await feed.answer()));
}

async function fundReserve(c, amount) {
  await c.tx("mint test USDC", c.usdc.mint(c.lender.address, amount));
  await c.tx("approve the reserve", c.usdc.approve(c.pp.insurancePool, amount));
  await c.tx("fund the reserve", c.reserve.fund(c.pp.tokens.USDC, amount));
  c.log(`Protection reserve now holds ${c.ethers.formatUnits(await c.reserve.reserveOf(c.pp.tokens.USDC), 6)} tUSDC`);
}

async function grant(c, network) {
  for (const [who, w] of [["lender", c.lender], ["buyer", c.buyer]]) {
    if (await c.kyc.isEligible(w.address, 7)) { c.log(`${who} ${w.address}: already eligible`); continue; }
    await sendOrQueue(c.kyc, "verify", [w.address, 7, c.ethers.id(`plan-rehearsal-${who}-${w.address}`)],
      { network, label: `identity grant, ${who} ${w.address} (30 days)` });
  }
}

async function open(c, price, record, addressesPath, network) {
  const { ethers } = c;
  const loanEach = (price * BigInt(10000 - Number(c.pp.assetTerms.WETH.downPaymentBps))) / 10000n;
  const total = loanEach * 2n;
  await c.tx("mint test USDC for the lender", c.usdc.mint(c.lender.address, total));
  await c.tx("lender approves the factory", c.usdc.approve(c.pp.planFactory, total));
  const posted = await c.tx("lender posts an offer (12% a year, tWETH)", c.factory.postOffer(c.pp.tokens.WETH, APR_BPS, 1_000_000n, loanEach, total, 30 * 86400, false));
  const offerId = c.factory.interface.parseLog(posted.logs.find((l) => l.address.toLowerCase() === c.pp.planFactory.toLowerCase())).args.id;
  const [down, fee] = await c.factory.quoteStart(c.pp.tokens.WETH, price);
  const buyerNeeds = (down + fee) * 2n;
  const ub = c.usdc.connect(c.buyer);
  await c.tx("mint test USDC for the buyer", ub.mint(c.buyer.address, buyerNeeds));
  await c.tx("buyer approves the factory (two down payments and fees)", ub.approve(c.pp.planFactory, buyerNeeds));
  const plans = [];
  for (const name of ["A", "B"]) {
    const r = await c.tx(`buyer starts plan ${name} through the pool`, c.factory.connect(c.buyer).startPlan(offerId, price, POOL, 1n));
    const ev = r.logs.filter((l) => l.address.toLowerCase() === c.pp.planFactory.toLowerCase())
      .map((l) => c.factory.interface.parseLog(l)).find((e) => e && e.name === "PlanCreated");
    plans.push(ev.args.vault);
    const v = await c.plan(ev.args.vault);
    const due = [];
    for (const i of [1, 2, 3]) due.push(new Date(Number(await v.dueDate(i)) * 1000).toISOString());
    c.log(`  plan ${name}: ${ev.args.vault}, holds ${ethers.formatEther(await v.assetHeld())} tWETH; instalments due ${due.join(", ")}`);
  }
  c.log(`Down payment ${ethers.formatUnits(down, 6)} and fee ${ethers.formatUnits(fee, 6)} tUSDC per plan; loan ${ethers.formatUnits(loanEach, 6)} each.`);
  const all = JSON.parse(fs.readFileSync(addressesPath, "utf8"));
  all[network].purchasePlan.demo = { offerId: String(offerId), planA: plans[0], planB: plans[1], openedAt: new Date().toISOString() };
  fs.writeFileSync(addressesPath, JSON.stringify(all, null, 2));
  c.log(`Recorded in ${path.basename(addressesPath)} -> ${network}.purchasePlan.demo`);
}

async function payOff(c) {
  const a = c.pp.demo && c.pp.demo.planA;
  if (!a) throw new Error("No plan A recorded: run PHASE=open first.");
  const v = await c.plan(a, c.buyer);
  const [principal, interest, lateFee] = await v.payOffAmount();
  const owed = principal + interest + lateFee;
  const margin = 1_000_000n;   // $1: interest accrues by the second until the payment lands
  const ub = c.usdc.connect(c.buyer);
  const short = owed + margin - (await ub.balanceOf(c.buyer.address));
  if (short > 0n) await c.tx("mint test USDC for the buyer's payoff", ub.mint(c.buyer.address, short));
  await c.tx("buyer approves plan A for the payoff", ub.approve(a, owed + margin));
  const before = await c.weth.balanceOf(c.buyer.address);
  await c.tx("buyer pays plan A off", v.payOff());
  await c.tx("buyer clears the spare approval", ub.approve(a, 0n));
  c.log(`Plan A: ${STATES[Number(await v.state())]}; ${c.ethers.formatEther((await c.weth.balanceOf(c.buyer.address)) - before)} tWETH delivered to the buyer; ` +
    `about ${c.ethers.formatUnits(owed, 6)} tUSDC paid (${c.ethers.formatUnits(interest, 6)} interest).`);
}

/**
 * The plan to sell: the one named by PLAN, or plan B. A named plan must be an
 * address, a plan made by this deployment's factory, and still open; anything
 * else is refused before a transaction is sent, so a typo cannot reach
 * another contract.
 */
async function pickPlan(c, plan) {
  if (!plan) {
    const b = c.pp.demo && c.pp.demo.planB;
    if (!b) throw new Error("No plan B recorded: run PHASE=open first.");
    return { address: b, name: "Plan B" };
  }
  if (!c.ethers.isAddress(plan)) throw new Error(`PLAN is not an address: ${plan}. No sale was sent.`);
  const address = c.ethers.getAddress(plan);
  const rec = await c.factory.planOf(address);
  if (!rec.isPlan) throw new Error(`${address} is not a plan made by this deployment's factory (${c.pp.planFactory}). No sale was sent.`);
  if (rec.closed) throw new Error(`${address} is already closed (paid off or sold). No sale was sent.`);
  return { address, name: `Plan ${address}` };
}

async function sell(c, plan) {
  const { address: b, name } = await pickPlan(c, plan);
  const v = await c.plan(b, c.seller);
  const grace = BigInt(c.pp.launch.plan.gracePeriod);
  const opens = (await v.dueDate(1)) + grace;
  const now = BigInt((await c.ethers.provider.getBlock("latest")).timestamp);
  if (now <= opens) {
    c.log(`${name} cannot be sold yet: its grace period ends ${new Date(Number(opens) * 1000).toISOString()} (in about ${Math.ceil(Number(opens - now) / 3600)} hours).`);
    return false;
  }
  await c.tx(`${name} sold through the pool by ${c.seller.address}`, v.sell(POOL, 1n));
  const s = await v.sale();
  const f = (x) => c.ethers.formatUnits(x, 6);
  c.log(`${name}: ${STATES[Number(await v.state())]} for ${f(s.soldFor)} tUSDC. Lender ${f(s.lenderFromSale)} (owed ${f(s.owedToLender)}), ` +
    `reserve ${f(s.reserveDrawn)}, seller's bounty ${f(s.bounty)}, buyer ${f(s.buyerReceived)}.`);
  return true;
}

async function status(c, plan) {
  const list = [["A", c.pp.demo && c.pp.demo.planA], ["B", c.pp.demo && c.pp.demo.planB]];
  if (plan) list.push(["named by PLAN", c.ethers.getAddress(plan)]);
  for (const [name, a] of list) {
    if (!a) { c.log(`Plan ${name}: not started.`); continue; }
    const v = await c.plan(a);
    const st = STATES[Number(await v.state())];
    let line = `Plan ${name} ${a}: ${st}, holds ${c.ethers.formatEther(await v.assetHeld())} tWETH`;
    if (st === "Active") {
      const n = await v.nextInstalment();
      line += `; next instalment ${c.ethers.formatUnits(n.total, 6)} tUSDC due ${new Date(Number(n.due) * 1000).toISOString()}`;
    }
    c.log(line);
  }
}

/** Runs one phase. Returns whatever the phase returns. */
async function runPhase({ ethers, phase, network, addressesPath = DEFAULT_ADDRESSES_PATH, amount, price, plan, log = console.log }) {
  if (isProduction(network)) throw new Error(`Refusing to run on ${network}: test networks only.`);
  const record = JSON.parse(fs.readFileSync(addressesPath, "utf8"))[network] || {};
  const c = await ctx({ ethers, record, network, log });
  log(`Phase ${phase} on ${network}`);
  await refreshFeeds(c);
  if (phase === "refresh-feeds") return;
  if (phase === "fund-reserve") return fundReserve(c, amount ?? 20_000n * 10n ** 6n);
  if (phase === "grant") return grant(c, network);
  if (phase === "open") return open(c, price ?? 2_000n * 10n ** 6n, record, addressesPath, network);
  if (phase === "pay-off") return payOff(c);
  if (phase === "sell") return sell(c, plan);
  if (phase === "status") return status(c, plan);
  throw new Error("PHASE must be one of refresh-feeds, fund-reserve, grant, open, pay-off, sell, status.");
}

async function main() {
  const hre = require("hardhat");
  const units = (v) => (v ? BigInt(Math.round(Number(v) * 1e6)) : undefined);
  await runPhase({ ethers: hre.ethers, phase: process.env.PHASE, network: hre.network.name,
    addressesPath: process.env.ADDRESSES_FILE || DEFAULT_ADDRESSES_PATH, amount: units(process.env.AMOUNT), price: units(process.env.PRICE),
    plan: process.env.PLAN || undefined });
}

module.exports = { runPhase };

if (require.main === module) {
  main().catch((e) => { console.error(e.shortMessage || e.message); process.exitCode = 1; });
}
