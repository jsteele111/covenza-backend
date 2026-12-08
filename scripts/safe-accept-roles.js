/**
 * The acceptance side of the handover: each Safe takes the role it was
 * nominated for by scripts/transfer-control.js.
 *
 * This is the step that actually moves control. Everything before it was
 * reversible; after this the deploying EOA governs nothing.
 *
 * WHY IT IS THE POINT: a multisig that cannot reach its signing threshold is
 * indistinguishable from a working one right up until you need it. Making the
 * recipient execute a real transaction to claim the role turns the handover
 * into its own rehearsal — if the Safe cannot do this, it could not have
 * governed the protocol either, and finding out now costs nothing.
 *
 * TWO WAYS, chosen per Safe:
 *   - A Safe needing ONE signature, with the running key as an owner (test
 *     networks): executed here, using Safe's "pre-validated" signature (the
 *     owner's address in r, zero in s, v = 1: "the sender vouches for this").
 *   - Any other Safe (production: 2 of 3). Nothing is sent. The script prints
 *     each call to propose in the Safe app (to, data), and the signers approve
 *     it there. Run it again afterwards: it confirms what was accepted.
 *
 * WHICH PRODUCT: as transfer-control.js, PRODUCT=carry | routed | plan | all
 * (default: everything recorded, so no product's contracts can be missed).
 *
 * Usage:
 *   npx hardhat run scripts/safe-accept-roles.js --network sepolia
 *   DRY_RUN=1 …   (checks only)
 */

const fs = require("fs");
const path = require("path");
const { rolesFor, defaultProduct, inspectRoles } = require("./transfer-control");

const SAFE_ABI = [
  "function execTransaction(address to, uint256 value, bytes data, uint8 operation, uint256 safeTxGas, uint256 baseGas, uint256 gasPrice, address gasToken, address refundReceiver, bytes signatures) payable returns (bool)",
  "function getOwners() view returns (address[])",
  "function getThreshold() view returns (uint256)",
];

const same = (a, b) => !!a && !!b && a.toLowerCase() === b.toLowerCase();

function preValidatedSignature(ethers, owner) {
  return ethers.concat([ethers.zeroPadValue(owner, 32), ethers.zeroPadValue("0x00", 32), "0x01"]);
}

/**
 * What each Safe must call. Each entry: { label, safe, to, data, state } where
 * state is "accept" (nominated, waiting), "done" (the Safe holds it) or
 * "missing" (not nominated to this Safe: run transfer-control.js first).
 */
async function acceptancePlan({ ethers, record, product, operatorSafe, ownerSafe }) {
  const roles = await inspectRoles(ethers, rolesFor(record, product || defaultProduct(record)), { operator: operatorSafe, owner: ownerSafe });
  return roles.map((r) => ({
    label: r.label, kind: r.kind, safe: r.target, to: r.address,
    data: r.contract.interface.encodeFunctionData(r.kind === "owner" ? "acceptOwnership" : "acceptOperator", []),
    state: same(r.held, r.target) ? "done" : same(r.pending, r.target) ? "accept" : "missing",
    held: r.held,
  }));
}

/**
 * Accepts what this key can accept, prints what the Safes' signers must.
 * Returns { executed, toPropose, done } (labels).
 */
async function acceptRoles({ ethers, signer, record, network, product, operatorSafe, ownerSafe, dryRun, log = console.log }) {
  if (!operatorSafe || !ownerSafe) throw new Error("No Safe addresses recorded. Run scripts/create-safes.js first, or set OPERATOR_SAFE and OWNER_SAFE.");
  const plan = await acceptancePlan({ ethers, record, product, operatorSafe, ownerSafe });

  log("=".repeat(72));
  log(`Accepting roles from inside the Safes (${product || defaultProduct(record)})`);
  log("=".repeat(72));

  const missing = plan.filter((p) => p.state === "missing");
  if (missing.length) {
    throw new Error("Not nominated to its Safe yet:\n" + missing.map((p) => `  ${p.label} (held by ${p.held})`).join("\n") +
      "\nRun scripts/transfer-control.js first.");
  }

  // Can this key execute for a Safe on its own?
  const canExecute = {};
  for (const safeAddr of [...new Set(plan.map((p) => p.safe.toLowerCase()))]) {
    const safe = new ethers.Contract(safeAddr, SAFE_ABI, ethers.provider);
    const owners = await safe.getOwners();
    const threshold = Number(await safe.getThreshold());
    canExecute[safeAddr] = threshold === 1 && owners.some((o) => same(o, signer.address));
  }

  const done = plan.filter((p) => p.state === "done").map((p) => p.label);
  const executed = [], toPropose = [];
  for (const p of plan.filter((x) => x.state === "done")) log(`  ${p.label.padEnd(34)} already held by ${p.safe}`);

  for (const p of plan.filter((x) => x.state === "accept")) {
    if (!canExecute[p.safe.toLowerCase()]) {
      toPropose.push(p);
      continue;
    }
    if (dryRun) { log(`  ${p.label.padEnd(34)} would be accepted now`); continue; }
    const safe = new ethers.Contract(p.safe, SAFE_ABI, signer);
    await (await safe.execTransaction(p.to, 0, p.data, 0, 0, 0, 0, ethers.ZeroAddress, ethers.ZeroAddress,
      preValidatedSignature(ethers, signer.address))).wait();
    // Safe's execTransaction does NOT revert when the inner call fails — it
    // returns false and emits ExecutionFailure. The resulting state is the
    // only honest confirmation.
    const after = (await acceptancePlan({ ethers, record, product, operatorSafe, ownerSafe })).find((x) => same(x.to, p.to));
    if (after.state !== "done") throw new Error(`${p.label}: the Safe transaction ran but the role did not move (still ${after.held}).`);
    log(`  ${p.label.padEnd(34)} accepted by ${p.safe}`);
    executed.push(p.label);
  }

  if (toPropose.length) {
    log("\nThese Safes need more than one signature. Propose each call in the Safe app");
    log("(New transaction -> Transaction builder -> enter the address and the data), then sign:\n");
    for (const safe of [...new Set(toPropose.map((p) => p.safe))]) {
      log(`  Safe ${safe}`);
      for (const p of toPropose.filter((x) => x.safe === safe)) {
        log(`    ${p.label}`);
        log(`      to   ${p.to}`);
        log(`      data ${p.data}   (${p.kind === "owner" ? "acceptOwnership()" : "acceptOperator()"}, value 0)`);
      }
    }
    log("\nRun this script again once they are executed: it confirms each role moved.");
  }

  if (!dryRun && toPropose.length === 0) {
    const final = await acceptancePlan({ ethers, record, product, operatorSafe, ownerSafe });
    const left = final.filter((p) => p.state !== "done" || same(p.held, signer.address));
    log("\n" + "-".repeat(72));
    log(left.length ? "NOT COMPLETE:\n" + left.map((p) => `  ${p.label}: ${p.held}`).join("\n")
                    : "Handover complete. The deploying key governs none of these contracts.");
    if (left.length) process.exitCode = 1;
  }
  return { executed: dryRun ? [] : executed, toPropose: toPropose.map((p) => p.label), done };
}

async function main() {
  const hre = require("hardhat");
  const { ethers } = hre;
  const [signer] = await ethers.getSigners();
  const record = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "deployed-addresses.json"), "utf8"))[hre.network.name];
  if (!record) throw new Error(`No deployment recorded for ${hre.network.name}.`);
  await acceptRoles({
    ethers, signer, record, network: hre.network.name, product: process.env.PRODUCT,
    operatorSafe: process.env.OPERATOR_SAFE || record.operatorSafe,
    ownerSafe: process.env.OWNER_SAFE || record.ownerSafe,
    dryRun: process.env.DRY_RUN === "1",
  });
}

if (require.main === module) {
  main().catch((e) => { console.error(e.shortMessage || e.message); process.exitCode = 1; });
}

module.exports = { acceptRoles, acceptancePlan };
