/**
 * Independent check of a testnet deployment: reads every contract straight
 * from the chain and compares it with what the deploy scripts are meant to
 * have produced. Read-only; sends nothing.
 *
 * It trusts only two things: the addresses in deployed-addresses.json and
 * uniswap-testnet.json. Everything else — wiring, settings, approvals,
 * eligibility — is read back from the contracts, so a deploy that printed
 * "done" but left something unset shows up here as FAIL.
 *
 * It also compares the code at each address with the code compiled from this
 * checkout, byte for byte, so it proves which source the chain is running.
 *
 *   npx hardhat compile
 *   npx hardhat run scripts/verify-testnet-deploy.js --network robinhoodTestnet
 */
const hre = require("hardhat");
const fs = require("fs");
const path = require("path");

const EXPECT = {
  timelockDelay: 3600,
  twapWindow: 60, twapToleranceBps: 300, swapBackGracePeriod: 90,
  insuredWindow: 5 * 86400,   // audit M-06: the contract default, left in place
  insuredOutageExtension: 72 * 3600,   // M-06 fix review: fixed in code
  bountyRatePerHourBps: 3000, bountyCapBps: 200,
  drawCapBps: 1000, maxDrawShareBps: 500,
  requiredBorrowerClaims: 7, requiredLenderClaims: 2,
  tiers: { tUSDG: 0, tWETH: 0, tAAPL: 1 },
  tierConfig: {
    0: [6000, 1000, 30 * 86400, 7000, 250],   // 250bps: insurance-model rerun, Nov 2026
    1: [10000, 2000, 7 * 86400, 5000, 250],
    2: [20000, 4000, 86400, 2500, 100],
  },
  poolFee: 3000,
  insuranceSeed: 2000,
};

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
  const network = hre.network.name;
  const [me] = await ethers.getSigners();
  const D = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "deployed-addresses.json"), "utf8"))[network];
  const U = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "uniswap-testnet.json"), "utf8"));
  const tokens = { ...U.tokens };
  const block = await ethers.provider.getBlock("latest");
  console.log(`Network ${network} (chain ${(await ethers.provider.getNetwork()).chainId}), block ${block.number}, ${new Date(block.timestamp * 1000).toISOString()}\nChecking as ${me.address}\n`);

  // --- Code exists ---------------------------------------------------------
  for (const [label, addr] of [
    ["KYCRegistry", D.kycRegistry], ["AssetRegistry", D.assetRegistry], ["InsurancePool", D.insurancePool],
    ["VaultFactory", D.vaultFactory], ["VaultLens", D.vaultLens], ["Vault implementation", D.vaultImplementation],
    ["UniswapTwap library", D.uniswapTwapLibrary], ["Uniswap factory", U.uniswapFactory], ["SwapRouter02", U.swapRouter],
    ...Object.entries(tokens).map(([s, a]) => [s, a]),
  ]) {
    check(`code at ${label}`, (await ethers.provider.getCode(addr)).length > 2, addr);
  }

  // --- Code on chain is the code compiled from this checkout -----------------
  // Byte-for-byte, with immutables and library links masked. Compile the
  // checkout first (npx hardhat compile); a FAIL here means the chain runs
  // different source from the one checked out, e.g. a deploy from an older
  // commit than the audited 8b7311a.
  console.log("");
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

  const kyc = await ethers.getContractAt("KYCRegistry", D.kycRegistry);
  const reg = await ethers.getContractAt("AssetRegistry", D.assetRegistry);
  const pool = await ethers.getContractAt("InsurancePool", D.insurancePool);
  const fac = await ethers.getContractAt("VaultFactory", D.vaultFactory);

  // --- Wiring --------------------------------------------------------------
  console.log("");
  check("factory → KYC registry", eq(await fac.kycRegistry(), D.kycRegistry));
  check("factory → asset registry", eq(await fac.assetRegistry(), D.assetRegistry));
  check("factory → insurance pool", eq(await fac.insurancePool(), D.insurancePool));
  check("factory → vault implementation", eq(await fac.vaultImplementation(), D.vaultImplementation));
  check("factory → treasury", eq(await fac.treasury(), D.treasury), await fac.treasury());
  check("insurance pool → factory", eq(await pool.vaultFactory(), D.vaultFactory));
  check("registry → Uniswap factory", eq(await reg.uniswapFactory(), U.uniswapFactory));
  check("registry → swap router", eq(await reg.swapRouter(), U.swapRouter));

  // --- Control -------------------------------------------------------------
  console.log("");
  for (const [label, c, fn] of [["KYC registry", kyc, "operator"], ["asset registry", reg, "operator"], ["insurance pool", pool, "operator"], ["factory", fac, "owner"]]) {
    const who = await c[fn]();
    check(`${label} ${fn}`, eq(who, me.address), who);
    check(`${label} timelock ${EXPECT.timelockDelay}s`, Number(await c.timelockDelay()) === EXPECT.timelockDelay, `${await c.timelockDelay()}s`);
  }

  // --- Settings ------------------------------------------------------------
  console.log("");
  for (const k of ["twapWindow", "twapToleranceBps", "swapBackGracePeriod", "bountyRatePerHourBps", "bountyCapBps", "insuredWindow"]) {
    const v = Number(await reg[k]());
    check(`registry ${k} = ${EXPECT[k]}`, v === EXPECT[k], String(v));
  }
  {
    // Audit M-06 fix review (8b7311a): the outage extension of insurance cover
    // is a constant in code, not read from maxGraceExtension.
    // A deployment from before the fix has no such function: report, not crash.
    const v = await reg.INSURED_OUTAGE_EXTENSION().then(Number, () => null);
    check(`registry INSURED_OUTAGE_EXTENSION = ${EXPECT.insuredOutageExtension}`, v === EXPECT.insuredOutageExtension, v === null ? "not present (pre-fix code)" : String(v));
  }
  for (const k of ["drawCapBps", "maxDrawShareBps"]) {
    const v = Number(await pool[k]());
    check(`insurance ${k} = ${EXPECT[k]}`, v === EXPECT[k], String(v));
  }
  for (const k of ["requiredBorrowerClaims", "requiredLenderClaims"]) {
    const v = Number(await fac[k]());
    check(`factory ${k} = ${EXPECT[k]}`, v === EXPECT[k], String(v));
  }
  for (const [tier, want] of Object.entries(EXPECT.tierConfig)) {
    const c = await reg.tierConfig(Number(tier));
    const got = [c[0], c[1], c[2], c[3], c[4]].map(Number);
    check(`tier ${tier} config`, got.every((v, i) => v === want[i]), got.join(", "));
  }

  // --- Assets and pools ----------------------------------------------------
  console.log("");
  const POOL_ABI = ["function slot0() view returns (uint160,int24,uint16,uint16,uint16,uint8,bool)", "function liquidity() view returns (uint128)"];
  const FAC_ABI = ["function getPool(address,address,uint24) view returns (address)"];
  const uniF = new ethers.Contract(U.uniswapFactory, FAC_ABI, me);
  for (const [s, a] of Object.entries(tokens)) {
    check(`${s} whitelisted`, await reg.isWhitelisted(a));
    if (EXPECT.tiers[s] !== undefined) {
      const t = Number(await reg.tierOf(a));
      check(`${s} tier ${EXPECT.tiers[s]}`, t === EXPECT.tiers[s], String(t));
    }
    if (s === "tUSDG") continue;
    const fee = Number(await reg.poolFeeTier(tokens.tUSDG, a));
    check(`tUSDG/${s} approved pool at ${EXPECT.poolFee}`, fee === EXPECT.poolFee, fee ? String(fee) : "none");
    const p = await uniF.getPool(tokens.tUSDG, a, EXPECT.poolFee);
    if (p !== ethers.ZeroAddress) {
      const pc = new ethers.Contract(p, POOL_ABI, me);
      const s0 = await pc.slot0();
      check(`tUSDG/${s} pool keeps > ${EXPECT.twapWindow} history slots`, Number(s0[3]) > EXPECT.twapWindow, `${s0[3]} slots, ${p}`);
      console.log(`      liquidity ${await pc.liquidity()}`);
    }
  }

  // --- Insurance and eligibility --------------------------------------------
  console.log("");
  const reserve = await pool.reserveOf(tokens.tUSDG);
  check(`insurance reserve ≥ ${EXPECT.insuranceSeed} tUSDG`, reserve >= ethers.parseEther(String(EXPECT.insuranceSeed)), ethers.formatEther(reserve));
  const attesters = await kyc.allAttesters();
  check("deployer is a recognised attester", attesters.some((a) => eq(a, me.address)) && (await kyc.attesters(me.address))[0]);
  for (const [label, who, claims] of [["deployer can lend", me.address, EXPECT.requiredLenderClaims], ["borrower can borrow", D.verifiedBorrower, EXPECT.requiredBorrowerClaims]]) {
    const ok = await kyc.isEligible(who, claims);
    const v = await kyc.verificationOf(who);
    check(label, ok, `${who}, claims ${v.claims}, until ${v.validUntil > 0n ? new Date(Number(v.validUntil) * 1000).toISOString().slice(0, 10) : "-"}`);
  }

  console.log(`\n${pass} passed, ${fail} failed.`);
  if (fail) process.exitCode = 1;
}

main().catch((e) => { console.error(e.shortMessage || e.message); process.exitCode = 1; });
