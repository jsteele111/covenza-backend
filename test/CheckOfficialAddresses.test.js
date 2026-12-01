const { expect } = require("chai");
const { checkAll, report, discoverListUrls, isAllowed } = require("../scripts/check-official-addresses");
const { ETHEREUM_ROUTED, ROBINHOOD_ROUTED } = require("../scripts/deploy-routed");
const { ETHEREUM_PURCHASE_PLAN } = require("../scripts/deploy-purchase-plan");
const { STOCKS } = require("../scripts/survey-robinhood-v4");

/**
 * To-do item 2: scripts/check-official-addresses.js, checked locally with a
 * stand-in for Chainlink's website. The real run downloads Chainlink's lists,
 * which only Jamie's machine can reach.
 */
describe("check-official-addresses.js (production address confirmation)", function () {
  const ETH_LIST = "https://reference-data-directory.vercel.app/feeds-mainnet.json";
  const ARB_LIST = "https://reference-data-directory.vercel.app/feeds-ethereum-mainnet-arbitrum-1.json";
  const RH_LIST = "https://reference-data-directory.vercel.app/feeds-ethereum-mainnet-robinhood-1.json";
  const RH_TESTNET = "https://reference-data-directory.vercel.app/feeds-robinhood-testnet.json";
  const OTHER = "0x00000000000000000000000000000000000000a1";

  const ethEntries = () => [
    { name: "ETH / USD", proxyAddress: ETHEREUM_ROUTED.wethUsdFeed.feed, contractAddress: OTHER, heartbeat: 3600, decimals: 8 },
    { name: "STETH / ETH", proxyAddress: ETHEREUM_ROUTED.pairCheckFeed.feed, contractAddress: "0x00000000000000000000000000000000000000a2", heartbeat: 86400, decimals: 18 },
    // The Purchase Plan's feeds (ETH / USD is the same proxy as above).
    { name: "USDC / USD", proxyAddress: ETHEREUM_PURCHASE_PLAN.loanAsset.feed.feed, contractAddress: "0x00000000000000000000000000000000000000a3", heartbeat: 82800, decimals: 8 },
    { name: "BTC / USD", proxyAddress: ETHEREUM_PURCHASE_PLAN.assets[0].feed.feed, contractAddress: "0x00000000000000000000000000000000000000a4", heartbeat: 3600, decimals: 8 },
  ];
  const rhEntries = () => [
    { name: "USDG / USD", proxyAddress: ROBINHOOD_ROUTED.loanAsset.feed.feed, contractAddress: "0x00000000000000000000000000000000000000c1", heartbeat: 86400, decimals: 8 },
    { name: "ETH / USD", proxyAddress: ROBINHOOD_ROUTED.holdings[0].feed.feed, contractAddress: "0x00000000000000000000000000000000000000c2", heartbeat: 86400, decimals: 8 },
    ...STOCKS.map((s, i) => ({
      name: `Robinhood ${s.ticker} / USD`, proxyAddress: s.feed, contractAddress: `0x00000000000000000000000000000000000000b${i}`, heartbeat: 86400,
      docs: { assetName: s.ticker, underlyingTokenAddress: s.token },
    })),
  ];

  /** A stand-in for the web: url -> body (string or object), or a status number. */
  function web(routes) {
    const asked = [];
    const fetchImpl = async (url) => {
      asked.push(url);
      const r = routes[url];
      if (r === undefined || typeof r === "number") return { ok: false, status: r || 404, text: async () => "" };
      return { ok: true, status: 200, text: async () => (typeof r === "string" ? r : JSON.stringify(r)) };
    };
    return { fetchImpl, asked };
  }
  const page = (...urls) => `<html><script>${urls.map((u) => `fetch("${u}")`).join(";")}</script></html>`;
  const ETH_PAGE = "https://docs.chain.link/data-feeds/price-feeds/addresses?network=ethereum&page=1";
  const RH_PAGE = "https://docs.chain.link/data-feeds/price-feeds/addresses?network=robinhood&page=1";

  const run = (routes, env = {}, readFile) => {
    const w = web(routes);
    return checkAll({ fetchImpl: w.fetchImpl, env, ...(readFile ? { readFile } : {}) }).then((r) => ({ r, asked: w.asked }));
  };
  const status = (r, label) => r.results.find((x) => x.label.startsWith(label));
  const quiet = () => {};

  it("passes every address when Chainlink's lists hold them, finding the Robinhood list from its docs page", async function () {
    const { r } = await run({
      [ETH_PAGE]: page(ETH_LIST, ARB_LIST),
      [RH_PAGE]: page(RH_LIST, RH_TESTNET),
      [ETH_LIST]: ethEntries(),
      [RH_LIST]: rhEntries(),
    });
    expect(r.results.map((x) => x.status)).to.deep.equal(Array(17).fill("PASS"));
    expect(r.loaded.ethereum.sources).to.deep.equal([ETH_LIST]);
    expect(r.loaded.robinhood.sources).to.deep.equal([RH_LIST]);
    expect(status(r, "ETH / USD").detail).to.contain("heartbeat 3600s, our limit 7200s");
    expect(r.consistency.every((x) => x.status === "PASS")).to.equal(true);
    expect(status(r, "USDG / USD").detail).to.contain("heartbeat 86400s, our limit 90000s");
    expect(report(r, quiet)).to.deep.equal({ pass: 37, fail: 0, unconfirmed: 0 });
  });

  it("never accepts another network's list: an address only on Arbitrum's list fails for Ethereum", async function () {
    const { r, asked } = await run({
      [ETH_PAGE]: page(ARB_LIST, RH_TESTNET),
      [ETH_LIST]: [ethEntries()[1]],
      [ARB_LIST]: ethEntries(),
      [RH_TESTNET]: rhEntries(),
    });
    expect(asked).to.not.include(ARB_LIST);
    expect(asked).to.not.include(RH_TESTNET);
    expect(status(r, "ETH / USD").status).to.equal("FAIL");
    expect(status(r, "ETH / USD").detail).to.contain("not in Chainlink's Ethereum mainnet list");
    expect(status(r, "STETH / ETH").status).to.equal("PASS");
  });

  it("fails an aggregator address used where the proxy belongs", async function () {
    const e = ethEntries();
    e[0].proxyAddress = OTHER;
    e[0].contractAddress = ETHEREUM_ROUTED.wethUsdFeed.feed;
    const { r } = await run({ [ETH_LIST]: e, [RH_LIST]: rhEntries() });
    const x = status(r, "ETH / USD");
    expect(x.status).to.equal("FAIL");
    expect(x.detail).to.contain("aggregator").and.contain(OTHER);
  });

  it("fails when Chainlink's name for the address is not the feed we expect", async function () {
    const e = ethEntries();
    e[0].name = "BTC / USD";
    const r1 = (await run({ [ETH_LIST]: e, [RH_LIST]: rhEntries() })).r;
    expect(status(r1, "ETH / USD").status).to.equal("FAIL");
    expect(status(r1, "ETH / USD").detail).to.contain('"BTC / USD"');

    const rh = rhEntries();
    rh.find((x) => x.name === "Robinhood NVDA / USD").name = "Robinhood TSLA / USD";
    const r2 = (await run({ [ETH_LIST]: ethEntries(), [RH_LIST]: rh })).r;
    expect(status(r2, "NVDA price feed").status).to.equal("FAIL");
  });

  it("fails a feed marked as shutting down, and an age limit shorter than the heartbeat", async function () {
    const e = ethEntries();
    e[0].docs = { shutdownDate: "Jan 2027" };
    e[1].heartbeat = 172800;
    const { r } = await run({ [ETH_LIST]: e, [RH_LIST]: rhEntries() });
    expect(status(r, "ETH / USD").detail).to.contain("shut down (Jan 2027)");
    expect(status(r, "STETH / ETH").status).to.equal("FAIL");
    expect(status(r, "STETH / ETH").detail).to.contain("shorter than Chainlink's heartbeat");
  });

  it("fails a Stock Token feed that is Chainlink's 24/7 version, which keeps updating while the market is closed", async function () {
    const rh = rhEntries();
    rh.find((e) => e.name === "Robinhood NVDA / USD").name = "Robinhood NVDA (24/7)";
    const { r } = await run({ [ETH_LIST]: ethEntries(), [RH_LIST]: rh });
    expect(status(r, "NVDA price feed").status).to.equal("FAIL");
    expect(status(r, "NVDA price feed").detail).to.contain("24/7");
  });

  it("reports tokens missing from Chainlink's list as UNCONFIRMED, not as passing", async function () {
    const rh = rhEntries().map(({ docs, ...rest }) => rest);
    const { r } = await run({ [ETH_LIST]: ethEntries(), [RH_LIST]: rh });
    expect(status(r, "NVDA price feed").status).to.equal("PASS");
    expect(status(r, "NVDA Stock Token").status).to.equal("UNCONFIRMED");
    expect(report(r, quiet)).to.deep.equal({ pass: 32, fail: 0, unconfirmed: 5 });
  });

  it("when no list can be loaded, everything is UNCONFIRMED and only Chainlink hosts were contacted", async function () {
    const { r, asked } = await run({}, { ETHEREUM_LIST_URL: "https://evil.example/feeds-mainnet.json" });
    expect(r.results.every((x) => x.status === "UNCONFIRMED")).to.equal(true);
    expect(asked.every(isAllowed)).to.equal(true);
    expect(asked).to.not.include("https://evil.example/feeds-mainnet.json");
    expect(r.loaded.ethereum.problems.join("\n")).to.contain("refused, not a Chainlink host");
  });

  it("uses a list you saved yourself, and labels the source as such", async function () {
    const fs = require("fs");
    const readFile = (f) => (f === "saved-eth.json" ? JSON.stringify(ethEntries()) : fs.readFileSync(f, "utf8"));
    const { r } = await run({ [RH_LIST]: rhEntries() }, { ETHEREUM_LIST_FILE: "saved-eth.json" }, readFile);
    expect(status(r, "ETH / USD").status).to.equal("PASS");
    expect(status(r, "ETH / USD").source).to.equal("file you saved: saved-eth.json");
  });

  it("flags our two Robinhood scripts disagreeing on an address", async function () {
    const fs = require("fs");
    const readFile = (f) => f.endsWith("check-robinhood-feeds.js")
      ? fs.readFileSync(f, "utf8").replace(STOCKS[2].feed, OTHER)
      : fs.readFileSync(f, "utf8");
    const { r } = await run({ [ETH_LIST]: ethEntries(), [RH_LIST]: rhEntries() }, {}, readFile);
    const bad = r.consistency.filter((x) => x.status === "FAIL");
    expect(bad.map((x) => x.label)).to.deep.equal(["AMZN feed same in check-robinhood-feeds.js"]);
  });

  it("checks the Purchase Plan's three feeds: USDC / USD, BTC / USD for cbBTC, ETH / USD for WETH", async function () {
    const { r } = await run({ [ETH_LIST]: ethEntries(), [RH_LIST]: rhEntries() });
    const pp = r.results.filter((x) => x.label.startsWith("Purchase Plan:"));
    expect(pp.map((x) => x.label)).to.deep.equal([
      "Purchase Plan: USDC / USD feed for USDC (deploy-purchase-plan.js)",
      "Purchase Plan: BTC / USD feed for cbBTC (deploy-purchase-plan.js)",
      "Purchase Plan: ETH / USD feed for WETH (deploy-purchase-plan.js)",
    ]);
    expect(pp.every((x) => x.status === "PASS")).to.equal(true);
    expect(pp[0].detail).to.contain("heartbeat 82800s, our limit 86400s");

    // Chainlink's cbBTC feed in BTC's place would be caught by name.
    const e = ethEntries();
    e[3].name = "cbBTC / USD";
    const r2 = (await run({ [ETH_LIST]: e, [RH_LIST]: rhEntries() })).r;
    const btc = r2.results.find((x) => x.label.startsWith("Purchase Plan: BTC / USD"));
    expect(btc.status).to.equal("FAIL");
    expect(btc.detail).to.contain('"cbBTC / USD"');
  });

  it("finds list URLs in a page, absolute or relative, and drops other hosts", function () {
    const html = `<a href="/api/feeds-x.json">x</a> fetch('https://reference-data-directory.vercel.app/feeds-mainnet.json') "https://evil.example/feeds-mainnet.json"`;
    expect(discoverListUrls(html, "https://docs.chain.link/data-feeds/price-feeds/addresses")).to.deep.equal([
      "https://docs.chain.link/api/feeds-x.json",
      "https://reference-data-directory.vercel.app/feeds-mainnet.json",
    ]);
    expect(isAllowed("http://docs.chain.link/a.json")).to.equal(false);
    expect(isAllowed("https://docs.chain.link.evil.example/a.json")).to.equal(false);
  });
});
