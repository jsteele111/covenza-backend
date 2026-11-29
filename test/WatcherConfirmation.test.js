const { expect } = require("chai");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { checkWatcherConfirmation, WATCHER_PHRASE, report } = require("../scripts/check-carry-config");

/**
 * Readiness item 28 (29 Nov 2026): check-carry-config.js passes on a
 * production network only if the operator types, for that run, that the
 * timelock watcher runs on an always-on server.
 */
describe("check-carry-config.js: always-on watcher confirmation (readiness item 28)", function () {
  let dir;
  beforeEach(function () { dir = fs.mkdtempSync(path.join(os.tmpdir(), "watcher-")); });
  afterEach(function () { fs.rmSync(dir, { recursive: true, force: true }); });
  const envFile = (body) => { const f = path.join(dir, ".env.mainnet"); fs.writeFileSync(f, body); return f; };
  const detail = (r) => r.checks[0].detail;

  it("is not required off production networks", function () {
    for (const network of ["hardhat", "sepolia", "robinhoodTestnet"]) {
      const r = checkWatcherConfirmation({ network, env: {} });
      expect(r.required).to.equal(false);
      expect(r.ok).to.equal(true);
    }
  });

  it("fails on every production network until it is typed, and says how to type it", function () {
    for (const network of ["mainnet", "robinhoodMainnet", "arbitrum"]) {
      const r = checkWatcherConfirmation({ network, env: {} });
      expect(r.required).to.equal(true);
      expect(r.ok).to.equal(false);
      expect(detail(r)).to.contain(`$env:CONFIRM_WATCHER="${WATCHER_PHRASE}"`).and.contain("item 28");
    }
  });

  it("refuses anything but the exact phrase: yes, lower case, extra spaces", function () {
    for (const typed of ["yes", "y", WATCHER_PHRASE.toLowerCase(), ` ${WATCHER_PHRASE}`, "WATCHER ALWAYS ON CONFIRMED"]) {
      const r = checkWatcherConfirmation({ network: "mainnet", env: { CONFIRM_WATCHER: typed } });
      expect(r.ok, typed).to.equal(false);
      expect(detail(r)).to.contain("must be exactly");
    }
  });

  it("passes with the exact phrase, and says it is the operator's word", function () {
    const r = checkWatcherConfirmation({ network: "mainnet", env: { CONFIRM_WATCHER: WATCHER_PHRASE }, envFile: envFile("MAINNET_RPC_URL=x\n") });
    expect(r.ok).to.equal(true);
    expect(detail(r)).to.contain("operator's word");
    const lines = [];
    report(r, (l) => lines.push(l));
    expect(lines.join("\n")).to.contain("PASS  W1").and.contain("All checks pass.");
  });

  it("refuses a confirmation stored in the environment file, even when the typed one is right", function () {
    const r = checkWatcherConfirmation({
      network: "mainnet",
      env: { CONFIRM_WATCHER: WATCHER_PHRASE },
      envFile: envFile(`CONFIRM_WATCHER=${WATCHER_PHRASE}\n`),
    });
    expect(r.ok).to.equal(false);
    expect(detail(r)).to.contain("is stored in .env.mainnet");
  });
});
