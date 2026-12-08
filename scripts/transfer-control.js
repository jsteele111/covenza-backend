/**
 * Hands operator and owner control to multisigs.
 *
 * WHY TWO: the operator curates — whitelists assets, sets tiers, recognises
 * identity providers, manages the pool, and (routed product) sets price
 * sources, size caps and approved aggregators. The owner can repoint the
 * factory at different registries entirely. Those are different powers with
 * different blast radii, and one key holding both means a single compromise
 * takes the protocol rather than a slice of it.
 *
 * NOTHING HERE TAKES EFFECT IMMEDIATELY. Every role is nominate-then-accept:
 * this script only nominates, and each Safe must call acceptOperator() or
 * acceptOwnership() to take the role (scripts/safe-accept-roles.js). Until it
 * does, the current key keeps full control and any nomination can be
 * cancelled.
 *
 * That is deliberate. The failure this guards against is not a typo so much as
 * a Safe that cannot actually reach its signing threshold — misconfigured
 * signers, a lost device, a threshold nobody can meet. Such a Safe is
 * indistinguishable from a working one until the moment you need it, which
 * under a one-step transfer is the moment after control is already gone.
 *
 * WHICH PRODUCT (aggregator build, security follow-up, 28 Nov 2026; the
 * Purchase Plan added 8 Dec 2026):
 *   PRODUCT=carry   the carry contracts: AssetRegistry, KYCRegistry,
 *                   InsurancePool (operator), VaultFactory (owner)
 *   PRODUCT=routed  the routed contracts (deployed-addresses.json -> routed):
 *                   its AssetRegistry, InsurancePool, PriceRouter and
 *                   SwapExecutor (operator) and VaultFactory (owner), plus the
 *                   shared KYCRegistry if this key still holds it
 *   PRODUCT=plan    the Purchase Plan (deployed-addresses.json -> purchasePlan):
 *                   its PurchasePlanFactory, PlanAssetSettings, AssetRegistry,
 *                   InsurancePool, PriceRouter and SwapExecutor, all operator
 *                   roles (it has no owner role), plus the shared KYCRegistry
 *   PRODUCT=all     every product recorded for the network (the default when
 *                   more than carry is recorded), so no contract is forgotten
 * A contract already held by, or already nominated to, its Safe is reported
 * and skipped. Any other holder aborts the run before anything is sent.
 *
 * Targets are checked for contract code, because a nomination pointed at an
 * EOA typo simply can never be accepted and wastes the attempt. If the
 * deployment record names an intended operator Safe, OPERATOR_SAFE must match
 * it.
 *
 * Usage:
 *   OPERATOR_SAFE=0x… OWNER_SAFE=0x… npx hardhat run scripts/transfer-control.js --network mainnet
 *   DRY_RUN=1 …   (checks only)          PRODUCT=routed …   (one product)
 *   PowerShell: $env:OPERATOR_SAFE="0x…"; $env:OWNER_SAFE="0x…"; npx hardhat run scripts/transfer-control.js --network mainnet
 *
 * PRODUCTION (security review S2, 26 Nov 2026): both Safes must need at least
 * 2 of 3 signatures, and ALLOW_EOA is refused. A 1-of-1 Safe is no safer than
 * the key behind it; on a test network it is fine for rehearsing.
 */

const fs = require("fs");
const path = require("path");
const { isProduction } = require("./lib/production-guards");
const { requireProductionSafe } = require("./lib/safe-checks");

const OPERATOR_ABI = [
  "function operator() view returns (address)",
  "function pendingOperator() view returns (address)",
  "function transferOperator(address)",
  "function acceptOperator()",
];
const OWNER_ABI = [
  "function owner() view returns (address)",
  "function pendingOwner() view returns (address)",
  "function transferOwnership(address)",
  "function acceptOwnership()",
];

const same = (a, b) => !!a && !!b && a.toLowerCase() === b.toLowerCase();

/**
 * Every role to hand over for `product`, each { label, address, kind }.
 * kind "operator" goes to the operator Safe, "owner" to the owner Safe.
 * A contract shared by both products (the identity registry) appears once.
 */
function rolesFor(record, product) {
  if (!["carry", "routed", "plan", "all"].includes(product)) throw new Error(`PRODUCT must be carry, routed, plan or all, not "${product}".`);
  const roles = [];
  const add = (label, address, kind) => {
    if (!address) throw new Error(`The deployment record has no address for ${label}.`);
    if (!roles.some((r) => same(r.address, address))) roles.push({ label, address, kind });
  };
  // "all" covers each product that is recorded; naming a product that is not
  // recorded is an error.
  const all = product === "all";
  if (product === "carry" || (all && record.vaultFactory)) {
    add("AssetRegistry operator", record.assetRegistry, "operator");
    add("KYCRegistry operator", record.kycRegistry, "operator");
    add("InsurancePool operator", record.insurancePool, "operator");
    add("VaultFactory owner", record.vaultFactory, "owner");
  }
  if (product === "routed" || (all && record.routed)) {
    const r = record.routed;
    if (!r) throw new Error("No routed deployment is recorded for this network (deployed-addresses.json -> routed).");
    add("Routed AssetRegistry operator", r.assetRegistry, "operator");
    add("Routed InsurancePool operator", r.insurancePool, "operator");
    add("PriceRouter operator", r.priceRouter, "operator");
    add("SwapExecutor operator", r.swapExecutor, "operator");
    add("Routed VaultFactory owner", r.vaultFactory, "owner");
    add(r.kycShared ? "KYCRegistry operator (shared)" : "Routed KYCRegistry operator", r.kycRegistry, "operator");
  }
  if (product === "plan" || (all && record.purchasePlan)) {
    const p = record.purchasePlan;
    if (!p) throw new Error("No Purchase Plan deployment is recorded for this network (deployed-addresses.json -> purchasePlan).");
    add("Plan factory operator", p.planFactory, "operator");
    add("Plan settings operator", p.planAssetSettings, "operator");
    add("Plan AssetRegistry operator", p.assetRegistry, "operator");
    add("Plan InsurancePool operator", p.insurancePool, "operator");
    add("Plan PriceRouter operator", p.priceRouter, "operator");
    add("Plan SwapExecutor operator", p.swapExecutor, "operator");
    add(p.kycShared ? "KYCRegistry operator (shared)" : "Plan KYCRegistry operator", p.kycRegistry, "operator");
  }
  if (roles.length === 0) throw new Error("No deployment is recorded for this network.");
  return roles;
}

/** The product to hand over when PRODUCT is not set: everything recorded. */
function defaultProduct(record) {
  return record.routed || record.purchasePlan ? "all" : "carry";
}

/** Contract handles and current holders for each role. */
async function inspectRoles(ethers, roles, targets) {
  const out = [];
  for (const r of roles) {
    const c = new ethers.Contract(r.address, r.kind === "owner" ? OWNER_ABI : OPERATOR_ABI, ethers.provider);
    const held = r.kind === "owner" ? await c.owner() : await c.operator();
    const pending = r.kind === "owner" ? await c.pendingOwner() : await c.pendingOperator();
    out.push({ ...r, contract: c, held, pending, target: targets[r.kind] });
  }
  return out;
}

/**
 * Checks, then nominates. Returns { nominated, skipped } (labels).
 * @param {object} o
 * @param {object} o.ethers, o.signer, o.record (the network's entry), o.network
 * @param {string} o.operatorSafe, o.ownerSafe
 * @param {string} [o.product]   carry | routed | all (default: everything recorded)
 * @param {boolean} [o.dryRun]
 * @param {boolean} [o.allowEoa] test networks only
 * @param {function} [o.log]
 */
async function transferControl(o) {
  const { ethers, signer, record, network } = o;
  const log = o.log || console.log;
  const product = o.product || defaultProduct(record);
  const production = isProduction(network);

  for (const [label, addr] of [["OPERATOR_SAFE", o.operatorSafe], ["OWNER_SAFE", o.ownerSafe]]) {
    if (!ethers.isAddress(addr || "")) throw new Error(`Set ${label} to a valid address.`);
  }
  if (same(o.operatorSafe, o.ownerSafe)) {
    log("\nNOTE: operator and owner are the same address. That is a real improvement on one EOA,");
    log("but it concentrates curation and the power to repoint the protocol behind a single threshold.\n");
  }

  // S2: on production, a real multisig or nothing.
  if (production) {
    if (o.allowEoa) throw new Error(`ALLOW_EOA is refused on ${network}.`);
    await requireProductionSafe(ethers, o.operatorSafe, "OPERATOR_SAFE");
    await requireProductionSafe(ethers, o.ownerSafe, "OWNER_SAFE");
  }
  // A Safe has code. An EOA does not. Transferring to a typo'd EOA is
  // unrecoverable, so this refuses by default rather than warning.
  for (const [label, addr] of [["OPERATOR_SAFE", o.operatorSafe], ["OWNER_SAFE", o.ownerSafe]]) {
    if ((await ethers.provider.getCode(addr)) === "0x") {
      if (!o.allowEoa) throw new Error(`${label} (${addr}) has no contract code — it is an EOA, not a multisig.\nSet ALLOW_EOA=1 only if this is deliberate.`);
      log(`WARNING: ${label} is an EOA. Proceeding because ALLOW_EOA=1.`);
    }
  }
  // The deploy scripts record the Safe the deployment was made for.
  for (const [where, intended] of [["the carry record", record.intendedOperatorSafe], ["the routed record", record.routed && record.routed.intendedOperatorSafe],
    ["the Purchase Plan record", record.purchasePlan && record.purchasePlan.intendedOperatorSafe]]) {
    if (intended && !same(intended, o.operatorSafe)) {
      throw new Error(`OPERATOR_SAFE ${o.operatorSafe} is not the operator Safe named in ${where} (${intended}). Check the address before going on.`);
    }
  }

  const roles = await inspectRoles(ethers, rolesFor(record, product), { operator: o.operatorSafe, owner: o.ownerSafe });

  log("=".repeat(72));
  log(`Transferring control (${product})`);
  log("=".repeat(72));
  log(`From      ${signer.address}`);
  log(`Operator  -> ${o.operatorSafe}`);
  log(`Owner     -> ${o.ownerSafe}\n`);

  // Every role must be ours, already the Safe's, or already nominated to it.
  // Anything else aborts BEFORE any transfer.
  const todo = [], skipped = [];
  for (const r of roles) {
    if (same(r.held, r.target)) {
      log(`  ${r.label.padEnd(34)} already held by its Safe`);
      skipped.push(r.label);
    } else if (same(r.pending, r.target)) {
      log(`  ${r.label.padEnd(34)} already nominated, waiting for the Safe to accept`);
      skipped.push(r.label);
    } else if (same(r.held, signer.address)) {
      log(`  ${r.label.padEnd(34)} ${r.held}`);
      todo.push(r);
    } else {
      throw new Error(`${r.label} is held by ${r.held}, neither the caller nor its Safe. Aborting before any transfer.`);
    }
  }

  if (o.dryRun) {
    log(`\nDRY_RUN — checks passed, nothing sent. ${todo.length} role(s) would be nominated.`);
    return { nominated: [], skipped, wouldNominate: todo.map((r) => r.label) };
  }

  log("\nNominating.\n");
  const nominated = [];
  for (const r of todo) {
    const c = r.contract.connect(signer);
    await (await (r.kind === "owner" ? c.transferOwnership(r.target) : c.transferOperator(r.target))).wait();
    const pending = r.kind === "owner" ? await c.pendingOwner() : await c.pendingOperator();
    if (!same(pending, r.target)) throw new Error(`${r.label}: the nomination did not take effect (pending is ${pending}).`);
    log(`  ${r.label} -> ${r.target} (pending acceptance)`);
    nominated.push(r.label);
  }

  log(`
NOTHING HAS CHANGED HANDS YET. This key still holds every role nominated above.

To complete the handover, each Safe must accept:`);
  for (const kind of ["operator", "owner"]) {
    const mine = roles.filter((r) => r.kind === kind && !same(r.held, r.target));
    if (mine.length === 0) continue;
    log(`\n  ${kind === "operator" ? "Operator" : "Owner"} Safe (${kind === "operator" ? o.operatorSafe : o.ownerSafe})`);
    for (const r of mine) log(`    ${r.address}  ${kind === "owner" ? "acceptOwnership()" : "acceptOperator()"}   (${r.label.replace(/ (operator|owner).*$/, "")})`);
  }
  log(`
Executing those calls is itself the test: a Safe that cannot complete them is a
Safe that could not have governed the protocol either, and finding that out now
costs nothing. Until they land, cancelOperatorTransfer() and
cancelOwnershipTransfer() back this out entirely.

Then: $env:PRODUCT="${product}"; npx hardhat run scripts/safe-accept-roles.js --network ${network}`);

  return { nominated, skipped };
}

async function main() {
  const hre = require("hardhat");
  const { ethers } = hre;
  const [current] = await ethers.getSigners();
  const record = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "deployed-addresses.json"), "utf8"))[hre.network.name];
  if (!record) throw new Error(`No deployment recorded for ${hre.network.name}.`);
  await transferControl({
    ethers, signer: current, record, network: hre.network.name,
    operatorSafe: process.env.OPERATOR_SAFE || "", ownerSafe: process.env.OWNER_SAFE || "",
    product: process.env.PRODUCT, dryRun: process.env.DRY_RUN === "1", allowEoa: process.env.ALLOW_EOA === "1",
  });
}

if (require.main === module) {
  main().catch((e) => { console.error(e.shortMessage || e.message); process.exitCode = 1; });
}

module.exports = { transferControl, rolesFor, defaultProduct, inspectRoles };
