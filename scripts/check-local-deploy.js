/**
 * Independent check of a LOCAL deployment (scripts/deploy-local.js) before the
 * testnet redeploy. Read-only; sends nothing.
 *
 *   npx hardhat run scripts/check-local-deploy.js --network localhost
 *
 * Trusts only the "localhost" addresses in deployed-addresses.json. It checks:
 *   1. The code on chain is byte-for-byte the code compiled from this checkout
 *      (immutables and library links masked), so the deploy ran the audited
 *      source including the M-06 fix review (8b7311a).
 *   2. The audit fixes are live: insured window 5 days, the fixed 72-hour
 *      outage extension of cover (M-06), the timelocked first factory (M-05),
 *      pool minimums (M-01).
 *   3. The wiring, listings, tiers and pool approvals the deploy printed.
 */
const hre = require("hardhat");
const fs = require("fs");
const path = require("path");

let pass = 0, fail = 0;
function check(label, ok, detail = "") {
  if (ok) pass++; else fail++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}${detail ? `  — ${detail}` : ""}`);
}
const eq = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();

// Zero out the byte ranges that legitimately differ between the compiled
// runtime code and what is on chain: immutables and linked library addresses.
function mask(hex, ranges) {
  const b = Buffer.from(hex.replace(/^0x/, ""), "hex");
  for (const { start, length } of ranges) b.fill(0, start, start + length);
  return b.toString("hex");
}

async function compiledRuntime(fqn) {
  const [src, name] = fqn.split(":");
  const info = await hre.artifacts.getBuildInfo(fqn);
  const out = info.output.contracts[src][name].evm.deployedBytecode;
  const ranges = [];
  for (const refs of Object.values(out.immutableReferences || {})) ranges.push(...refs);
  for (const libs of Object.values(out.linkReferences || {}))
    for (const refs of Object.values(libs)) ranges.push(...refs);
  // Unlinked placeholders are not hex; replace them before masking.
  const code = out.object.replace(/__\$[0-9a-fA-F]{34}\$__/g, "0".repeat(40));
  return { code, ranges };
}

async function main() {
  const { ethers } = hre;
  if (hre.network.name !== "localhost") throw new Error("Run with --network localhost");
  const D = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "deployed-addresses.json"), "utf8")).localhost;
  const T = D.tokens;
  const chain = (await ethers.provider.getNetwork()).chainId;
  console.log(`Chain ${chain}, deployed ${D.deployedAt}\n`);
  check("chain is the local Hardhat node (31337)", chain === 31337n);

  // --- 1. Code identity ----------------------------------------------------
  console.log("\n— Code on chain matches this checkout —");
  for (const [label, addr, fqn] of [
    ["KYCRegistry", D.kycRegistry, "contracts/KYCRegistry.sol:KYCRegistry"],
    ["AssetRegistry", D.assetRegistry, "contracts/AssetRegistry.sol:AssetRegistry"],
    ["InsurancePool", D.insurancePool, "contracts/InsurancePool.sol:InsurancePool"],
    ["VaultFactory", D.vaultFactory, "contracts/VaultFactory.sol:VaultFactory"],
    ["VaultLens", D.vaultLens, "contracts/VaultLens.sol:VaultLens"],
    ["Vault implementation", D.vaultImplementation, "contracts/Vault.sol:Vault"],
    ["UniswapTwap library", D.uniswapTwapLibrary, "contracts/libraries/UniswapTwap.sol:UniswapTwap"],
  ]) {
    const onChain = await ethers.provider.getCode(addr);
    const { code, ranges } = await compiledRuntime(fqn);
    let ok = mask(onChain, ranges) === mask(code, ranges);
    // A library's own runtime embeds its address at byte 1 (call protection).
    if (!ok && label.includes("library")) {
      const r = [...ranges, { start: 1, length: 20 }];
      ok = mask(onChain, r) === mask(code, r);
    }
    check(`${label} code matches compiled source`, ok, addr);
  }

  const registry = await ethers.getContractAt("AssetRegistry", D.assetRegistry);
  const pool = await ethers.getContractAt("InsurancePool", D.insurancePool);
  const factory = await ethers.getContractAt("VaultFactory", D.vaultFactory);

  // --- 2. Audit fixes live -------------------------------------------------
  console.log("\n— Audit fixes —");
  check("M-06: insuredWindow is 5 days", (await registry.insuredWindow()) === 5n * 86400n,
    `${await registry.insuredWindow()}s`);
  check("M-06 fix review: INSURED_OUTAGE_EXTENSION is 72 hours",
    (await registry.INSURED_OUTAGE_EXTENSION()) === 72n * 3600n,
    `${await registry.INSURED_OUTAGE_EXTENSION()}s`);
  const now = BigInt((await ethers.provider.getBlock("latest")).timestamp);
  const deadline = now + 86400n, insuredUntil = deadline + 5n * 86400n;
  check("M-06 fix review: insuredCoverEnd() callable; no outages, so cover ends at insuredUntil",
    (await registry.insuredCoverEnd(deadline, insuredUntil)) === insuredUntil);
  check("M-05: insurance pool's factory is the deployed VaultFactory (wired through the timelock)",
    eq(await pool.vaultFactory(), D.vaultFactory), await pool.vaultFactory());
  for (const s of ["tWETH", "tAAPL"]) {
    const min = await registry.minPoolLiquidity(T.tUSDG, T[s]);
    check(`M-01: tUSDG/${s} has a minimum pool liquidity`, min > 0n, min.toString());
  }

  // --- 3. Wiring, listings, pools ------------------------------------------
  console.log("\n— Wiring and configuration —");
  check("factory → KYC registry", eq(await factory.kycRegistry(), D.kycRegistry));
  check("factory → asset registry", eq(await factory.assetRegistry(), D.assetRegistry));
  check("factory → insurance pool", eq(await factory.insurancePool(), D.insurancePool));
  check("factory → vault implementation", eq(await factory.vaultImplementation(), D.vaultImplementation));
  check("timelock delay 3600s", (await registry.timelockDelay()) === 3600n);
  check("TWAP window 60s", (await registry.twapWindow()) === 60n);
  const tiers = { tUSDG: 0n, tWETH: 0n, tAAPL: 1n };
  for (const [s, tier] of Object.entries(tiers)) {
    check(`${s} whitelisted`, await registry.isWhitelisted(T[s]));
    check(`${s} tier ${tier}`, (await registry.tierOf(T[s])) === tier);
  }
  for (const s of ["tWETH", "tAAPL"]) {
    check(`tUSDG/${s} approved at 0.3%`, (await registry.poolFeeTier(T.tUSDG, T[s])) === 3000n);
  }
  const reserve = await pool.reserveOf(T.tUSDG);
  check("insurance pool holds 2,000 tUSDG", reserve === 2000n * 10n ** 18n, ethers.formatUnits(reserve, 18));

  console.log(`\n${pass} passed, ${fail} failed`);
  if (fail) process.exitCode = 1;
}

main().catch((e) => { console.error(e); process.exitCode = 1; });
