import assert from "node:assert/strict";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { rolimonsFeed } from "./data.mjs";
import { createRoxolServer } from "./server.mjs";

const bia = "398674411";
const aura = "15381472359";
const silverthorn = "9255011";
const headphones = "16477149823";
const pinstripe = "14463095";
const verdant = "13241836994";
const hp = "10159610478";
const buxeration = "87983592197138";
const artTie = "51353061";
const gainItem = "90010";
const gainOwner = "90011";
const trader = "8438856968";
const owfang = "2614289659";
const kegt = "1506222980";
const qwe = "6229750803";
const xevo = "654096095";
const channel = "535250426061258753";
const postId = "1578173132379005088";
const proofUrl = `https://cdn.discordapp.com/attachments/${channel}/1578173132379005089/fixture.png`;
const pixel = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aK1sAAAAASUVORK5CYII=", "base64");

// Reported Value, demand, and known UAIDs. Unreported RAP and the extra owner are synthetic.
const itemRow = (name, acronym, rap, value, demand) => [name, acronym, rap, value, value > 0 ? value : rap, demand, 2, -1, -1];
const items = {
  [bia]: itemRow("Black Iron Antlers", "BIA", 13259, 14000, 3),
  [aura]: itemRow("Solar System Aura", "", 663, -1, -1),
  [silverthorn]: itemRow("Silverthorn Antlers", "STA", 7400, 8000, 4),
  [headphones]: itemRow("Gold Clockwork Headphones", "GCWHP", 5372, 6000, 4),
  [pinstripe]: itemRow("Pinstripe Fedora", "", 9550, 10000, 4),
  [verdant]: itemRow("Verdant Crown", "", 3529, 4000, 4),
  [hp]: itemRow("8-Bit HP Bar", "HP", 11500, 12000, 4),
  [buxeration]: itemRow("Lord of the Buxeration", "", 4600, 5000, 4),
  [artTie]: itemRow("Art Tie", "", 3671, -1, -1),
  [gainItem]: itemRow("Fixture Profit Candidate", "", 14800, 16000, 4),
};
const inventories = {
  [trader]: { [bia]: ["11193381151"], [aura]: ["90001"] },
  [owfang]: { [silverthorn]: ["18654609664"], [headphones]: ["232349085870"] },
  [kegt]: { [pinstripe]: ["406110689957"], [verdant]: ["174316559482"] },
  [qwe]: { [hp]: ["160158772021"] },
  [gainOwner]: { [gainItem]: ["90012"] },
};

test("baseline the Morteamori inventory-first fallback through MCP", async (t) => {
  const realNow = Date.now;
  let clockOffset = 0;
  t.mock.method(Date, "now", () => realNow() + clockOffset);
  const now = Math.floor(Date.now() / 1000);
  const requests = [];
  let feedUnavailable = false;
  const originalFetch = globalThis.fetch;
  t.mock.method(globalThis, "fetch", (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.hostname === "127.0.0.1") return originalFetch(input, init);
    requests.push(url.hostname);
    if (url.href === rolimonsFeed) return feedUnavailable ? new Response(null, { status: 503 }) :
      Response.json({ success: true, assets: items, bundles: {} });
    if (url.pathname.endsWith("/playersearch")) {
      return Response.json({ success: true, players: [[trader, "Morteamori"]] });
    }
    if (url.pathname.includes("/playerassets/")) {
      const userId = url.pathname.split("/").at(-1);
      if (userId === xevo || userId === owfang && clockOffset) return new Response(null, { status: 403 });
      return Response.json({ success: true, playerId: userId, playerAssets: inventories[userId] ?? {},
        playerPrivacyEnabled: false, playerTerminated: false, holds: [] });
    }
    if (url.pathname.endsWith("/getrecentads")) {
      return Response.json({ success: true, trade_ads: [
        [106143244, now - 60, owfang, "owfang", { items: [silverthorn, headphones] }, { tags: [5] }],
        [106142923, now - 180, xevo, "xevokr", { items: [headphones, buxeration, artTie] }, { items: [bia] }],
        [106143217, now - 120, qwe, "qwepeejay987", { items: [hp] }, { tags: [6] }],
      ] });
    }
    if (url.hostname === "routility.io" && url.pathname === "/api/ads/") {
      const offering = [hp, "10159617728", pinstripe, "10159622004"].map((asset_id) => ({ asset_id }));
      const offer = url.searchParams.get("offer_items");
      const ads = url.searchParams.has("want_items") || offer && !offering.some(({ asset_id }) => asset_id === offer) ? [] : [
        { id: "fixture-kegt", created_at: now - 6 * 3600, roblox_id: kegt, roblox_username: "kegt86",
          offering, offering_robux: 0, looking_for: [{ type: "tag", tag: "any" }], looking_robux: 0 },
      ];
      return Response.json({ page: 0, total: ads.length, ads });
    }
    if (url.pathname.includes("/item-uaids/")) {
      const assetId = url.pathname.split("/").at(-1);
      const owners = [silverthorn, pinstripe, hp].includes(assetId) ? [{ owner_id: "90002", uaid: "90003" }] : [];
      if (assetId === pinstripe) owners.push({ owner_id: kegt, uaid: inventories[kegt][pinstripe][0] });
      if (assetId === hp) owners.push({ owner_id: qwe, uaid: inventories[qwe][hp][0] });
      if (assetId === gainItem) owners.push({ owner_id: gainOwner, uaid: inventories[gainOwner][gainItem][0] });
      const limit = Number(url.searchParams.get("limit"));
      return Response.json({ asset_id: assetId, page: 0, limit, total: owners.length, hasMore: false, uaids: owners });
    }
    if (url.href === proofUrl) return new Response(pixel);
    if (url.hostname === "discord.com") {
      const channelId = url.searchParams.get("channel_id");
      const term = url.searchParams.get("content");
      if (channelId !== channel) return Response.json({ total_results: 0, messages: [] });
      if (!["BIA", "Black Iron Antlers"].includes(term)) {
        return new Response(null, { status: 429, headers: { "Retry-After": "120" } });
      }
      return Response.json({ total_results: 1, messages: [[{
        id: postId, channel_id: channel, hit: true, timestamp: new Date((now - 3600) * 1000).toISOString(),
        content: "BIA fixture caption", attachments: [{ url: proofUrl }],
      }]] });
    }
    // Other public detail lookups have no evidence in the transcript. Count them without making live requests.
    return new Response(null, { status: 503 });
  });

  const server = createRoxolServer({ proofEnv: { ROXOL_DISCORD_TOKEN: "fixture" } });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const client = new Client({ name: "outbound-replay", version: "1.0.0" });
  t.after(async () => {
    await client.close();
    await new Promise((resolve) => server.close(resolve));
  });
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${server.address().port}/mcp`)));

  async function replay() {
    const start = performance.now();
    const requestStart = requests.length;
    const calls = [];
    let proofImagesOpened = 0;
    const call = async (name, args) => {
      calls.push(name);
      const result = await client.callTool({ name, arguments: args });
      assert.equal(result.isError, undefined, JSON.stringify(result.content));
      proofImagesOpened += result.content.filter(({ type }) => type === "image").length;
      return result.structuredContent;
    };
    const source = await call("get_player_inventory", { username: "@Morteamori" });
    assert.equal(source.userId, trader);
    assert.deepEqual(source.assets.map(({ assetId }) => assetId), [bia, aura]);
    const { items: seeds } = await call("search_limiteds", {
      price: { basis: "value", max: 14000 }, demand: ["High", "Amazing"],
    });
    const pricesByAssetId = Object.fromEntries(seeds.map(({ id, value }) => [id, value]));
    const myAssets = source.assets.filter(({ assetId }) => pricesByAssetId[assetId]);
    assert.deepEqual(myAssets.map(({ assetId }) => assetId), [bia]);
    const exactAds = await call("search_trade_ads", { myAssets });
    assert.deepEqual(exactAds.records.map(({ userId }) => userId), [xevo]);
    const broadAds = await call("search_trade_ads", { offeredItems: [pinstripe] });
    assert.ok(broadAds.records.some(({ userId }) => userId === kegt));

    // The existing workflow supplies the receive seeds and exact adds from the reported trial.
    const cases = [[owfang, [silverthorn, headphones]], [kegt, [pinstripe, verdant]], [qwe, [hp]]];
    let discovered = 0;
    let checked = 0;
    const candidates = [];
    for (const [userId, [targetAssetId, ...adds]] of cases) {
      assert.ok([targetAssetId, ...adds].every((id) => seeds.some((seed) => seed.id === id && seed.demand === "Amazing")));
      const discovery = await call("find_outbound_partners", { myUserId: trader, targetAssetId, inventoryLimit: 1 });
      assert.equal(discovery.coverage.uncheckedAccounts > 0, true);
      const [partner] = discovery.partners;
      assert.equal(partner.userId, userId);
      discovered += discovery.coverage.discoveredAccounts;
      checked += discovery.coverage.inventoriesChecked;
      const addAssets = [];
      for (const assetId of adds) {
        const inventory = await call("get_player_inventory", { userId, assetId });
        addAssets.push(...inventory.assets);
      }
      const result = await call("build_outbound_candidates", { myAssets, partnerAssets: [...partner.inventory.assets, ...addAssets],
        pricesByAssetId, targetAssetId, ...(adds.length ? { receiveAssetIds: [targetAssetId, ...adds] } : {}), maxOverpay: 3000 });
      assert.equal(result.candidates.length, 1);
      candidates.push(result.candidates[0]);
    }
    discovered++;
    checked++;
    const unavailable = await call("get_player_inventory", { userId: xevo });
    assert.equal(unavailable.httpStatus, 403);
    assert.equal(unavailable.assets.length, 0);
    assert.deepEqual(candidates.map(({ overpay }) => overpay), [0, 0, 2000]);

    const proofs = await call("get_trade_proofs", { id: bia, kind: "asset" });
    const attachment = proofs.records[0].attachmentLinks[0].attachment;
    assert.equal((await call("get_trade_proof_image", { attachment })).status, "ok");
    const shortlistUaids = new Set();
    for (const { give, receive, overpay } of candidates) {
      const itemBasket = ({ items, robux }) => ({ items: items.map(({ id }) => ({ id })), robux });
      const context = await call("get_trade_context", { give: itemBasket(give), receive: itemBasket(receive), discussionLimit: 0 });
      assert.equal(context.nominalWL.value, 0 - overpay);
      assert.ok(context.sources.some(({ httpStatus }) => httpStatus === 429));
      for (const { uaid } of [...give.items, ...receive.items]) shortlistUaids.add(uaid);
    }
    for (const uaid of shortlistUaids) await call("get_copy_history", { uaid });
    const upstreamByHost = Object.groupBy(requests.slice(requestStart), (host) => host);
    return { calls: calls.length, upstream: requests.length - requestStart,
      byHost: Object.fromEntries(Object.entries(upstreamByHost).sort().map(([host, entries]) => [host, entries.length])),
      proofImagesOpened, elapsedMs: Math.round(performance.now() - start),
      checkedLeads: checked, discoveredLeads: discovered };
  }
  const cold = await replay();
  const warm = await replay();
  t.diagnostic(JSON.stringify({ cold, warm }));
  assert.ok(warm.upstream < cold.upstream);
  assert.deepEqual([cold.proofImagesOpened, warm.proofImagesOpened], [1, 1]);

  const call = async (name, args) => {
    const result = await client.callTool({ name, arguments: args });
    assert.equal(result.isError, undefined, JSON.stringify(result.content));
    return result.structuredContent;
  };
  const discover = (filters) => call("find_outbound_partners", {
    mode: "inventory_first", myUsername: "@Morteamori", maxOverpay: 3000, ...filters,
  });
  const discovery = await discover({ receiveDemand: ["Amazing"] });
  assert.equal(discovery.mode, "inventory_first");
  assert.equal(discovery.myInventory.userId, trader);
  assert.ok(discovery.coverage.ads.snapshotId);
  assert.ok(discovery.coverage.market.ageSeconds >= 0);
  assert.equal(discovery.coverage.inventoriesChecked, 4);
  assert.equal(discovery.coverage.uncheckedAccounts, 0);
  assert.equal(discovery.partners.some(({ userId }) => userId === xevo), false);
  const prior = [[owfang, [silverthorn, headphones], 0], [kegt, [pinstripe, verdant], 0], [qwe, [hp], 2000]];
  for (const [userId, ids, overpay] of prior) {
    const partner = discovery.partners.find((lead) => lead.userId === userId);
    const candidate = partner.candidates[0];
    assert.deepEqual(new Set(candidate.receive.items.map(({ id }) => id)), new Set(ids));
    assert.equal(candidate.overpay, overpay);
    assert.deepEqual(candidate.give.items.map(({ id }) => id), [bia]);
    assert.equal(candidate.direction, ids.length === 1 ? "equal_count" : "downgrade");
    assert.equal(candidate.demandImprovement, ids.length === 1 ? true : null);
  }
  const firstLead = discovery.partners[0];
  assert.equal(firstLead.userId, owfang);
  assert.equal(firstLead.candidates[0].adFits[0].match, "broad");
  assert.equal(firstLead.ads[0].ageSeconds >= 60, true);
  assert.equal(discovery.partners.find(({ userId }) => userId === kegt).ownerLeads[0].assetId, pinstripe);
  const beforeWarmDiscovery = requests.length;
  const repeated = await discover({ receiveDemand: ["Amazing"] });
  assert.equal(repeated.coverage.ads.snapshotId, discovery.coverage.ads.snapshotId);
  assert.equal(requests.length, beforeWarmDiscovery);
  const improvements = await discover({ receiveDemand: ["Amazing"], tradeDirection: "demand_improvement" });
  assert.deepEqual(improvements.partners.filter(({ candidates }) => candidates.length).map(({ userId }) => userId), [qwe]);
  const splits = await discover({ receiveDemand: ["Amazing"], tradeDirection: "downgrade" });
  assert.deepEqual(splits.partners.filter(({ candidates }) => candidates.length).map(({ userId }) => userId), [owfang, kegt]);
  const bounded = await discover({ myUsername: undefined, myUserId: trader, receiveDemand: ["Amazing"], inventoryLimit: 1 });
  assert.equal(bounded.coverage.ownerStopReason, "inventoryLimit");
  assert.ok(bounded.coverage.uncheckedOwnerAssets > 0);
  const conditional = await discover({ minOverpay: -1000 });
  const adOnly = conditional.partners[0];
  assert.equal(adOnly.userId, xevo);
  assert.equal(adOnly.inventory.httpStatus, 403);
  assert.equal(adOnly.availability, "ad_only");
  assert.deepEqual(adOnly.candidates, []);
  const [conditionalBasket] = adOnly.conditionalBaskets;
  assert.deepEqual(conditionalBasket.receive.items, [{ id: headphones }, { id: buxeration }, { id: artTie }]);
  assert.equal(conditionalBasket.adFits[0].match, "exact");
  const traderAds = await call("search_trade_ads", { receiveDemand: ["Amazing"], tradeDirection: "downgrade" });
  assert.deepEqual(traderAds.records.map(({ userId }) => userId), [owfang]);
  assert.deepEqual(traderAds.records[0].traderDirectionTags, ["downgrade"]);

  const profit = await discover({ receiveDemand: ["Amazing"], minOverpay: -3000, maxOverpay: -1 });
  const profitableLeads = profit.partners.filter(({ candidates }) => candidates.length);
  assert.deepEqual(profitableLeads.map(({ userId }) => userId), [gainOwner]);
  const [gain] = profitableLeads[0].candidates;
  assert.equal(gain.overpay, -2000);
  assert.deepEqual(gain.give.items.map(({ id }) => id), [bia]);
  assert.deepEqual(gain.receive.items.map(({ id }) => id), [gainItem]);
  assert.ok(profitableLeads[0].candidates.every(({ overpay }) => overpay < 0));

  const enriched = (userId, args) => call("get_player_inventory", { userId, includeMarket: true, ...args });
  const mine = await enriched(trader);
  const firstPage = await enriched(owfang, { limit: 1 });
  assert.equal(firstPage.market.status, "ok");
  assert.equal(firstPage.assets[0].pricingBasis, "value");
  const { items: seeds } = await call("search_limiteds", { demand: ["High", "Amazing"], sort: "rap",
    includeMarketEvidence: false });
  assert.ok(seeds.some(({ id, demand }) => id === silverthorn && demand === "Amazing"));
  assert.ok(seeds.every(({ id }) => ![aura, artTie].includes(id)));
  assert.equal(mine.market.checkedAt, firstPage.market.checkedAt);

  const basket = {
    myAssets: mine.assets, partnerAssets: [...firstPage.assets, { assetId: artTie, copies: [{ uaid: "90008" }] }],
    pricesByAssetId: { [bia]: 14000, [firstPage.assets[0].assetId]: firstPage.assets[0].value, [artTie]: 3671 },
    receiveAssetIds: [firstPage.assets[0].assetId, artTie], receiveDemand: ["Amazing"], maxOverpay: 5000,
  };
  const build = (args) => call("build_outbound_candidates", { ...basket, ...args });
  const strict = await build();
  assert.deepEqual(strict.demandExcludedAssetIds, [artTie]);
  assert.deepEqual(strict.candidates, []);
  const allowed = await build({ allowRapOnlyAdds: true });
  assert.equal(allowed.candidates.length, 1);
  assert.deepEqual(allowed.candidates[0].rapOnlyAddAssetIds, [artTie]);
  assert.deepEqual((await build({ allowRapOnlyAdds: true, targetAssetId: artTie })).candidates, []);

  // Run the reported late refresh after the measurements so the warm pass can reuse cached inventory.
  clockOffset = 121_000;
  const refresh = await client.callTool({ name: "get_player_inventory", arguments: { userId: owfang } });
  assert.equal(refresh.structuredContent.httpStatus, 403);
  assert.equal(refresh.structuredContent.assets.length, 0);
  const requestsBeforeContinuation = requests.length;
  const nextPage = await call("get_player_inventory", { snapshotId: firstPage.snapshotId, page: 2 });
  assert.equal(nextPage.status, "ok");
  assert.equal(nextPage.checkedAt, firstPage.checkedAt);
  assert.deepEqual(nextPage.market, firstPage.market);
  assert.deepEqual(new Set([firstPage.assets[0].assetId, nextPage.assets[0].assetId]), new Set([silverthorn, headphones]));
  assert.equal(requests.length, requestsBeforeContinuation);

  clockOffset = 310_000;
  assert.equal((await call("get_player_inventory", { snapshotId: firstPage.snapshotId, page: 2 })).status,
    "snapshot_expired");
  feedUnavailable = true;
  const marketFailed = await enriched(trader);
  assert.equal(marketFailed.status, "ok");
  assert.equal(marketFailed.totalCopies, 2);
  assert.equal(marketFailed.market.status, "unavailable");
  assert.equal(marketFailed.market.checkedAt, null);
  assert.deepEqual((await build({ allowRapOnlyAdds: true })).candidates, []);
});
