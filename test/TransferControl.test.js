const { expect } = require("chai");
const { time, takeSnapshot, impersonateAccount, setBalance } = require("@nomicfoundation/hardhat-toolbox/network-helpers");
const { ethers } = require("hardhat");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { setupCarryPool } = require("../scripts/setup-sepolia-carry-pool");
const { deployCarry, loadChainFile } = require("../scripts/deploy-ethereum-carry");
const { deployRouted } = require("../scripts/deploy-routed");
const { transferControl, rolesFor, defaultProduct } = require("../scripts/transfer-control");
const { acceptRoles, acceptancePlan } = require("../scripts/safe-accept-roles");
const { readPending, writePending } = require("../scripts/lib/timelock");

/**
 * Security follow-up to the aggregator build (28 Nov 2026): handing control
 * of BOTH products to the Safes. transfer-control.js nominates and
 * safe-accept-roles.js accepts, for the carry contracts, the routed
 * contracts (registry, reserve, PriceRouter, SwapExecutor, factory) and the
 * shared identity registry, so no contract is left with the deploying key.
 *
 * A carry deployment and a routed deployment sharing its identity registry
 * are made by the real deploy scripts against a local Uniswap V3 pool. The
 * Safes are stand-ins: one-signature Safes the script can drive, and
 * two-signature Safes whose calls it must print instead.
 */
describe("transfer-control.js and safe-accept-roles.js: both products to the Safes (security follow-up)", function () {
  this.timeout(600_000);
  const NET = "hardhat";
  const quiet = () => {};
  let deployer, s1, s2, s3, outsider;
  let chainFile, addressesPath, record, carry, routed, opSafe, ownSafe, base;

  const nonce = () => ethers.provider.getTransactionCount(deployer.address);
  async function expectRejects(promise, re) {
    let err;
    try { await promise; } catch (e) { err = e; }
    expect(err, `expected a rejection matching ${re}`).to.not.equal(undefined);
    expect(String(err.message)).to.match(re);
  }
  const holderOf = async (r) => {
    const c = new ethers.Contract(r.address, ["function operator() view returns (address)", "function owner() view returns (address)"], ethers.provider);
    return r.kind === "owner" ? c.owner() : c.operator();
  };

  before(async function () {
    [deployer, s1, s2, s3, outsider] = await ethers.getSigners();
    const stamp = Date.now();
    chainFile = path.join(os.tmpdir(), `covenza-chain-tc-${stamp}.json`);
    addressesPath = path.join(os.tmpdir(), `covenza-addresses-tc-${stamp}.json`);
    const setup = await setupCarryPool({ ethers, deployer, outPath: chainFile, log: quiet });
    await time.increase(1860);
    carry = await deployCarry({ ethers, deployer, network: NET, chain: loadChainFile(chainFile), timelockDelay: 3600, addressesPath,
      attesterKey: deployer.address, treasury: deployer.address, log: quiet });

    const Feed = await ethers.getContractFactory("MockChainlinkFeed");
    const ethUsd = await Feed.deploy(8, 3000n * 10n ** 8n);
    const stEthEth = await Feed.deploy(18, ethers.parseEther("1"));
    const rate = await (await ethers.getContractFactory("MockRateSource")).deploy(ethers.parseEther("1.25"));
    const agg = await (await ethers.getContractFactory("MockAggregator")).deploy();
    routed = await deployRouted({ ethers, deployer, network: NET, treasury: deployer.address, kycRegistry: await carry.kyc.getAddress(),
      timelockDelay: 0, addressesPath, log: quiet,
      chain: { ...setup.chain, chainId: BigInt(setup.chain.chainId),
        wethUsdFeed: { feed: await ethUsd.getAddress(), maxAge: 3600 }, pairCheckFeed: { feed: await stEthEth.getAddress(), maxAge: 86400 },
        rateSource: await rate.getAddress(), rateSelector: ethers.id("stEthPerToken()").slice(0, 10), pairGapBps: 50,
        maxPositionUsd: 1_000_000n * 10n ** 18n,
        aggregators: [{ name: "Test aggregator", target: await agg.getAddress(), spender: await agg.getAddress(), functions: [ethers.id("swap(address,address,uint256)").slice(0, 10)] }] } });
    record = JSON.parse(fs.readFileSync(addressesPath, "utf8"))[NET];

    const Safe = await ethers.getContractFactory("MockExecSafe");
    opSafe = await (await Safe.deploy([deployer.address], 1)).getAddress();
    ownSafe = await (await Safe.deploy([deployer.address], 1)).getAddress();
    base = await takeSnapshot();
  });

  beforeEach(async function () { await base.restore(); });

  after(function () {
    const all = readPending(); delete all[NET]; writePending(all);
    for (const f of [chainFile, addressesPath]) if (f && fs.existsSync(f)) fs.unlinkSync(f);
  });

  describe("Which contracts", function () {
    it("covers both products by default: 4 carry roles, 5 routed roles, and the shared identity registry once", function () {
      expect(defaultProduct(record)).to.equal("all");
      const all = rolesFor(record, "all");
      expect(all.map((r) => r.label)).to.deep.equal([
        "AssetRegistry operator", "KYCRegistry operator", "InsurancePool operator", "VaultFactory owner",
        "Routed AssetRegistry operator", "Routed InsurancePool operator", "PriceRouter operator", "SwapExecutor operator", "Routed VaultFactory owner",
      ]);
      expect(all.filter((r) => r.address.toLowerCase() === record.kycRegistry.toLowerCase())).to.have.length(1);
      expect(rolesFor(record, "carry")).to.have.length(4);
      const r = rolesFor(record, "routed");
      expect(r.map((x) => x.label)).to.include("KYCRegistry operator (shared)");
      expect(r.map((x) => x.address)).to.include(record.routed.priceRouter).and.to.include(record.routed.swapExecutor);
      expect(() => rolesFor(record, "everything")).to.throw(/PRODUCT must be/);
      expect(() => rolesFor({ ...record, routed: undefined }, "routed")).to.throw(/No routed deployment/);
    });

    it("the Purchase Plan (8 Dec 2026): six operator roles, the shared identity registry once, and included in \"all\" when recorded", function () {
      const a = (n) => ethers.getAddress("0x" + String(n).padStart(40, "0"));
      const purchasePlan = {
        planFactory: a(101), planAssetSettings: a(102), assetRegistry: a(103), insurancePool: a(104),
        priceRouter: a(105), swapExecutor: a(106), kycRegistry: record.kycRegistry, kycShared: true,
      };
      const withPlan = { ...record, purchasePlan };
      const plan = rolesFor(withPlan, "plan");
      expect(plan.map((r) => r.label)).to.deep.equal([
        "Plan factory operator", "Plan settings operator", "Plan AssetRegistry operator", "Plan InsurancePool operator",
        "Plan PriceRouter operator", "Plan SwapExecutor operator", "KYCRegistry operator (shared)",
      ]);
      expect(plan.every((r) => r.kind === "operator")).to.equal(true);
      // "all" adds the six plan roles to the nine, and the shared registry only once.
      expect(defaultProduct(withPlan)).to.equal("all");
      const everything = rolesFor(withPlan, "all");
      expect(everything).to.have.length(15);
      expect(everything.filter((r) => r.address.toLowerCase() === record.kycRegistry.toLowerCase())).to.have.length(1);
      // A record with only carry and the plan (Sepolia today): "all" is both, no routed needed.
      const carryAndPlan = { ...withPlan, routed: undefined };
      expect(defaultProduct(carryAndPlan)).to.equal("all");
      expect(rolesFor(carryAndPlan, "all")).to.have.length(10);
      expect(() => rolesFor(record, "plan")).to.throw(/No Purchase Plan deployment/);
    });
  });

  describe("Refusals: nothing is sent", function () {
    it("refuses an EOA as a Safe, a Safe other than the one the record names, and a role held by anyone else", async function () {
      const n = await nonce();
      await expectRejects(transferControl({ ethers, signer: deployer, record, network: NET, operatorSafe: outsider.address, ownerSafe: ownSafe, log: quiet }),
        /OPERATOR_SAFE .* has no contract code/);
      await expectRejects(transferControl({ ethers, signer: deployer, record: { ...record, routed: { ...record.routed, intendedOperatorSafe: outsider.address } },
        network: NET, operatorSafe: opSafe, ownerSafe: ownSafe, log: quiet }), /not the operator Safe named in the routed record/);
      // A price router whose operator is someone else: the whole run stops before any nomination.
      const lib = record.routed.uniswapTwapLibrary;
      const foreign = await (await ethers.getContractFactory("PriceRouter", { libraries: { UniswapTwap: lib } })).deploy(outsider.address, record.routed.assetRegistry, 0);
      const n2 = await nonce();
      await expectRejects(transferControl({ ethers, signer: deployer, record: { ...record, routed: { ...record.routed, priceRouter: await foreign.getAddress() } },
        network: NET, operatorSafe: opSafe, ownerSafe: ownSafe, log: quiet }), /PriceRouter operator is held by .*Aborting before any transfer/);
      expect(await nonce()).to.equal(n2);
      expect(n2).to.equal(n + 1);   // only the stand-in router above was sent
      for (const r of rolesFor(record, "all")) expect(await holderOf(r)).to.equal(deployer.address);
    });

    it("on a production network, refuses one-signature Safes and ALLOW_EOA", async function () {
      await expectRejects(transferControl({ ethers, signer: deployer, record, network: "mainnet", operatorSafe: opSafe, ownerSafe: ownSafe, log: quiet }),
        /needs 1 of 1 signatures; production needs at least 2 of 3/);
      await expectRejects(transferControl({ ethers, signer: deployer, record, network: "mainnet", operatorSafe: opSafe, ownerSafe: ownSafe, allowEoa: true, log: quiet }),
        /ALLOW_EOA is refused on mainnet/);
    });

    it("a dry run checks everything and sends nothing", async function () {
      const n = await nonce();
      const r = await transferControl({ ethers, signer: deployer, record, network: NET, operatorSafe: opSafe, ownerSafe: ownSafe, dryRun: true, log: quiet });
      expect(r.wouldNominate).to.have.length(9);
      expect(await nonce()).to.equal(n);
    });
  });

  describe("The handover", function () {
    it("nominates all nine; the deploying key keeps every role until each Safe accepts; a second run sends nothing", async function () {
      const r = await transferControl({ ethers, signer: deployer, record, network: NET, operatorSafe: opSafe, ownerSafe: ownSafe, log: quiet });
      expect(r.nominated).to.have.length(9);
      for (const role of rolesFor(record, "all")) expect(await holderOf(role)).to.equal(deployer.address);
      expect(await routed.router.pendingOperator()).to.equal(opSafe);
      expect(await routed.executor.pendingOperator()).to.equal(opSafe);
      expect(await routed.factory.pendingOwner()).to.equal(ownSafe);
      const n = await nonce();
      const again = await transferControl({ ethers, signer: deployer, record, network: NET, operatorSafe: opSafe, ownerSafe: ownSafe, log: quiet });
      expect(again.nominated).to.have.length(0);
      expect(again.skipped).to.have.length(9);
      expect(await nonce()).to.equal(n);
    });

    it("refuses to accept before anything is nominated", async function () {
      await expectRejects(acceptRoles({ ethers, signer: deployer, record, network: NET, operatorSafe: opSafe, ownerSafe: ownSafe, log: quiet }),
        /Not nominated to its Safe yet[\s\S]*PriceRouter operator/);
    });

    it("one-signature Safes: the script accepts all nine, and afterwards the old key is refused and the Safe governs", async function () {
      await transferControl({ ethers, signer: deployer, record, network: NET, operatorSafe: opSafe, ownerSafe: ownSafe, log: quiet });
      const r = await acceptRoles({ ethers, signer: deployer, record, network: NET, operatorSafe: opSafe, ownerSafe: ownSafe, log: quiet });
      expect(r.executed).to.have.length(9);
      for (const role of rolesFor(record, "all")) expect(await holderOf(role)).to.equal(role.kind === "owner" ? ownSafe : opSafe);

      // The old key is refused on the routed product's powers…
      const WST = record.routed.tokens.wstETH;
      await expect(routed.router.setMaxPositionUsd(WST, 1n)).to.be.revertedWith("Caller is not the operator");
      await expect(routed.executor.removeAggregator(record.routed.aggregators[0].target)).to.be.revertedWith("Caller is not the operator");
      await expect(routed.registry.removeAsset(WST)).to.be.revertedWith("Caller is not the operator");
      await expect(routed.factory.setProtocolFeeRateBps(0)).to.be.revertedWith("Caller is not the owner");
      // …and the operator Safe can use them (lowering a size cap is immediate).
      const safe = await ethers.getContractAt("MockExecSafe", opSafe);
      const sig = ethers.concat([ethers.zeroPadValue(deployer.address, 32), ethers.zeroPadValue("0x00", 32), "0x01"]);
      const data = routed.router.interface.encodeFunctionData("setMaxPositionUsd", [WST, 500_000n * 10n ** 18n]);
      await expect(safe.execTransaction(record.routed.priceRouter, 0, data, 0, 0, 0, 0, ethers.ZeroAddress, ethers.ZeroAddress, sig))
        .to.emit(safe, "ExecutionSuccess");
      expect(await routed.router.maxPositionUsd(WST)).to.equal(500_000n * 10n ** 18n);
    });

    it("two-signature Safes: nothing is sent; it prints each acceptance to propose, and confirms once the signers execute them", async function () {
      const Safe = await ethers.getContractFactory("MockExecSafe");
      const op2 = await (await Safe.deploy([s1.address, s2.address, s3.address], 2)).getAddress();
      const own2 = await (await Safe.deploy([s1.address, s2.address, s3.address], 2)).getAddress();
      await transferControl({ ethers, signer: deployer, record, network: NET, operatorSafe: op2, ownerSafe: own2, log: quiet });
      const n = await nonce();
      const lines = [];
      const r = await acceptRoles({ ethers, signer: deployer, record, network: NET, operatorSafe: op2, ownerSafe: own2, log: (m) => lines.push(m) });
      expect(r.executed).to.have.length(0);
      expect(r.toPropose).to.have.length(9);
      expect(await nonce()).to.equal(n);
      const text = lines.join("\n");
      const acceptOp = routed.router.interface.encodeFunctionData("acceptOperator", []);
      expect(text).to.include(record.routed.priceRouter).and.to.include(record.routed.swapExecutor).and.to.include(acceptOp);

      // The signers execute exactly the printed calls (stood in for by the Safes themselves).
      const plan = await acceptancePlan({ ethers, record, operatorSafe: op2, ownerSafe: own2 });
      for (const p of plan) {
        await impersonateAccount(p.safe); await setBalance(p.safe, 10n ** 18n);
        await (await ethers.getSigner(p.safe)).sendTransaction({ to: p.to, data: p.data });
      }
      const after = await acceptRoles({ ethers, signer: deployer, record, network: NET, operatorSafe: op2, ownerSafe: own2, log: quiet });
      expect(after.done).to.have.length(9);
      for (const role of rolesFor(record, "all")) expect(await holderOf(role)).to.equal(role.kind === "owner" ? own2 : op2);
    });

    it("routed only, after the carry handover: hands over the five routed roles and skips the shared identity registry already with its Safe", async function () {
      await transferControl({ ethers, signer: deployer, record, network: NET, operatorSafe: opSafe, ownerSafe: ownSafe, product: "carry", log: quiet });
      await acceptRoles({ ethers, signer: deployer, record, network: NET, product: "carry", operatorSafe: opSafe, ownerSafe: ownSafe, log: quiet });
      const r = await transferControl({ ethers, signer: deployer, record, network: NET, operatorSafe: opSafe, ownerSafe: ownSafe, product: "routed", log: quiet });
      expect(r.nominated).to.have.length(5);
      expect(r.skipped).to.deep.equal(["KYCRegistry operator (shared)"]);
      const a = await acceptRoles({ ethers, signer: deployer, record, network: NET, product: "routed", operatorSafe: opSafe, ownerSafe: ownSafe, log: quiet });
      expect(a.executed).to.have.length(5);
      for (const role of rolesFor(record, "all")) expect(await holderOf(role)).to.not.equal(deployer.address);
    });
  });
});
