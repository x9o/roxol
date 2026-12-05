import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, rmdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { tradeProofs } from "./data.mjs";
import { comparableProofGroups, createFaceAliases, createNevosProofClient, loadProofs, proofRobux } from "./proofs.mjs";
import { createDiscordProofClient } from "./discord-proofs.mjs";
import { createCommunityDiscussionClient, getItemCommunityDiscussion } from "./community-discussions.mjs";
import { createScreenshotIndex } from "./proof-screenshots.mjs";
import { createRoxolServer } from "./server.mjs";
import { cacheProofSearch, openProofCache } from "./proof-cache.mjs";
import { comparableOverpay } from "./comparable-overpay.mjs";
import { tradeContextInput } from "./trade-context.mjs";

test("proof searches survive restart and failed refreshes keep usable posts", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "roxol-proof-cache-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  let now = Date.now();
  const clock = () => now;
  const item = { kind: "asset", id: "42" };
  const post = { postId: "1450000000000000000", content: "Original caption", attachments: [] };
  const result = { status: "ok", records: [post], checkedAt: new Date(now).toISOString() };
  let upstream = result;
  let calls = 0;
  const live = async () => { calls++; return upstream; };
  let read = cacheProofSearch(live, await openProofCache(directory, null, clock), { now: clock });
  await Promise.all([read(item), read(item)]);
  assert.equal(calls, 1);

  read = cacheProofSearch(live, await openProofCache(directory, null, clock), { now: clock });
  const cached = await read(item);
  assert.deepEqual(cached.records, [post]);
  assert.deepEqual(cached.cache, { refreshedAt: result.checkedAt, stale: false });
  assert.equal(calls, 1);

  upstream = { status: "unavailable", reason: "rate_limited", httpStatus: 429 };
  now += 3_600_000;
  await read.refreshActive();
  const stale = await read(item);
  assert.equal(stale.cache.stale, true);
  assert.equal(stale.cache.refreshError, "rate_limited");
  assert.deepEqual(stale.records, [post]);
  assert.equal(calls, 2);

  now += 60_000;
  upstream = { ...result, checkedAt: new Date(now).toISOString(), records: [{ ...post, content: "New caption" }] };
  await read.refreshActive();
  assert.deepEqual((await read(item)).records, upstream.records);
  assert.equal(calls, 3);
});

test("the existing MCP endpoint saves text without authentication and later clients can reuse it", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "roxol-proof-review-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const postId = "1450000000000000000";
  const attachment = `discord-attachment:${postId}:1500000000000000001`;
  const referencePost = "1450000000000000001";
  const referenceImage = `discord-attachment:${referencePost}:1500000000000000002`;
  const bytes = Buffer.from("89504e470d0a1a0a", "hex");
  const imageUrl = "https://cdn.discordapp.com/attachments/535250426061258753/1500000000000000001/proof.png";
  const postedAt = new Date().toISOString();
  const readAliases = async () => null;
  let server;
  t.after(() => server?.close());
  async function start(readImage) {
    const readLiveProofs = Object.assign(async () => ({ status: "unavailable" }), { readImage });
    server = createRoxolServer({ publicHost: "roxol.example", readLiveProofs, readAliases,
      proofCache: await openProofCache(directory) });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  }

  async function connect() {
    const client = new Client({ name: "review-fixture", version: "1" });
    const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${server.address().port}/mcp`));
    await client.connect(transport);
    t.after(() => client.close());
    return client;
  }

  let imageReads = 0;
  await start(async (id) => {
    imageReads++;
    if (id === referenceImage) return { mime: "png", bytes, postedAt, itemKeys: ["asset:42"], content: "Reference only" };
    return id === attachment ? { mime: "png", bytes, imageUrl, postedAt } : null;
  });
  const reviewer = await connect();
  const tool = "record_reviewed_proof";
  const reviewTool = (await reviewer.listTools()).tools.find(({ name }) => name === tool);
  assert.ok(reviewTool);
  assert.equal(reviewTool.annotations.readOnlyHint, false);
  for (const field of ["baskets", "robux"]) {
    const schema = reviewTool.inputSchema.properties[field];
    assert.equal(schema.type, "array");
    assert.equal(schema.minItems, 2);
    assert.equal(schema.maxItems, 2);
    assert.ok(schema.items && typeof schema.items === "object" && !Array.isArray(schema.items));
    assert.equal(schema.prefixItems, undefined);
  }
  const args = { attachment, completed: true, completedAtReported: null,
    baskets: [[{ id: "42", quantity: 1 }], [{ id: "99", quantity: 1 }]], robux: [0, 50], robuxBasis: "offered" };
  const submit = (client) => client.callTool({ name: tool, arguments: args });
  assert.equal((await submit(reviewer)).structuredContent.status, "image_not_opened");
  assert.equal((await reviewer.callTool({ name: "get_trade_proof_image", arguments: { attachment } })).isError, undefined);
  const results = await Promise.all([submit(reviewer), submit(reviewer)]);
  assert.deepEqual(results.map(({ structuredContent }) => structuredContent.status).sort(), ["already_reviewed", "saved"]);
  assert.equal(imageReads, 1);
  const opened = await reviewer.callTool({ name: "get_trade_proof_image", arguments: { attachment: referenceImage } });
  assert.equal(opened.content[0].type, "image");
  const submitted = await reviewer.callTool({ name: tool, arguments: {
    attachment: referenceImage, completed: null, notes: "Reference only",
  } });
  assert.equal(submitted.structuredContent.status, "transcript_saved");
  assert.equal(imageReads, 2);
  await reviewer.close();
  await new Promise((resolve) => server.close(resolve));

  await start(async () => { throw new Error("Saved proof should not need the upstream image"); });
  const reader = await connect();
  // Both sides of the proof are indexed. Use the proof context merge without live market pricing.
  const stored = await openProofCache(directory);
  for (const id of ["42", "99"]) {
    const item = { kind: "asset", id };
    const data = await tradeProofs(stored.proofs, item, { page: 1, limit: 10 }, async () => ({ status: "unavailable" }));
    assert.equal(data.records[0].postId, postId);
    assert.equal(data.records[0].completedAtReported, null);
    assert.equal(data.records[0].postedAt, postedAt);
    assert.deepEqual(data.records[0].afterFees.netRobux, [35, -50]);
  }
  const image = await reader.callTool({ name: "get_trade_proof_image", arguments: { attachment } });
  assert.deepEqual(image.structuredContent.transcript.robux, [0, 50]);
  const reference = await reader.callTool({ name: "get_trade_proof_image", arguments: { attachment: referenceImage } });
  assert.equal(reference.structuredContent.transcript.notes, "Reference only");
  assert.equal(reference.content[0].type, "text");
  const search = cacheProofSearch(async () => ({ status: "unavailable" }), stored);
  const lookup = await tradeProofs(stored.proofs, { kind: "asset", id: "42" }, { page: 1, limit: 10 }, search);
  assert.equal(lookup.records.find(({ postId }) => postId === referencePost).transcripts[0].notes, "Reference only");
  assert.ok(!stored.proofs.byItem.get("asset:42").some(({ postId }) => postId === referencePost));
  assert.deepEqual(await readdir(path.join(directory, "images")), []);
  assert.equal(JSON.parse(await readFile(path.join(directory, "reviews", `${postId}.json`), "utf8")).image, undefined);

  const proofRecords = new Map([[postId, stored.proofs.byItem.get("asset:42")[0]]]);
  const side = (id) => ({ robux: 0, items: [{ item: `asset:${id}`, quantity: 1 }] });
  const checkedAt = Date.now();
  const feed = new Map([["asset:42", { value: 1000, checkedAt }], ["asset:99", { value: 1200, checkedAt }]]);
  const input = { given: side("42"), received: side("99"), proofRecords, feed,
    readHistory: async () => { throw new Error("Proof without a completion date should not fetch dated prices"); } };
  const before = await comparableOverpay(input);
  feed.set("asset:99", { value: 1400, checkedAt });
  const repriced = await comparableOverpay(input);
  assert.equal(before.median, 235);
  assert.equal(repriced.median, 435);
  assert.equal(repriced.samples[0].dateBasis, "discord_post");
  assert.equal(repriced.historicalOverpay.sampleSize, 0);
});

test("MCP discovers tools and returns source data, cache hits, and proof coverage", async (t) => {
  const assetId = "439945661";
  const biaId = "398674411";
  const biaName = "Black Iron Antlers";
  const fedoraId = "1029025";
  const fedoraName = "The Classic ROBLOX Fedora";
  const iceValkId = "4390891467";
  const biaPostIds = Array.from({ length: 31 }, (_, index) => String(1450000000000000000n + BigInt(index)));
  const uaid = "9007199254740993";
  const collectibleInstanceId = "c90b0e8f-45ce-4cb9-9a4c-9f68cce9b3f9";
  const reportedInstanceId = "c90b0e8f-45ce-4cb9-9a4c-9f68cce9b501";
  const instanceWithoutUaid = "c90b0e8f-45ce-4cb9-9a4c-9f68cce9b506";
  const bundleCollectibleId = "5cd2e1f8-8919-4e64-97d3-0f26093ab9a6";
  const biaCollectibleId = "0b8b736f-cf2e-45df-862b-0d6a6a6696ea";
  const resellerRow = (index, price) => ({
    collectibleItemInstanceId: `00000000-0000-0000-0000-${String(index).padStart(12, "0")}`,
    seller: { name: "ignored" }, price,
  });
  const resellerCursor = "page +/2";
  const proofToken = "fixture-token";
  const postId = "1450000000000000000";
  const link = `https://discord.com/channels/415246288779608064/535250426061258753/${postId}`;
  const channelId = "535250426061258753";
  const valueContributionsChannel = ["415246288779608064", "635582796219547698"];
  const valueDiscussionChannel = ["415246288779608064", "495823320596480020"];
  const discussionChannels = [valueDiscussionChannel, valueContributionsChannel];
  const discussionId = "1460000000000000000";
  const aliasDiscussionId = "1460000000000000001";
  const oldDiscussionId = "1460000000000000002";
  const fedoraDiscussionId = "1460000000000000003";
  const newerId = "1450000001000000000";
  const pricedPostId = "1450000002000000000";
  const imageId = "1500000000000000001";
  const partialId = "1500000000000000002";
  const unavailableId = "1500000000000000003";
  const reference = (post, image) => `discord-attachment:${post}:${image}`;
  const cdnUrl = (image) => `https://cdn.discordapp.com/attachments/${channelId}/${image}/proof.png?ex=mock`;
  const attachment = reference(postId, imageId);
  const partialAttachment = reference(newerId, partialId);
  const unavailableAttachment = reference(newerId, unavailableId);
  const tradeCaption = "SKOTN / Other Limited\nTrade screenshot";
  const indexDirectory = await mkdtemp(path.join(tmpdir(), "roxol-screenshot-index-"));
  const repostFile = path.join(indexDirectory, `${newerId}-discord-${partialId}.json`);
  const separateFile = path.join(indexDirectory, `${newerId}-discord-${unavailableId}.json`);
  t.after(async () => {
    await rm(path.join(indexDirectory, `${postId}-discord-${imageId}.json`), { force: true });
    await rm(path.join(indexDirectory, `${postId}-123456.json`), { force: true });
    await rm(repostFile, { force: true });
    await rm(separateFile, { force: true });
    await rmdir(indexDirectory);
  });
  const file = path.join(await mkdtemp(path.join(tmpdir(), "roxol-mcp-")), "pilot.json");
  t.after(() => rm(file).then(() => rmdir(path.dirname(file))));
  const changedRecently = Math.floor(Date.now() / 1000) - 3600;
  const entry = {
    id: postId, link, date: new Date(Date.now() - 86_400_000).toISOString().slice(0, 10),
    participants: ["Sender", "Receiver"],
    baskets: [[{ kind: "asset", id: assetId, quantity: 2 }], [{ kind: "asset", id: "9", quantity: 1 }]],
    robux: [0, null], hashes: ["f".repeat(64)],
  };
  await writeFile(file, JSON.stringify({ pricedTrades: [{ ...entry, link: "https://example.com/private" }] }));
  await assert.rejects(loadProofs(file), /Invalid reviewed public proof/);
  await writeFile(file, JSON.stringify({ pricedTrades: [
    { ...entry, date: new Date(Date.now() - 2 * 86_400_000).toISOString().slice(0, 10), robux: [10, null] },
    entry, { id: "skip", status: "conflict" }, {
      ...entry, id: pricedPostId, link: `https://discord.com/channels/415246288779608064/535250426061258753/${pricedPostId}`,
      date: new Date(Date.now() - 2 * 86_400_000).toISOString(),
      baskets: [[{ kind: "asset", id: fedoraId, quantity: 2 }], [{ kind: "asset", id: iceValkId, quantity: 1 }]],
      robux: [100, 200], robuxBasis: "offered", hashes: ["e".repeat(64)],
    },
  ] }));
  const proofs = await loadProofs(file);
  assert.equal(proofs.records.length, 3);
  assert.equal("participants" in proofs.records[0], false);

  const originalFetch = globalThis.fetch;
  const urls = [];
  let discordFailure = null;
  const now = Math.floor(Date.now() / 1000);
  const observedSwap = (id, index, observedAt = now - 100) => ({
    kind: "trade", trade_id: `swap-${index}`, ts: observedAt, inferred: index === 52,
    side_a_items: [{ asset_id: id, quantity: 2 }], side_b_items: [{ asset_id: "9" }],
  });
  const utcDay = (daysAgo) => (Math.floor(now / 86400) - daysAgo) * 86400;
  const trackedSales = (rows) => new Response(`var item_sales = ${JSON.stringify({
    timestamp_list: rows.map(([daysAgo, , , offset = 1]) => utcDay(daysAgo) + offset),
    sale_price_list: rows.map(([, price]) => price),
    sale_rap_list: rows.map(([, , rap]) => rap),
  })};`);
  t.mock.method(globalThis, "fetch", (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.hostname === "127.0.0.1") return originalFetch(input, init);
    urls.push(url.href);
    if (url.hostname === "cdn.discordapp.com") {
      assert.equal(init.headers, undefined);
      assert.equal(init.credentials, "omit");
      if (url.href === cdnUrl(imageId) || url.href === cdnUrl(partialId)) {
        return new Response(Buffer.from("89504e470d0a1a0a", "hex"));
      }
      assert.equal(url.href, cdnUrl(unavailableId));
      return Response.json({ ok: true });
    }
    if (url.hostname === "discord.com") {
      const historySource = discussionChannels.find(([, id]) => url.pathname === `/api/v9/channels/${id}/messages`);
      if (historySource) {
        assert.equal(init.headers.Authorization, proofToken);
        assert.equal(init.redirect, "error");
        assert.equal(url.searchParams.get("limit"), "7");
        return Response.json([{ id: url.searchParams.get("around"), channel_id: historySource[1], author: { id: "author" } }]);
      }
      const term = url.searchParams.get("content");
      const offset = Number(url.searchParams.get("offset"));
      const requestedChannel = url.searchParams.get("channel_id");
      const discussionSource = discussionChannels.find(([, id]) => id === requestedChannel);
      if (discussionSource) {
        const [guildId, channel_id] = discussionSource;
        assert.equal(url.pathname, `/api/v9/guilds/${guildId}/messages/search`);
        assert.equal(init.headers.Authorization, proofToken);
        assert.equal(init.redirect, "error");
        if (term === "fixture quota") {
          const messages = Array.from({ length: 41 }, (_, index) => [{
            id: String(1462000000000000000n + BigInt(index)), channel_id, hit: true, content: "Discussing the fixture quota.",
            timestamp: new Date((now - 3600 - index * 120) * 1000).toISOString(),
          }]);
          return Response.json({ total_results: messages.length, messages: messages.slice(offset, offset + 25) });
        }
        assert.equal(offset, 0);
        if (term === "OP" || term === "floor + ask") {
          const contents = term === "OP" ? ["BIA went for 2k (op).", "Shop prices only.", "SKOTN got OP."] :
            ["The FLOOR + ASK changed.", "The floor x ask changed."];
          const messages = contents.map((content, index) => [{
            id: String(1461000000000000000n + BigInt(index)), channel_id, hit: true, content,
            timestamp: new Date((now - 3600 - index * 120) * 1000).toISOString(),
          }]);
          return Response.json({ total_results: messages.length, messages });
        }
        if (discussionSource === valueContributionsChannel && term === "BIA") return new Response(null, { status: 403 });
        if (term === "CF") {
          return Response.json({ total_results: 1, messages: [[{
            id: fedoraDiscussionId, channel_id, hit: true, content: "CF has demand.",
            timestamp: new Date((now - 3600) * 1000).toISOString(),
          }]] });
        }
        if (discussionSource === valueDiscussionChannel && term === "Black Iron") {
          const messages = [
            [{ id: aliasDiscussionId, channel_id, hit: true, content: "Black Iron has demand.",
              timestamp: new Date((now - 43_200) * 1000).toISOString() }],
            [{ id: oldDiscussionId, channel_id, hit: true, content: "Black Iron sold yesterday.",
              timestamp: new Date((now - 864_000) * 1000).toISOString() }],
          ];
          return Response.json({ total_results: messages.length, messages });
        }
        const messages = discussionSource === valueDiscussionChannel && ["BIA", biaName, "Black Antlers", "SKOTN"].includes(term)
          ? [
            [{ id: discussionId, channel_id, hit: true, content: "BIA and SKOTN came up in the Black Antlers price discussion.",
              timestamp: new Date((now - 3600) * 1000).toISOString() }],
            [{ id: newerId, channel_id, hit: true, content: "BIASED results and SKOTNY" }],
            [{ id: postId, channel_id: channelId, hit: true, content: "BIA in a different channel" }],
          ] : [];
        return Response.json({ total_results: messages.length, messages });
      }
      assert.equal(url.pathname, "/api/v9/guilds/415246288779608064/messages/search");
      assert.equal(url.searchParams.get("channel_id"), channelId);
      assert.equal(init.headers.Authorization, proofToken);
      assert.equal(init.redirect, "error");
      const result = (rows, count = rows.length) => Response.json({ total_results: count,
        messages: rows.map((row) => [{ channel_id: channelId, hit: true, ...row }]) });
      if (["BIA", biaName].includes(term)) {
        const ids = (term === "BIA" ? biaPostIds.toReversed() : biaPostIds.slice(0, 2)).map((id) => ({ id, content: "BIA" }));
        return result(ids.slice(offset, offset + 25), ids.length);
      }
      if (discordFailure === "timeout") throw new DOMException("Timed out", "TimeoutError");
      if (discordFailure === "network") throw new TypeError("Fetch failed");
      if (discordFailure === "403") return Response.json({ error: proofToken }, { status: 403 });
      if (discordFailure === "429") return new Response(null, { status: 429, headers: { "Retry-After": "120" } });
      if (discordFailure === "invalid") return Response.json({ unexpected: true });
      if (discordFailure === "empty" || ["OL", "Fixture Face"].includes(term)) return result([]);
      assert.ok(["SKOTN", "Silver King of the Night", "Other Limited"].includes(term), term);
      return result([
        { id: postId, content: tradeCaption, attachments: [{ url: cdnUrl(imageId) }, { url: "https://example.com/offsite" }] },
        { id: newerId, timestamp: "2026-11-22T01:00:00.000Z", content: tradeCaption,
          attachments: [{ url: cdnUrl(partialId) }, { url: cdnUrl(unavailableId) }] },
      ]);
    }
    assert.equal(init.credentials, "omit");
    if (url.origin === "https://routility.io" && url.pathname === "/api/ads/") {
      const page = Number(url.searchParams.get("page"));
      const offered = url.searchParams.get("offer_items");
      const requested = url.searchParams.get("want_items");
      const direction = url.searchParams.get("want_tags");
      assert.equal(url.searchParams.has("offer_vmin"), false);
      if (direction === "downgrade") return new Response(null, { status: 503 });
      if (offered === "27") {
        const ad = {
          id: "discovery", created_at: now - 25, roblox_id: "11", roblox_username: "BothSources",
          offering: [{ asset_id: "27" }], looking_for: [
            { asset_id: "25" }, { asset_id: "25" }, { type: "tag", tag: "upgrade" },
          ], offering_robux: 0, looking_robux: 0,
        };
        return Response.json({ page, total: 2, ads: [ad, { ...ad, id: "no-account", roblox_id: null }] });
      }
      if (offered === "999") return new Response(null, { status: 429 });
      const sample = {
        id: "5", created_at: now - 20, roblox_id: "99", roblox_username: "RoUtilityTrader",
        offering: [{ asset_id: offered === "8765" ? "8765" : biaId, name: "Fixture" },
          { asset_id: "robux-1", robux: 200 }],
        looking_for: [{ asset_id: "9" }, { asset_id: "value-1", value: 44000 }, { type: "tag", tag: "upgrade" }],
        offering_robux: 200, looking_robux: 0, offering_value: 1,
      };
      if (offered === "8765") return Response.json({ page, total: 10_000, ads: [{ ...sample, roblox_id: null }] });
      if (offered === "8767") {
        if (page > 0) throw new DOMException("Fixture page request timed out", "TimeoutError");
        return Response.json({ page, total: 25, ads: [{ ...sample, offering: [{ asset_id: "8767" }] }] });
      }
      if (offered === "8766") {
        const ads = [
          { ...sample, id: "repeated", looking_for: [{ asset_id: "9" }, { asset_id: "9" }] },
          { ...sample, id: "mixed", looking_for: [{ asset_id: "9" }, { asset_id: "25" }] },
        ].map((ad) => ({ ...ad, offering: [{ asset_id: "8766" }] }));
        return Response.json({ page, total: ads.length, ads });
      }
      if (offered && offered !== biaId || requested && requested !== "9") return Response.json({ page, total: 0, ads: [] });
      if (!offered && !requested && direction === "upgrade") {
        const last = { ...sample, id: "older", created_at: now - 150 };
        return Response.json({ page, total: 25, ads: page === 0 ? [sample] : [last] });
      }
      return Response.json({ page, total: 1, ads: [sample] });
    }
    if (url.pathname === "/tradeads/v1/getrecentads") {
      return Response.json({ success: true, trade_ads: [
        [4, now - 30, 42, "FixtureTrader", { items: [Number(biaId), Number(biaId)], robux: 100 },
          { items: [9], tags: [5] }],
        [5, now - 30, 43, "TagTrader", { items: [Number(assetId)] }, { tags: [5, 6] }],
        [3, now - 40, 44, "UnknownItemTrader", { items: [123] }, { items: [9], tags: [6] }],
        [2, now - 120, 45, "OlderTrader", { items: [Number(biaId)] }, { items: [9], tags: [5] }],
        [7, now - 20, 2, "Legacy Player", { items: [27] }, { items: [9] }],
        [8, now - 50, 16, "AdOnly", { items: [27] }, { items: [9], robux: 10 }],
        [9, now - 604_900, 17, "ExpiredLead", { items: [27] }, { items: [9] }],
        [10, now - 10, 1, "FixtureTrader", { items: [27] }, { items: [9] }],
        [1, now, 46, "Malformed", { items: [null] }, { tags: [5] }],
      ] });
    }
    if (url.pathname === "/items/v1/faceassetbundlemap") {
      return Response.json({ face_asset_bundle_map: { "44444": 12345 } });
    }
    if (url.hostname === "routility.io" && url.pathname.startsWith("/api/public/item-uaids/")) {
      assert.equal(init.credentials, "omit");
      assert.equal(url.searchParams.get("filter"), "all");
      assert.equal(url.searchParams.get("sort"), "since");
      assert.equal(url.searchParams.get("dir"), "desc");
      const id = url.pathname.split("/").at(-1);
      const page = Number(url.searchParams.get("page"));
      const limit = Number(url.searchParams.get("limit"));
      const base = { asset_id: id, page, limit, total: 7, known: 4, unknown: 3, indexed_at: now };
      const tracked = { [assetId]: 1000, [biaId]: 100, [fedoraId]: 10, "71": 1000, "72": 1000, "73": 1000 };
      if (page === 0 && limit === 1 && tracked[id]) return Response.json({
        ...base, total: tracked[id], known: 0, unknown: tracked[id], hasMore: true, uaids: [{ owner_id: null }],
      });
      if (id === "999") return new Response(null, { status: 429, headers: { "Retry-After": "60" } });
      if (id === "998") return Response.json({ ...base, asset_id: fedoraId, uaids: [], hasMore: false });
      if (id === "27") {
        const pages = [
          [{ owner_id: null, uaid: "709" }],
          [{ owner_id: "11", uaid: "711" }, { owner_id: "12", uaid: "712" },
            { owner_id: "13", uaid: "713" }, { owner_id: "1", uaid: "719" }],
          [{ owner_id: "11", uaid: "711" }, { owner_id: "15", uaid: "715", owner_name: "UnknownHold" }],
        ];
        return Response.json({ ...base, uaids: pages[page], hasMore: page < 2 });
      }
      if (id === "44444") return Response.json({ ...base, total: 1, known: 1, unknown: 0, hasMore: false,
        uaids: [{ owner_id: "42", owner_name: "FixtureTrader", uaid: null, ciid: collectibleInstanceId }] });
      if (id !== fedoraId) return Response.json({ ...base, total: 0, known: 0, unknown: 0, uaids: [] });
      const pages = [
        [
          { owner_id: "42", owner_name: "FixtureTrader", uaid, ciid: collectibleInstanceId, serial: 0, ts: now },
          { owner_id: 42, uaid: 503 },
          { owner_id: null, owner_name: "Ignored", uaid: 504 },
        ],
        [{ owner_id: null, uaid: 505 }, { owner_id: null, uaid: 506 }, { owner_id: [], uaid: 507 }],
        [{ owner_id: 43, uaid: 508 }],
      ];
      return Response.json({ ...base, uaids: pages[page] ?? [], hasMore: page < 2 });
    }
    if (url.hostname === "api.rolimons.com" && url.pathname === "/players/v1/playersearch") {
      assert.equal(init.credentials, "omit");
      const username = url.searchParams.get("searchstring");
      if (username === "limitedlookup") return new Response(null, { status: 429 });
      const players = {
        fixturetrader: [[9, "FixtureTrader0"], [1, "FixtureTrader"]],
        "legacy player": [[2, "Legacy Player"]],
        fixture: [[1, "FixtureTrader"]],
        duplicate: [[1, "Duplicate"], [2, "duplicate"]],
        adonly: [[16, "AdOnly"]],
      };
      assert.ok(Object.hasOwn(players, username), `Unexpected username fixture ${username}`);
      return Response.json({ success: true, players: players[username] });
    }
    if (url.hostname === "api.rolimons.com" && url.pathname.startsWith("/players/v1/playerassets/")) {
      assert.equal(init.credentials, "omit");
      const playerId = Number(url.pathname.split("/").at(-1));
      const profile = { success: true, playerId, playerPrivacyEnabled: false, playerTerminated: false };
      if (playerId === 5) return Response.json({ success: false, code: 3 }, { status: 404 });
      if (playerId === 6) return new Response(null, { status: 429 });
      const extras = {
        1: { playerAssets: { 25: [501, "502"], 9: [601] }, holds: ["502"] },
        2: { playerPrivacyEnabled: true, playerAssets: { 25: [501] } },
        3: { playerTerminated: true, playerAssets: {} },
        4: { playerAssets: {}, holds: [] },
        7: { playerAssets: { 25: [501, 501, [502]], 31: null } },
        8: { playerAssets: { 25: [501, 502] }, holds: [501, null] },
        9: { playerId: 1, playerAssets: { 25: [501] } },
        11: { playerAssets: { 27: [711], 28: [718] }, holds: [] },
        12: { playerAssets: { 27: [712] }, holds: [712] },
        13: { playerAssets: {}, holds: [] },
        15: { playerAssets: { 27: [715] } },
        16: { playerAssets: { 27: [716, 717], 28: [728] }, holds: [] },
      };
      return Response.json({ ...profile, ...extras[playerId] });
    }
    if (url.hostname === "api.rolimons.com") return Response.json({ success: true, assets: {
      [assetId]: ["Silver King of the Night ", "SKOTN", 10000, 12000, 12000, 3, 2, -1, -1, -1],
      [biaId]: [biaName, "BIA", 10000, 12000, 12000, 3, 2, -1, -1],
      [fedoraId]: [fedoraName, "CF", 10000, 12000, 12000, 3, 2, -1, -1],
      [iceValkId]: ["Ice Valkyrie", "IV", 100000, 120000, 120000, 3, 2, -1, -1],
      "71": ["Trade Demand Tie", "", 12000, -1, 12000, -1, -1, -1, -1],
      "72": ["Trade Demand Outage", "", 13000, 13000, 13000, 3, -1, -1, -1],
      "73": ["Trade Demand Idle", "", 13500, 13500, 13500, -1, -1, -1, -1],
      "9": ["Other Limited", "OL", 22000, -1, 22000, 3, 2, -1, -1, -1],
      "10": ["OL", "", 31000, 33000, 33000, 3, 2, -1, -1, -1],
    }, bundles: { "12345": ["Fixture Face", "", 14000, 15000, 15000, 3, 2, -1, -1, -1] } });
    if (url.pathname === "/api/public/items") return Response.json({ items: [
      { id: assetId, name: "Silver King of the Night", rap: 10000, value: 0, copies: 220, premiumCopies: 12, existing: 310 },
      { id: biaId, name: biaName, rap: 9500, value: 8000 },
      { id: fedoraId, name: fedoraName, rap: 9000, value: 12000 },
      { id: iceValkId, name: "Ice Valkyrie", rap: 105000, value: 150000 },
      { id: "71", name: "Trade Demand Tie" },
      { id: "72", name: "Trade Demand Outage" },
      { id: "73", name: "Trade Demand Idle" },
    ] });
    if (url.pathname === "/v1/catalog/items/details") return Response.json({ data: [{
      itemType: "Asset", id: assetId, name: "Silver King of the Night", recentAveragePrice: 10001, isLimited: true,
    }] });
    if (url.pathname.endsWith("/resellers")) {
      assert.equal(url.searchParams.get("limit"), "100");
      const cursor = url.searchParams.get("cursor");
      if (url.pathname.includes(collectibleInstanceId)) {
        if (!cursor) return Response.json({
          data: Array.from({ length: 100 }, (_, index) => resellerRow(index, 11970 + index)).reverse(),
          nextPageCursor: resellerCursor,
        });
        assert.equal(cursor, resellerCursor);
        return Response.json({ data: [resellerRow(0, 11970), resellerRow(100, 9900), resellerRow(101, 10000)],
          nextPageCursor: null });
      }
      if (url.pathname.includes(biaCollectibleId)) return cursor ? new Response(null, { status: 429 })
        : Response.json({ data: [resellerRow(10, 10900)], nextPageCursor: resellerCursor });
      if (url.pathname.includes(bundleCollectibleId)) return Response.json({ data: [], nextPageCursor: null });
      if (url.pathname === "/v1/assets/9/resellers") {
        return Response.json({ data: [{ userAssetId: 123, price: 5000 }], nextPageCursor: null });
      }
      return new Response(null, { status: 401 });
    }
    if (url.pathname.endsWith("/details")) return Response.json({
      CollectibleItemDetails: { CollectibleLowestResalePrice: 12200 },
      ...(url.pathname === `/v2/assets/${assetId}/details` ? { CollectibleItemId: collectibleInstanceId } : {}),
      ...(url.pathname === `/v2/assets/${biaId}/details` ? { CollectibleItemId: biaCollectibleId } : {}),
      ...(url.pathname === "/v1/bundles/12345/details"
        ? { collectibleItemDetail: { collectibleItemId: bundleCollectibleId } } : {}),
    });
    if (url.pathname === `/item/${biaId}`) return new Response(`
      <h6>Available Copies</h6><h5>39,073</h5>
      <h6>Avg Daily Sales</h6><h5>11.70</h5>
      <h2>Ownership</h2>
      <div class="label">Total Copies</div><div><span>72,346</span></div>
      <div>Available Copies</div><div>39,073</div>
      <div>Premium Copies</div><div>8,519</div>
    `);
    if (url.pathname === `/item/${fedoraId}`) return new Response(`
      <h6>Available Copies</h6><h5>0</h5>
      <div>Total Copies</div><div>12,34</div>
    `);
    if (url.pathname === `/item/${iceValkId}`) return new Response("<h6>Avg Daily Sales</h6><h5>1</h5>");
    if (url.pathname === "/item/777" || url.pathname === "/bundle/12345") return new Response(null, { status: 404 });
    if (url.pathname.startsWith("/item/")) return new Response(null, { status: 403 });
    if (url.pathname.startsWith("/item-value-changes/")) {
      if (url.pathname.endsWith(`/${biaId}`)) {
        return new Response(`var value_changes = [[1763769600,"${biaId}",1,1,10000,12000]];`);
      }
      if (url.pathname.endsWith(`/${fedoraId}`)) {
        return new Response(`var value_changes = [[1763769600,"${fedoraId}",1,1,18000,20000],[${changedRecently},"${fedoraId}",1,1,20000,12000]];`);
      }
      if (url.pathname.endsWith(`/${iceValkId}`)) {
        return new Response(`var value_changes = [[1763769600,"${iceValkId}",1,1,45000,50000],[${changedRecently},"${iceValkId}",1,1,50000,120000]];`);
      }
      return new Response(`var value_changes = [[1763769600,"${assetId}",1,1,13000,12000]];`);
    }
    if (url.pathname.startsWith("/itemsales/")) {
      if (url.pathname.endsWith(`/${biaId}`)) return trackedSales([
        [95, 8000, 8000], [20, 8500, 9000], [10, 9000, 9500], [8, 9200, 9500], [6, 9900, 9700],
        [4, 10000, 9800], [1, 10200, 9900],
      ]);
      if (url.pathname.endsWith(`/${fedoraId}`)) return trackedSales([
        [95, 18000, 18000], [75, 20000, 17000], [25, 14000, 14500], [10, 15000, 14500],
        [8, 14000, 13000], [6, 12500, 12000], [4, 10000, 11000], [1, 8000, 10100],
        [1, 10000, 10000, 2], [0, 1000, 10000], [-1, 30000, 10000],
      ]);
      if (url.pathname.endsWith(`/${iceValkId}`)) return trackedSales([
        [4, 110000, 100000], [1, 90000, 100000],
      ]);
      return new Response('var item_sales = {"timestamp_list":[1763769600],"sale_price_list":[12345],"sale_rap_list":[12000]};');
    }
    if (url.pathname.endsWith("/resale-data")) {
      if (url.pathname.includes("/777/")) return new Response(null, { status: 404 });
      const volumes = url.pathname.includes(biaCollectibleId) || url.pathname.includes(`/${biaId}/`)
        ? [[61, 0], [20, 2], [10, 2], [6, 5], [4, 6], [1, 3]]
        : url.pathname.includes(`/${fedoraId}/`) ? [[61, 0], [20, 8], [10, 7], [8, 7], [6, 1], [1, 1], [0, 99]]
        : url.pathname.includes(`/${iceValkId}/`) ? [[61, 0], [1, 2]] : null;
      if (volumes) return Response.json({
        recentAveragePrice: 10000,
        priceDataPoints: [],
        volumeDataPoints: volumes.map(([daysAgo, value]) => ({ date: new Date(utcDay(daysAgo) * 1000).toISOString(), value })),
      });
      const date = "2026-11-21T00:00:00Z";
      const yesterday = "2026-11-20T00:00:00Z";
      const older = "2026-11-19T00:00:00Z";
      return Response.json({ recentAveragePrice: 10100, priceDataPoints: [
        { date, value: 12000 }, { date: yesterday, value: 12100 }, { date: older, value: 11900 },
      ], volumeDataPoints: [{ date, value: 4 }, { date: older, value: 0 }] });
    }
    if (url.pathname.startsWith("/web/item-trades/")) {
      if (url.searchParams.get("range") === "30d") {
        const id = url.pathname.split("/").at(-1);
        const page = Number(url.searchParams.get("page"));
        const limit = Number(url.searchParams.get("limit"));
        const counts = { [assetId]: 54, [biaId]: 3, [fedoraId]: 1, "71": 51, "72": 51 };
        if (id === "72" && page === 2) return new Response(null, { status: 503 });
        const total = counts[id] ?? 0;
        const trades = Array.from({ length: total }, (_, i) => {
          if (id === assetId && i === 50) return observedSwap(id, 0);
          if (id === assetId && i === 51) return observedSwap(id, i, now - 31 * 86400);
          if (id === assetId && i === 53) return observedSwap(id, i, now + 3600);
          return observedSwap(id, i);
        });
        return Response.json({ page, pages: Math.ceil(total / limit), total, per_page: limit,
          trades: trades.slice((page - 1) * limit, page * limit) });
      }
      return Response.json({ page: 1, pages: 1, per_page: 20, total: 1, trades: [{
        kind: "trade", trade_id: "example", inferred: false, ts: 1763769600, user_a_id: "private-field",
        side_a_items: [{ asset_id: assetId, rap: 0, value_then: null, quantity: 2 }],
        side_b_items: [{ asset_id: "9", rap: 12100, value_then: 0 }],
      }] });
    }
    if (url.href === "https://rotility.com/api/ext/stolen") {
      return Response.json({ copies: [
        [501, `asset:${assetId}`, 42, 31, 0],
        [502, `asset:${assetId}`, null, 32, 1],
        [503, "asset:9", null, 33, 0],
        [0, `asset:${assetId}`, 42, 34, 0],
      ] });
    }
    if (url.hostname === "routility.io") {
      if (url.pathname === "/web/uaid/777") return new Response(null, { status: 404 });
      if (url.pathname === "/web/uaid/888") return new Response(null, { status: 429 });
      const copy = {
        uaid, ciid: collectibleInstanceId, item_id: assetId, item_name: "Silver King of the Night", serial: 42,
        current_owner: { ts_sec: 1763769600, player_id: null, player_name: null, is_hidden: true },
        owners: [
          { ts_sec: 1763683200, player_id: "9007199254740995", player_name: "EarlierOwner", _prev: true },
          { ts_sec: 1763769600, player_id: null, player_name: null, avatar: "ignored" },
          { ts_sec: 1763683200, player_id: "9876", player_name: "LaterOwner" },
        ],
        flips: [{ ignored: true }],
      };
      if (url.pathname === `/web/uaid/${uaid}` || url.pathname === `/web/ciiid/${collectibleInstanceId}`) {
        return Response.json(copy);
      }
      if (url.pathname === `/web/ciiid/${instanceWithoutUaid}`) {
        return Response.json({ ...copy, uaid: null, ciid: instanceWithoutUaid });
      }
      const screenedUaid = url.pathname === `/web/ciiid/${reportedInstanceId}` ? "501"
        : url.pathname.match(/^\/web\/uaid\/(50[1-5])$/)?.[1];
      if (screenedUaid) {
        const owners = ["101", "202", "303", "202"].map((player_id, index) => ({
          player_id, ts_sec: 1763769600 + index * 7200,
        }));
        owners.push({ ...owners[2] }, { player_id: "404", ts_sec: owners[2].ts_sec, _prev: true });
        if (screenedUaid === "501") {
          owners.push(...Array.from({ length: 20 }, (_, index) => ({
            player_id: "101", ts_sec: owners[0].ts_sec - (index + 1) * 7200,
          })));
        }
        return Response.json({ ...copy, uaid: screenedUaid, ciid: screenedUaid === "501" ? reportedInstanceId : null,
          current_owner: screenedUaid === "504" ? owners[2] : owners[3],
          owners: ["501", "505"].includes(screenedUaid) ? owners : screenedUaid === "504"
            ? [owners[0], owners[1], { ...owners[1], player_id: "404" }, owners[2]] : [] });
      }
      if (url.pathname === "/web/uaid/999") return Response.json(copy);
    }
    throw new Error(`Unexpected fixture URL ${url.href}`);
  });

  const readAliases = createFaceAliases();
  const readLiveProofs = createDiscordProofClient({ ROXOL_DISCORD_TOKEN: proofToken }, { cacheMs: 0 });
  const saved = {
    postId, postedAt: new Date(Number((BigInt(postId) >> 22n) + 1420070400000n)).toISOString(), attachment, tradeId: "777001", evidenceSha256: "a".repeat(63) + "c",
    baskets: [[
      { name: "Silver King of the Night", id: assetId, kind: "asset", quantity: 2, serial: null, rap: 10000, value: null, displayedPrice: 10000 },
    ], [
      { name: "Fixture Face", id: "12345", kind: "bundle", quantity: 1, serial: null, rap: 14000, value: 15000, displayedPrice: 14000 },
      { name: "OL", id: "10", kind: "asset", quantity: 1, serial: "3", rap: 8000, value: 10000, displayedPrice: 8000 },
    ]],
    payments: [{ amount: 20, basis: "offered" }, { amount: 100, basis: "offered" }],
    itemTotals: [{ rap: null, value: 24000, displayedPrice: 20000 }, { rap: 22000, value: null, displayedPrice: null }],
    aliases: [{ kind: "asset", id: "44444" }],
  };
  await writeFile(path.join(indexDirectory, `${postId}-discord-${imageId}.json`), JSON.stringify(saved));
  const screenshots = await createScreenshotIndex(indexDirectory);
  const readDiscussions = createCommunityDiscussionClient({ ROXOL_DISCORD_TOKEN: proofToken }, {
    requestIntervalMs: 0,
  });
  const server = createRoxolServer({ proofs, readLiveProofs, readAliases, screenshots, readDiscussions }).listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const endpoint = new URL(`http://127.0.0.1:${server.address().port}/mcp`);
  t.after(() => new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve())));
  const client = new Client({ name: "roxol-test", version: "1.0.0" });
  await client.connect(new StreamableHTTPClientTransport(endpoint));
  t.after(() => client.close());
  const { tools } = await client.listTools();
  const outboundTool = "build_outbound_candidates";
  const discoveryTool = "find_outbound_partners";
  assert.equal(tools.length, 17);
  assert.ok(tools.some(({ name }) => name === outboundTool));
  assert.ok(tools.some(({ name }) => name === discoveryTool));
  assert.ok(tools.some(({ name }) => name === "get_item_owners"));
  assert.ok(tools.some(({ name }) => name === "search_trade_ads"));
  assert.ok(tools.some(({ name }) => name === "get_item_profile"));
  const itemDiscussionTool = "get_item_community_discussion";
  assert.ok(tools.some(({ name }) => name === itemDiscussionTool));
  const proofChannelName = "`value-requests` channel in Rolimon's official Discord";
  assert.ok(client.getInstructions().includes(proofChannelName));
  for (const name of ["get_trade_proofs", "get_trade_context", "get_trade_proof_image"]) {
    assert.ok(tools.find((tool) => tool.name === name).description.includes(proofChannelName));
  }
  assert(tools.every(({ annotations }) => annotations.readOnlyHint === true &&
    annotations.destructiveHint === false));
  await readLiveProofs({ id: assetId, kind: "asset" });
  const viewProof = (attachment) => client.callTool({ name: "get_trade_proof_image", arguments: { attachment } });
  const image = await viewProof(attachment);
  assert.deepEqual(image.structuredContent, { attachment, status: "ok", mimeType: "image/png", imageUrl: cdnUrl(imageId) });
  assert.deepEqual(image.content, [{ type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" }]);
  const unavailable = await viewProof(unavailableAttachment);
  assert.equal(unavailable.structuredContent.status, "unavailable");
  assert.equal(unavailable.content[0].type, "text");
  const offsite = "https://example.com/api/proofs/images/123456";
  assert.equal((await viewProof(offsite)).isError, true);
  assert.equal(urls.includes(offsite), false);
  const proofTool = tools.find(({ name }) => name === "get_trade_proofs");
  assert.deepEqual(Object.keys(proofTool.inputSchema.properties).sort(), ["id", "kind", "limit", "page", "query"]);
  const call = async (name, args) => {
    const result = await client.callTool({ name, arguments: args });
    assert.equal(result.isError, undefined);
    if (["get_trade_context", "search_community_discussions", itemDiscussionTool, discoveryTool].includes(name)) {
      assert.deepEqual(result.content, []);
    }
    else assert.deepEqual(JSON.parse(result.content[0].text), result.structuredContent);
    return result.structuredContent;
  };

  const itemOwners = (assetId, options) => call("get_item_owners", { assetId, ...options });
  const visibleOwners = await itemOwners(fedoraId, { limit: 3 });
  assert.equal(visibleOwners.status, "ok");
  assert.equal(visibleOwners.provider, "routility");
  assert.equal(visibleOwners.trackedCopies, 7);
  assert.equal(visibleOwners.copiesWithVisibleOwner, 4);
  assert.equal(visibleOwners.copiesWithoutVisibleOwner, 3);
  assert.equal(visibleOwners.hiddenCopiesOnPage, 1);
  assert.equal(visibleOwners.indexedAt, new Date(now * 1000).toISOString());
  assert.equal(visibleOwners.nextPage, 2);
  assert.deepEqual(visibleOwners.owners, [{
    userId: "42", username: "FixtureTrader", profileUrl: "https://www.roblox.com/users/42/profile",
    copies: [
      { uaid, collectibleInstanceId, serialNumber: 0, trackedSince: visibleOwners.indexedAt },
      { uaid: "503", collectibleInstanceId: null, serialNumber: null, trackedSince: null },
    ],
  }]);
  assert.deepEqual(await itemOwners(fedoraId, { limit: 3 }), visibleOwners);
  assert.equal(urls.filter((url) => url === visibleOwners.source).length, 1);
  const hiddenOwners = await itemOwners(fedoraId, { page: visibleOwners.nextPage, limit: 3 });
  assert.equal(hiddenOwners.status, "partial");
  assert.equal(hiddenOwners.hiddenCopiesOnPage, 2);
  assert.equal(hiddenOwners.skippedRows, 1);
  assert.deepEqual(hiddenOwners.owners, []);
  const lastOwners = await itemOwners(fedoraId, { page: hiddenOwners.nextPage, limit: 3 });
  assert.equal(lastOwners.owners[0].userId, "43");
  assert.equal(lastOwners.hasMore, false);
  assert.equal(lastOwners.nextPage, undefined);
  assert.equal((await itemOwners(fedoraId, { page: 10_002, limit: 3 })).page, 10_002);
  const bundleOwners = await call("get_item_owners", { bundleId: "12345" });
  assert.equal(bundleOwners.bundleId, "12345");
  assert.equal(bundleOwners.assetId, "44444");
  assert.deepEqual(bundleOwners.bundleMapping.assetIds, ["44444"]);
  assert.deepEqual(bundleOwners.owners[0].copies, [{
    uaid: null, collectibleInstanceId, serialNumber: null, trackedSince: null,
  }]);
  const unmappedBundle = await call("get_item_owners", { bundleId: "997" });
  assert.equal(unmappedBundle.status, "unavailable");
  assert.equal(unmappedBundle.bundleMapping.status, "not_found");
  assert.equal(unmappedBundle.hasMore, null);
  assert.equal((await itemOwners("997")).status, "no_indexed_copies");
  assert.equal((await itemOwners("998")).reason, "invalid_response");
  const limitedOwners = await itemOwners("999");
  assert.equal(limitedOwners.status, "unavailable");
  assert.equal(limitedOwners.reason, "rate_limited");
  assert.equal(limitedOwners.retryAfter, "60");
  assert.equal(limitedOwners.hasMore, null);
  for (const args of [{ assetId: "0" }, { assetId: fedoraId, page: 0 }, { assetId: fedoraId, limit: 51 },
    { assetId: fedoraId, bundleId: "12345" }, {}]) {
    assert.equal((await client.callTool({ name: "get_item_owners", arguments: args })).isError, true);
  }

  const inventory = (userId, options) => call("get_player_inventory", { userId, ...options });
  const firstInventoryPage = await inventory("1", { limit: 1 });
  assert.equal(firstInventoryPage.status, "ok");
  assert.equal(firstInventoryPage.holdCoverage, "reported");
  assert.equal(firstInventoryPage.accountTradeEligibility, "unknown");
  assert.equal(firstInventoryPage.totalAssets, 2);
  assert.equal(firstInventoryPage.totalCopies, 3);
  assert.equal(firstInventoryPage.hasMore, true);
  assert.deepEqual(firstInventoryPage.assets, [{
    assetId: "9", quantity: 1, copies: [{ uaid: "601", holdStatus: "no_reported_hold" }],
  }]);
  const secondInventoryPage = await inventory("1", { limit: 1, page: 2 });
  assert.equal(secondInventoryPage.hasMore, false);
  assert.deepEqual(secondInventoryPage.assets, [{
    assetId: "25", quantity: 2,
    copies: [{ uaid: "501", holdStatus: "no_reported_hold" }, { uaid: "502", holdStatus: "on_hold" }],
  }]);
  assert.deepEqual((await inventory("1", { assetId: "25" })).assets, secondInventoryPage.assets);
  assert.equal((await inventory("1", { assetId: "26" })).totalCopies, 0);
  assert.equal(urls.filter((url) => url === firstInventoryPage.source).length, 1);
  const privateInventory = await inventory("2");
  assert.equal(privateInventory.status, "private");
  assert.equal(privateInventory.totalCopies, null);
  assert.deepEqual(privateInventory.assets, []);
  const terminatedInventory = await inventory("3");
  assert.equal(terminatedInventory.status, "terminated");
  assert.equal(terminatedInventory.accountTradeEligibility, "ineligible");
  const emptyInventory = await inventory("4");
  assert.equal(emptyInventory.status, "ok");
  assert.equal(emptyInventory.totalCopies, 0);
  assert.equal((await inventory("5")).status, "not_found");
  assert.equal((await inventory("6")).httpStatus, 429);
  const partialInventory = await inventory("7");
  assert.equal(partialInventory.status, "partial");
  assert.equal(partialInventory.holdCoverage, "unavailable");
  assert.deepEqual(partialInventory.assets, [{
    assetId: "25", quantity: 1, copies: [{ uaid: "501", holdStatus: "unknown" }],
  }]);
  const partialHolds = await inventory("8");
  assert.equal(partialHolds.holdCoverage, "partial");
  assert.deepEqual(partialHolds.assets[0].copies, [
    { uaid: "501", holdStatus: "on_hold" }, { uaid: "502", holdStatus: "unknown" },
  ]);
  assert.equal((await inventory("9")).status, "unavailable");

  const namedInventory = (username, options) => call("get_player_inventory", { username, ...options });
  const exactUsername = await namedInventory(" @FIXTUREtrader ", { assetId: "25" });
  assert.equal(exactUsername.status, "ok");
  assert.equal(exactUsername.userId, "1");
  assert.equal(exactUsername.username, "FixtureTrader");
  assert.equal(exactUsername.usernameLookup.status, "ok");
  assert.deepEqual(exactUsername.assets, secondInventoryPage.assets);
  assert.equal((await namedInventory("FixtureTrader", { limit: 1, page: 2 })).checkedAt, secondInventoryPage.checkedAt);
  assert.equal(urls.filter((url) => url === exactUsername.usernameLookup.source).length, 1);
  assert.equal(urls.filter((url) => url === firstInventoryPage.source).length, 1);
  assert.equal((await namedInventory("Legacy Player")).status, "private");
  const inventoryRequests = urls.filter((url) => url.includes("/playerassets/")).length;
  const partialUsername = await namedInventory("fixture");
  assert.equal(partialUsername.status, "not_found");
  assert.equal(partialUsername.userId, null);
  assert.equal(partialUsername.totalCopies, null);
  assert.equal((await namedInventory("duplicate")).status, "ambiguous");
  const failedLookup = await namedInventory("limitedlookup");
  assert.equal(failedLookup.status, "unavailable");
  assert.equal(failedLookup.usernameLookup.httpStatus, 429);
  assert.equal(urls.filter((url) => url.includes("/playerassets/")).length, inventoryRequests);
  const marketPage = await namedInventory("FixtureTrader", { includeMarket: true, limit: 1 });
  assert.equal(marketPage.checkedAt, firstInventoryPage.checkedAt);
  assert.equal(marketPage.market.status, "partial");
  assert.equal(marketPage.market.missingAssets, 1);
  assert.ok(Date.parse(marketPage.market.checkedAt));
  assert.deepEqual(marketPage.assets, [{ ...firstInventoryPage.assets[0],
    name: "Other Limited", value: null, rap: 22000, demand: "High", pricingBasis: "rap" }]);
  const requestsBeforeContinuation = urls.length;
  const nextMarketPage = await call("get_player_inventory", { snapshotId: marketPage.snapshotId, page: 2 });
  assert.equal(nextMarketPage.hasMore, false);
  assert.equal(nextMarketPage.limit, 1);
  assert.deepEqual(nextMarketPage.market, marketPage.market);
  assert.deepEqual(nextMarketPage.assets, [{ ...secondInventoryPage.assets[0],
    name: null, value: null, rap: null, demand: null, pricingBasis: null }]);
  assert.equal(urls.length, requestsBeforeContinuation);
  assert.equal((await call("get_player_inventory", { snapshotId: marketPage.snapshotId, limit: 2 })).status,
    "snapshot_query_mismatch");
  for (const [userId, status, totalCopies] of [["2", "private", null], ["4", "ok", 0],
    ["6", "unavailable", null], ["7", "partial", 1]]) {
    const result = await inventory(userId, { includeMarket: true });
    assert.equal(result.status, status);
    assert.equal(result.totalCopies, totalCopies);
    assert.equal(result.market.status, totalCopies ? "partial" : "not_requested");
  }
  for (const args of [{}, { userId: "1", username: "FixtureTrader" }, { userId: "1", snapshotId: marketPage.snapshotId }]) {
    assert.equal((await client.callTool({ name: "get_player_inventory", arguments: args })).isError, true);
  }

  const outboundInput = {
    myAssets: [...firstInventoryPage.assets, ...secondInventoryPage.assets,
      { assetId: "26", copies: [{ uaid: "602" }] }],
    partnerAssets: [
      { assetId: "27", copies: [{ uaid: "700", holdStatus: "on_hold" }, { uaid: "701" }] },
      { assetId: "28", copies: [{ uaid: "702", holdStatus: "no_reported_hold" }] },
      { assetId: "29", copies: [{ uaid: "601" }] },
    ],
    pricesByAssetId: { 9: 30, 25: 80, 26: 30, 27: 100, 28: 78 },
    maxOverpay: 12,
  };
  const shortlist = await call(outboundTool, outboundInput);
  assert.deepEqual(shortlist.candidates.map(({ give, receive, overpay, unknownHoldUaids }) => ({
    give: give.items.map(({ uaid }) => uaid), receive: receive.items[0].uaid, overpay, unknownHoldUaids,
  })), [
    { give: ["501"], receive: "702", overpay: 2, unknownHoldUaids: [] },
    { give: ["602", "501"], receive: "701", overpay: 10, unknownHoldUaids: ["602", "701"] },
  ]);
  assert.deepEqual(shortlist.inconsistentUaids, ["601"]);
  assert.equal(shortlist.searchTruncated, false);
  for (const { give, receive } of shortlist.candidates) tradeContextInput.parse({ give, receive });
  const { pricesByAssetId: prices } = outboundInput;
  const remainingPrices = { ...prices };
  delete remainingPrices[26];
  const unpricedShortlist = await call(outboundTool, { ...outboundInput, pricesByAssetId: remainingPrices, targetAssetId: "27" });
  assert.deepEqual(unpricedShortlist.candidates, []);
  assert.deepEqual(unpricedShortlist.unpricedAssetIds, ["26"]);
  const copies = Array.from({ length: 5 }, (_, index) => ({ uaid: String(801 + index), holdStatus: "no_reported_hold" }));
  const multiCopy = await call(outboundTool, { ...outboundInput, myAssets: [{ assetId: "25", copies }],
    targetAssetId: "27", pricesByAssetId: { 25: 25, 27: 100 } });
  assert.deepEqual(multiCopy.candidates.map(({ give }) => give.items.map(({ uaid }) => uaid)), [["801", "802", "803", "804"]]);
  assert.equal((await client.callTool({ name: outboundTool, arguments: { ...outboundInput, minOverpay: 13 } })).isError, true);

  const receiveWithAdds = {
    myAssets: [{ assetId: "25", copies }],
    partnerAssets: [
      { assetId: "27", copies: [{ uaid: "710", holdStatus: "no_reported_hold" }] },
      { assetId: "28", copies: [{ uaid: "711", holdStatus: "on_hold" }, { uaid: "712" },
        { uaid: "713", holdStatus: "no_reported_hold" }] },
    ],
    targetAssetId: "27", receiveAssetIds: ["27", "28", "28"],
    pricesByAssetId: { 25: 120, 27: 150, 28: 40 },
    rapByAssetId: { 25: 64, 27: 40, 28: 12 },
    giveRobux: 45, receiveRobux: 45, minOverpay: 23, maxOverpay: 23,
  };
  const withAdds = await call(outboundTool, receiveWithAdds);
  assert.deepEqual(withAdds.candidates, [{
    give: { items: [{ id: "25", uaid: "801" }, { id: "25", uaid: "802" }], robux: 45 },
    receive: { items: [{ id: "27", uaid: "710" }, { id: "28", uaid: "713" }, { id: "28", uaid: "712" }], robux: 45 },
    giveTotal: 285, receiveTotal: 262, overpay: 23, direction: "downgrade", demandImprovement: null, unknownHoldUaids: ["712"],
  }]);
  assert.equal(withAdds.robuxCapFiltered, false);
  assert.deepEqual(withAdds.unfilledRequestedAssetIds, []);
  const { give: giveWithRobux, receive: receiveWithRobux } = withAdds.candidates[0];
  const contextWithRobux = await call("get_trade_context", {
    give: { ...giveWithRobux, items: [] }, receive: { ...receiveWithRobux, items: [] },
    proofLimit: 0, discussionLimit: 0,
  });
  assert.equal(contextWithRobux.receive.effectiveRobux, 32);
  assert.equal(contextWithRobux.nominalWL.value, -13);

  const outgoingOnly = await call(outboundTool, {
    ...receiveWithAdds, receiveRobux: 0, rapByAssetId: { 25: 32 }, minOverpay: 55, maxOverpay: 55,
  });
  assert.deepEqual(outgoingOnly.missingRapAssetIds, []);
  assert.equal(outgoingOnly.candidates[0].overpay, 55);
  const incomingOnly = await call(outboundTool, {
    ...receiveWithAdds, giveRobux: 0, rapByAssetId: { 27: 64, 28: 0 }, minOverpay: -22, maxOverpay: -22,
  });
  assert.deepEqual(incomingOnly.missingRapAssetIds, []);
  assert.equal(incomingOnly.candidates[0].overpay, -22);

  const partnerCap = await call(outboundTool, { ...receiveWithAdds, rapByAssetId: { 25: 64, 27: 39, 28: 12 } });
  assert.equal(partnerCap.robuxCapFiltered, true);
  assert.deepEqual(partnerCap.candidates, []);
  const userCap = await call(outboundTool, { ...receiveWithAdds, rapByAssetId: { 25: 31, 27: 40, 28: 12 } });
  assert.equal(userCap.robuxCapFiltered, true);
  assert.deepEqual(userCap.candidates, []);
  const missingRap = await call(outboundTool, { ...receiveWithAdds, rapByAssetId: { 25: 64, 27: 40 } });
  assert.deepEqual(missingRap.candidates, []);
  assert.deepEqual(missingRap.missingRapAssetIds, ["28"]);
  const missingAdd = await call(outboundTool, { ...receiveWithAdds, receiveAssetIds: ["27", "28", "28", "28"] });
  assert.deepEqual(missingAdd.candidates, []);
  assert.deepEqual(missingAdd.unfilledRequestedAssetIds, ["28"]);
  const addedWithoutRobux = await call(outboundTool, {
    ...receiveWithAdds, giveRobux: 0, receiveRobux: 0, rapByAssetId: undefined, minOverpay: 10,
  });
  assert.equal(addedWithoutRobux.candidates.length, 1);
  assert.equal(addedWithoutRobux.candidates[0].overpay, 10);
  for (const options of [{ receiveAssetIds: ["28"] }, { receiveAssetIds: ["27", "28", "28", "28", "28"] },
    { rapByAssetId: undefined }, { giveRobux: -1 }, { receiveRobux: 1.5 }]) {
    assert.equal((await client.callTool({ name: outboundTool, arguments: { ...receiveWithAdds, ...options } })).isError, true);
  }

  const largeInventory = Array.from({ length: 45 }, (_, index) => ({ assetId: String(100 + index),
    copies: [{ uaid: String(1000 + index), holdStatus: "no_reported_hold" }] }));
  const truncated = await call(outboundTool, { ...outboundInput, myAssets: largeInventory, targetAssetId: "27", limit: 2,
    pricesByAssetId: { ...Object.fromEntries(largeInventory.map(({ assetId }) => [assetId, 25])), 27: 100 } });
  assert.equal(truncated.searchTruncated, true);
  assert.equal(truncated.candidates.length, 2);
  assert.equal(truncated.searchWork.giveBaskets.truncated, true);

  const { receiveAssetIds, giveRobux, receiveRobux, ...adInput } = receiveWithAdds;
  const ad = { provider: "routility", adId: "repeated-wants",
    offered: { items: receiveAssetIds.map((id) => ({ id })), robux: receiveRobux },
    requested: { items: [{ id: "25" }, { id: "25" }], robux: giveRobux } };
  const auto = await call(outboundTool, { ...adInput, ads: [ad], automaticBaskets: true, tradeDirection: "downgrade" });
  const [seeded] = auto.candidates;
  assert.deepEqual(seeded.receive, receiveWithRobux);
  assert.equal(seeded.overpay, 23);
  assert.equal(seeded.adFits[0].match, "exact");
  assert.equal((await call(outboundTool, { ...adInput, ads: [ad], automaticBaskets: true,
    tradeDirection: "upgrade" })).candidates.length, 0);
  assert.equal((await call(outboundTool, { ...adInput, ads: [ad], automaticBaskets: true,
    myAssets: [{ assetId: "25", copies: copies.slice(0, 1) }] })).candidates.length, 0);
  const changedTerms = await call(outboundTool, { ...receiveWithAdds,
    ads: [{ ...ad, requested: { ...ad.requested, robux: 44 } }] });
  assert.equal(changedTerms.candidates[0].adFits[0].match, "mismatch");
  assert.equal(changedTerms.candidates[0].adFits[0].requestedItemsCovered, true);
  assert.equal(changedTerms.candidates[0].adFits[0].robuxMatch, false);

  const discussionQuery = { items: [{ name: biaName, acronym: "BIA" }, { name: "Antlers", aliases: ["Black Antlers"] }], limit: 1 };
  const discussion = await call("search_community_discussions", discussionQuery);
  assert.equal(discussion.status, "ok");
  assert.equal(discussion.partial, true);
  assert.ok(discussion.sources[0].searches.some(({ term }) => term === "Black Antlers"));
  assert.deepEqual(discussion.items.map(({ postIds }) => postIds), [[discussionId], [discussionId]]);
  assert.deepEqual(Object.keys(discussion.posts), [discussionId]);
  assert.equal(discussion.posts[discussionId].discordUrl, `https://discord.com/channels/${valueDiscussionChannel.join("/")}/${discussionId}`);
  assert.ok(Number.isFinite(Date.parse(discussion.posts[discussionId].postedAt)));
  assert.equal(discussion.sources[1].httpStatus, 403);
  assert.deepEqual(discussion.sources.map(({ channel }) => channel), ["value-discussion", "value-contributions"]);
  const valueContributionsUrl = `https://discord.com/channels/${valueContributionsChannel.join("/")}`;

  const itemDiscussionQuery = { query: "BIA", aliases: ["Black Iron"], days: 1, community: "Rolimon's", channel: "value-discussion" };
  const beforeItemDiscussion = urls.length;
  const recentDiscussion = await call(itemDiscussionTool, itemDiscussionQuery);
  assert.equal(recentDiscussion.item.id, biaId);
  assert.equal(recentDiscussion.item.name, biaName);
  assert.equal(recentDiscussion.scope.days, 1);
  assert.equal(recentDiscussion.scope.limit, 10);
  assert.deepEqual(recentDiscussion.items[0].postIds, [discussionId, aliasDiscussionId]);
  assert.deepEqual(recentDiscussion.sources.map(({ channel }) => channel), ["value-discussion"]);
  assert.equal(recentDiscussion.posts[discussionId].discordUrl, discussion.posts[discussionId].discordUrl);
  assert.equal(recentDiscussion.partial, false);
  const itemDiscussionRequests = urls.slice(beforeItemDiscussion).filter((url) => url.includes("/messages/search")).map((url) => new URL(url));
  assert.deepEqual(itemDiscussionRequests.map((url) => url.searchParams.get("content")), ["BIA", biaName, "Black Iron"]);
  assert.ok(itemDiscussionRequests.every((url) => url.searchParams.get("channel_id") === valueDiscussionChannel[1]));
  const keywordStart = urls.length;
  const keywordScope = { days: 1, channel: "value-discussion" };
  const rawKeyword = await call(itemDiscussionTool, { ...keywordScope, keyword: "OP" });
  assert.equal(rawKeyword.item, null);
  assert.equal(rawKeyword.keyword, "OP");
  assert.deepEqual(Object.values(rawKeyword.posts).map(({ content }) => content), ["BIA went for 2k (op).", "SKOTN got OP."]);
  const keywordRequests = urls.slice(keywordStart).map((url) => new URL(url));
  assert.deepEqual(keywordRequests.filter((url) => url.pathname.endsWith("/search"))
    .map((url) => url.searchParams.get("content")), ["OP"]);
  assert.ok(keywordRequests.every((url) => url.hostname === "discord.com"));
  const itemKeyword = await call(itemDiscussionTool, { ...keywordScope, query: "BIA", keyword: "OP" });
  assert.equal(itemKeyword.item.id, biaId);
  assert.deepEqual(Object.values(itemKeyword.posts).map(({ content }) => content), ["BIA went for 2k (op)."]);
  const phrase = await call(itemDiscussionTool, { ...keywordScope, keyword: "floor + ask" });
  assert.deepEqual(Object.values(phrase.posts).map(({ content }) => content), ["The FLOOR + ASK changed."]);
  assert.equal((await client.callTool({ name: itemDiscussionTool, arguments: keywordScope })).isError, true);
  const largeDiscussion = await call(itemDiscussionTool, { ...keywordScope, keyword: "fixture quota", limit: 40 });
  assert.equal(largeDiscussion.conversations.length, 40);
  assert.equal(largeDiscussion.coverage.conversationCount, 40);
  assert.equal(largeDiscussion.items[0].hasMore, true);
  const historicalDiscussion = await call(itemDiscussionTool, {
    ...keywordScope, keyword: "fixture quota", limit: 1, historical: true,
  });
  const historicalCursor = historicalDiscussion.historical.nextCursor;
  assert.ok(historicalCursor);
  const continued = await call(itemDiscussionTool, { cursor: historicalCursor });
  assert.equal(continued.keyword, "fixture quota");
  assert.notEqual(continued.conversations[0].matchId, historicalDiscussion.conversations[0].matchId);
  assert.equal((await client.callTool({
    name: itemDiscussionTool, arguments: { cursor: historicalCursor, keyword: "OP" },
  })).isError, true);
  assert.equal(largeDiscussion.partial, false);
  assert.equal((await client.callTool({
    name: itemDiscussionTool, arguments: { ...keywordScope, keyword: "fixture quota", limit: 41 },
  })).isError, true);
  const widenedDiscussion = await call(itemDiscussionTool, { ...itemDiscussionQuery, days: 30 });
  assert.deepEqual(widenedDiscussion.items[0].postIds, [discussionId, aliasDiscussionId, oldDiscussionId]);
  const limitedDiscussion = await call(itemDiscussionTool, { ...itemDiscussionQuery, limit: 1 });
  assert.deepEqual(limitedDiscussion.items[0].postIds, [discussionId]);
  assert.equal(limitedDiscussion.items[0].hasMore, true);
  const noMatchDiscussion = await call(itemDiscussionTool, { query: "Other Limited", community: "Rolimon's" });
  assert.equal(noMatchDiscussion.status, "ok");
  assert.deepEqual(noMatchDiscussion.items[0].postIds, []);
  const failedDiscussion = await call(itemDiscussionTool, { query: "BIA", channel: "value-contributions" });
  assert.equal(failedDiscussion.status, "unavailable");
  assert.equal(failedDiscussion.sources[0].httpStatus, 403);
  const nicknameDiscussion = await call(itemDiscussionTool, { query: "Black Iron", channel: "value-discussion" });
  assert.equal(nicknameDiscussion.item, null);
  assert.deepEqual(nicknameDiscussion.items[0].postIds, [aliasDiscussionId, oldDiscussionId]);
  const fedoraScope = { community: "Rolimon's", channel: "value-discussion" };
  const fedoraById = await call(itemDiscussionTool, { ...fedoraScope, query: fedoraId });
  const fedoraByNickname = await call(itemDiscussionTool, { ...fedoraScope, query: "Classic Fedora" });
  assert.equal(fedoraById.item.id, fedoraId);
  assert.deepEqual(fedoraByNickname.item, fedoraById.item);
  assert.deepEqual(fedoraByNickname.sources[0].searches.map(({ term }) => term), ["CF", fedoraName, "Classic Fedora"]);
  assert.deepEqual(fedoraByNickname.items[0].postIds, [fedoraDiscussionId]);
  const valueContributions = await call(itemDiscussionTool, {
    query: "CF", community: "Rolimon's", channel: "value-contributions",
  });
  assert.deepEqual(valueContributions.sources.map(({ source }) => source), [valueContributionsUrl]);
  assert.equal(valueContributions.posts[fedoraDiscussionId]?.discordUrl, `${valueContributionsUrl}/${fedoraDiscussionId}`);
  assert.equal((await call(itemDiscussionTool, { query: "1234567890" })).status, "not_found");
  for (const filter of [{ community: "RoUtility" }, { channel: "discussion" }, { channel: "trading-lounge" }, { channel: "lounge" }]) {
    assert.equal((await client.callTool({ name: itemDiscussionTool, arguments: { query: "BIA", ...filter } })).isError, true);
  }
  const forwardedClient = new Client({ name: "roxol-forwarded-test", version: "1.0.0" });
  await forwardedClient.connect(new StreamableHTTPClientTransport(endpoint, { requestInit: {
    headers: { "x-forwarded-for": "192.0.2.1" },
  } }));
  t.after(() => forwardedClient.close());
  const priorRequestCount = urls.length;
  const forwardedDiscussion = await forwardedClient.callTool({ name: "search_community_discussions", arguments: discussionQuery });
  assert.deepEqual(forwardedDiscussion.structuredContent.posts, {});
  assert.equal(forwardedDiscussion.structuredContent.sources[0].reason, "public_mcp_disabled");
  const forwardedItemDiscussion = await forwardedClient.callTool({ name: itemDiscussionTool, arguments: itemDiscussionQuery });
  assert.equal(forwardedItemDiscussion.structuredContent.sources[0].reason, "public_mcp_disabled");
  assert.equal(urls.length, priorRequestCount);

  const publicHost = "roxol.example.test";
  const publicServer = createRoxolServer({ publicHost, proofs, readLiveProofs, readAliases, screenshots, readDiscussions })
    .listen(0, "127.0.0.1");
  await new Promise((resolve) => publicServer.once("listening", resolve));
  t.after(() => new Promise((resolve, reject) => publicServer.close((error) => error ? reject(error) : resolve())));
  const publicEndpoint = new URL(`http://127.0.0.1:${publicServer.address().port}/mcp`);
  const publicClient = new Client({ name: "roxol-chatgpt-test", version: "1.0.0" });
  await publicClient.connect(new StreamableHTTPClientTransport(publicEndpoint, { requestInit: {
    headers: { host: publicHost, origin: "https://chatgpt.com", "x-forwarded-for": "192.0.2.1" },
  } }));
  t.after(() => publicClient.close());
  const publicDiscussion = await publicClient.callTool({ name: "search_community_discussions", arguments: discussionQuery });
  const publicItemDiscussion = await publicClient.callTool({
    name: itemDiscussionTool, arguments: { ...itemDiscussionQuery, query: biaId },
  });
  assert.deepEqual(publicItemDiscussion.structuredContent.posts, recentDiscussion.posts);
  assert.deepEqual(publicDiscussion.structuredContent.posts, discussion.posts);
  assert.deepEqual(publicDiscussion.structuredContent.items, discussion.items);
  assert.deepEqual(publicDiscussion.structuredContent.sources.map(({ status }) => status),
    discussion.sources.map(({ status }) => status));

  const [search, stats] = await Promise.all([
    call("find_items", { query: "SKOTN" }),
    call("get_item_stats", { id: assetId }),
  ]);
  assert.equal(search.items[0].id, assetId);
  assert.equal(stats.rolimons.data.value, 12000);
  assert.equal(stats.routility.data.value, 0);
  assert.equal(stats.roblox.data.rap, 10001);
  assert.equal(stats.rolimonsDailySales.httpStatus, 403);
  assert.equal(urls.filter((url) => url.includes("/itemdetails")).length, 1);
  assert.equal(urls.filter((url) => url.includes("/api/public/items")).length, 1);
  const depth = stats.robloxResellerDepth;
  assert.ok(Date.parse(depth.checkedAt) > 0);
  assert.deepEqual(depth, {
    source: `https://apis.roblox.com/marketplace-sales/v1/item/${collectibleInstanceId}/resellers`,
    status: "ok", checkedAt: depth.checkedAt, pagesFetched: 2, totalActiveListings: 102,
    listingsBelowValue: 32, listingsBelowRap: 1, lowestAskVsValuePercent: -17.5, lowestAskVsRapPercent: -1,
    listings: [9900, 10000, ...Array.from({ length: 18 }, (_, index) => 11970 + index)].map((price) => ({ price })),
  });
  assert.deepEqual(await call("get_item_stats", { id: assetId }), stats);
  assert.equal(urls.filter((url) => url.startsWith(depth.source)).length, 2);
  const [partialContext, bundleStats, unvaluedStats, unknownStats] = await Promise.all([
    call("get_trade_context", { give: { items: [biaId] }, proofLimit: 0 }),
    call("get_item_stats", { id: "12345", kind: "bundle" }),
    call("get_item_stats", { id: "9" }),
    call("get_item_stats", { id: "777" }),
  ]);
  const partialDepth = partialContext.items[`asset:${biaId}`].robloxResellerDepth;
  assert.equal(partialDepth.status, "partial");
  assert.equal(partialDepth.httpStatus, 429);
  assert.ok(Date.parse(partialDepth.checkedAt) > 0);
  assert.deepEqual(partialDepth.listings, [{ price: 10900 }]);
  assert.equal(partialDepth.totalActiveListings, null);
  assert.equal(partialDepth.listingsBelowValue, null);
  assert.equal(partialDepth.listingsBelowRap, null);
  assert.equal(partialDepth.lowestAskVsRapPercent, 9);
  assert.deepEqual((await call("get_item_stats", { id: biaId })).robloxResellerDepth, partialDepth);
  const bundleDepth = bundleStats.robloxResellerDepth;
  assert.ok(bundleDepth.source.includes(bundleCollectibleId));
  assert.equal(bundleDepth.totalActiveListings, 0);
  assert.equal(bundleDepth.listingsBelowValue, 0);
  assert.equal(bundleDepth.listingsBelowRap, 0);
  assert.equal(bundleDepth.lowestAskVsRapPercent, null);
  assert.deepEqual(bundleDepth.listings, []);
  assert.equal(unvaluedStats.robloxResellerDepth.totalActiveListings, 1);
  assert.equal(unvaluedStats.robloxResellerDepth.listingsBelowValue, null);
  assert.equal(unvaluedStats.robloxResellerDepth.lowestAskVsValuePercent, null);
  assert.equal(unknownStats.robloxResellerDepth.status, "unavailable");
  assert.equal(unknownStats.robloxResellerDepth.checkedAt, null);
  assert.equal(unknownStats.robloxResellerDepth.totalActiveListings, null);

  const [profile, bundleProfile, unknownProfile, biaProfile, fedoraProfile, iceValkProfile] = await Promise.all([
    call("get_item_profile", { id: assetId }),
    call("get_item_profile", { id: "12345", kind: "bundle" }),
    call("get_item_profile", { id: "777" }),
    call("get_item_profile", { id: biaId }),
    call("get_item_profile", { id: fedoraId }),
    call("get_item_profile", { id: iceValkId }),
  ]);
  const demand = profile.tradeDemand;
  assert.equal(demand.rating, 63);
  assert.equal(demand.status, "partial");
  assert.equal(demand.reason, "peer_coverage");
  assert.equal(demand.distinctSwaps, 51);
  assert.equal(demand.trackedCopies, 1000);
  assert.equal(demand.swapsPer1000TrackedCopies, 51);
  assert.equal(demand.history.pagesRead, 2);
  assert.equal(Date.parse(demand.asOf) - Date.parse(demand.from), 30 * 86_400_000);
  assert.equal(demand.comparison.eligiblePeers, 5);
  assert.equal(demand.comparison.ratedPeers, 4);
  assert.deepEqual(demand.comparison.peers.map(({ swapsPer1000TrackedCopies }) => swapsPer1000TrackedCopies),
    [100, 30, 51, null, 0]);
  assert.equal(fedoraProfile.tradeDemand.rating, 100);
  assert.equal(bundleProfile.tradeDemand.assetId, "44444");
  assert.equal(bundleProfile.tradeDemand.distinctSwaps, 0);
  assert.equal(bundleProfile.tradeDemand.bundleMapping.status, "ok");
  assert.equal(unknownProfile.tradeDemand.rating, null);
  assert.equal(unknownProfile.tradeDemand.reason, "no_tracked_copies");
  const { tradeDemand: interruptedDemand, rolimonsDemand } = await call("get_item_profile", { id: "72" });
  assert.equal(interruptedDemand.rating, null);
  assert.equal(interruptedDemand.status, "partial");
  assert.equal(interruptedDemand.distinctSwaps, null);
  assert.equal(interruptedDemand.history.reason, "history_unavailable");
  assert.equal(rolimonsDemand.tier, "High");
  assert.equal(rolimonsDemand.status, "ok");
  assert.deepEqual(profile.valuations.rolimons, {
    source: stats.rolimons.source, checkedAt: stats.rolimons.checkedAt, status: "ok", value: 12000,
  });
  assert.deepEqual(profile.valuations.routility, {
    source: stats.routility.source, checkedAt: stats.routility.checkedAt, status: "unassigned", value: null,
  });
  assert.deepEqual(profile.rap, { source: stats.rolimons.source, checkedAt: stats.rolimons.checkedAt,
    provider: "rolimons", status: "ok", amount: 10000 });
  assert.deepEqual(profile.robloxResellerDepth, depth);
  assert.deepEqual(profile.supply.rolimons, {
    source: `https://www.rolimons.com/item/${assetId}`, checkedAt: null, status: "unavailable", httpStatus: 403,
    totalCopies: null, availableCopies: null, premiumCopies: null,
  });
  assert.deepEqual(profile.supply.routility, {
    source: stats.routility.source, checkedAt: stats.routility.checkedAt, status: "ok",
    copies: 220, premiumCopies: 12, existingCopies: 310,
  });
  assert.deepEqual(profile.supply.circulatingCopies, { status: "unsupported", count: null });
  const biaStats = await call("get_item_stats", { id: biaId });
  assert.deepEqual(biaProfile.supply.rolimons, {
    source: `https://www.rolimons.com/item/${biaId}`, checkedAt: biaStats.rolimonsDailySales.checkedAt, status: "ok",
    totalCopies: 72346, availableCopies: 39073, premiumCopies: 8519,
  });
  assert.deepEqual(biaStats.rolimonsSupply, biaProfile.supply.rolimons);
  assert.equal(biaStats.rolimonsDailySales.average, 11.7);
  assert.equal(urls.filter((url) => url === biaStats.rolimonsSupply.source).length, 1);
  assert.equal(biaProfile.supply.routility.status, "not_reported");
  assert.equal(fedoraProfile.supply.rolimons.status, "ok");
  assert.equal(fedoraProfile.supply.rolimons.availableCopies, 0);
  assert.equal(fedoraProfile.supply.rolimons.totalCopies, null);
  assert.equal(iceValkProfile.supply.rolimons.status, "not_reported");
  assert.equal(bundleProfile.supply.routility.status, "unsupported");
  assert.equal(unknownProfile.supply.rolimons.status, "not_found");
  assert.equal(bundleProfile.valuations.routility.status, "unsupported");
  assert.equal(bundleProfile.robloxResellerDepth.totalActiveListings, 0);
  assert.equal(unknownProfile.rap.amount, null);
  assert.equal(unknownProfile.valuations.rolimons.status, "not_found");
  assert.equal(unknownProfile.robloxResellerDepth.totalActiveListings, null);
  const unavailableComparison = { status: "unavailable", difference: null, percent: null };
  for (const itemProfile of [profile, bundleProfile, unknownProfile]) {
    assert.deepEqual(itemProfile.valuationComparison, unavailableComparison);
  }
  assert.deepEqual(biaProfile.valuationComparison, { status: "ok", difference: -4000, percent: -100 / 3 });
  assert.deepEqual(fedoraProfile.valuationComparison, { status: "ok", difference: 0, percent: 0 });
  assert.deepEqual(iceValkProfile.valuationComparison, { status: "ok", difference: 30000, percent: 25 });
  for (const { salesFrequency, greenSales } of unknownProfile.windows) {
    assert.equal(salesFrequency.copiesPerDay, null);
    assert.equal(greenSales.percent, null);
  }
  const [fedoraWeek, fedoraMonth] = fedoraProfile.windows;
  const [biaWeek] = biaProfile.windows;
  const [iceWeek] = iceValkProfile.windows;
  assert.equal(fedoraProfile.momentum.value.status, "ok");
  assert.equal(fedoraProfile.momentum.value.priorPercentPerDay, 0);
  assert.equal(biaProfile.momentum.value.changePercentagePointsPerDay, 0);
  assert.ok(Math.abs(fedoraProfile.momentum.value.recentPercentPerDay - (Math.pow(0.6, 1 / 7) - 1) * 100) < 1e-10);
  assert.ok(fedoraProfile.momentum.rap.changePercentagePointsPerDay < 0);
  assert.ok(biaProfile.momentum.rap.recentPercentPerDay > 0);
  assert.equal(iceValkProfile.momentum.rap.status, "unavailable");
  assert.equal(unknownProfile.momentum.value.recentPercentPerDay, null);
  assert.equal(fedoraWeek.salesFrequency.copiesSold, 2);
  assert.equal(fedoraWeek.sellingPerformance.previousSalesFrequency.copiesSold, 14);
  assert.ok(Math.abs(fedoraWeek.sellingPerformance.copiesPerDayChangePercent - (-600 / 7)) < 1e-10);
  assert.ok(fedoraWeek.sellingPerformance.greenSalesChangePercentagePoints < 0);
  assert.equal(fedoraMonth.sellingPerformance.previousSalesFrequency.copiesSold, 0);
  assert.equal(fedoraMonth.sellingPerformance.copiesPerDayChangePercent, null);
  assert.ok(fedoraMonth.sellingPerformance.copiesPerDayChange > 0);
  assert.equal(biaWeek.sellingPerformance.greenSalesChangePercentagePoints, 100);
  assert.ok(Math.abs(biaWeek.sellingPerformance.copiesPerDayChangePercent - 600) < 1e-10);
  assert.equal(iceWeek.sellingPerformance.greenSalesChangePercentagePoints, null);
  assert.equal(iceWeek.sellingPerformance.previousSalesFrequency.copiesSold, 0);
  assert.equal(iceWeek.sellingPerformance.copiesPerDayChangePercent, null);
  assert.equal(unknownProfile.windows[0].sellingPerformance.copiesPerDayChange, null);
  assert.equal(fedoraWeek.salePriceRisk.returnCount, 2);
  assert.ok(Math.abs(fedoraWeek.salePriceRisk.volatilityPercent - Math.sqrt(50)) < 1e-10);
  assert.equal(fedoraWeek.salePriceRisk.maxDrawdown.percent, 28);
  assert.deepEqual(fedoraProfile.historicalSalePriceRisk.maxDrawdown, {
    percent: 55,
    peak: { at: new Date(utcDay(75) * 1000).toISOString(), price: 20000 },
    trough: { at: new Date(utcDay(1) * 1000).toISOString(), price: 9000 },
  });
  assert.equal(biaWeek.salePriceRisk.maxDrawdown.percent, 0);
  assert.equal(iceWeek.salePriceRisk.status, "partial");
  assert.equal(iceWeek.salePriceRisk.volatilityPercent, null);
  assert.ok(iceWeek.salePriceRisk.maxDrawdown.percent > 0);
  assert.equal(unknownProfile.historicalSalePriceRisk.maxDrawdown, null);
  const analyticsOffer = await call("get_trade_context", {
    give: { items: [biaId] }, receive: { items: [fedoraId], robux: 1000 }, proofLimit: 0, discussionLimit: 0,
  });
  assert.equal(analyticsOffer.nominalWL.value, 700);
  for (const [id, standalone] of [[biaId, biaProfile], [fedoraId, fedoraProfile]]) {
    const { momentum, windows, historicalSalePriceRisk } = analyticsOffer.items[`asset:${id}`].profile;
    assert.deepEqual(momentum, standalone.momentum);
    assert.deepEqual(historicalSalePriceRisk, standalone.historicalSalePriceRisk);
    assert.deepEqual(windows.map(({ salePriceRisk }) => salePriceRisk), standalone.windows.map(({ salePriceRisk }) => salePriceRisk));
    assert.deepEqual(windows.map(({ sellingPerformance }) => sellingPerformance.copiesPerDayChange),
      standalone.windows.map(({ sellingPerformance }) => sellingPerformance.copiesPerDayChange));
  }
  assert.deepEqual(partialContext.items[`asset:${biaId}`].profile.robloxResellerDepth, partialDepth);
  assert.deepEqual(partialContext.items[`asset:${biaId}`].profile.valuationComparison, biaProfile.valuationComparison);
  assert.deepEqual(partialContext.items[`asset:${biaId}`].profile.supply, biaProfile.supply);
  const opposing = await call("get_trade_context", {
    give: { items: [assetId] }, receive: { items: [biaId], robux: 1000 }, proofLimit: 0, discussionLimit: 0,
  });
  const netByProvider = (provider) => {
    const total = (side) => (side.effectiveRobux ?? side.robux) + side.items.reduce((sum, { item, quantity }) => {
      const { valuations, rap } = opposing.items[item].profile;
      return sum + quantity * (valuations[provider].value ?? rap.amount);
    }, 0);
    return total(opposing.receive) - total(opposing.give);
  };
  assert.equal(netByProvider("rolimons"), 700);
  assert.equal(netByProvider("routility"), -1300);

  const ads = (args) => call("search_trade_ads", args);
  const first = await ads({ direction: "upgrade", limit: 1 });
  assert.equal(first.total, 5);
  assert.equal(first.skippedAds, 1);
  assert.equal(first.hasMore, true);
  assert.equal(first.sources.routility.pagesFetched, 2);
  assert.equal(first.sources.routility.status, "ok");
  assert.equal(first.sources.routility.matchedAds, 2);
  const [roUtilityAd] = first.records;
  assert.deepEqual(roUtilityAd, {
    provider: "routility", adId: "5", username: "RoUtilityTrader", userId: "99",
    tradeUrl: "https://www.roblox.com/users/99/trade",
    offered: { items: [{ id: biaId, kind: "asset", name: biaName, rap: 10000, value: 12000 }], robux: 200, value: 12000 },
    requested: { items: [{ id: "9", kind: "asset", name: "Other Limited", rap: 22000, value: null }],
      robux: 0, value: 22000, valueTarget: 44000 },
    directions: ["upgrade"], requestedTags: ["upgrade"], traderDirectionTags: ["downgrade"],
    traderShape: { direction: "equal_count", demandImprovement: false }, postedAt: new Date((now - 20) * 1000).toISOString(),
    ageSeconds: Math.floor(Date.parse(first.checkedAt) / 1000) - now + 20,
    url: `https://routility.io/trade-ads?offer=${biaId}&want=9`, urlKind: "listing",
  });
  const next = await ads({ direction: "upgrade", limit: 1, page: 2, snapshotId: first.snapshotId });
  assert.equal(next.checkedAt, first.checkedAt);
  assert.deepEqual(next.records.map(({ provider, adId }) => [provider, adId]), [["rolimons", "5"]]);
  assert.equal(next.records[0].requested.value, null);
  assert.equal(urls.filter((url) => url.endsWith("/tradeads/v1/getrecentads")).length, 1);
  assert.equal(urls.filter((url) => url.startsWith("https://routility.io/api/ads/")).length, 2);
  assert.equal((await ads({ direction: "downgrade", limit: 1, page: 2, snapshotId: first.snapshotId })).status,
    "snapshot_query_mismatch");
  const exact = await ads({ offeredItems: [" BIA ", biaId], requestedItems: ["Other Limited"], direction: "upgrade",
    minOfferedValue: 24000, maxOfferedValue: 24000, minRequestedValue: 22000, maxRequestedValue: 22000,
    maxAgeSeconds: 60 });
  assert.equal(exact.hasMore, false);
  assert.deepEqual(exact.records, [{
    provider: "rolimons", adId: "4", username: "FixtureTrader", userId: "42",
    tradeUrl: "https://www.roblox.com/users/42/trade",
    url: "https://www.rolimons.com/tradead/4", urlKind: "ad",
    postedAt: new Date((now - 30) * 1000).toISOString(), ageSeconds: Math.floor(Date.parse(exact.checkedAt) / 1000) - now + 30,
    offered: { items: Array(2).fill({ id: biaId, kind: "asset", name: biaName, rap: 10000, value: 12000 }),
      robux: 100, value: 24000 },
    requested: { items: [{ id: "9", kind: "asset", name: "Other Limited", rap: 22000, value: null }], robux: 0, value: 22000 },
    directions: ["upgrade"], requestedTagIds: [5], traderDirectionTags: ["downgrade"],
    traderShape: { direction: "downgrade", demandImprovement: null },
  }]);
  const fallback = await ads({ maxAgeSeconds: 60, direction: "downgrade" });
  assert.equal(fallback.partial, true);
  assert.equal(fallback.sources.routility.httpStatus, 503);
  assert.deepEqual(fallback.records.map(({ adId }) => adId), ["5", "3"]);
  assert.deepEqual((await ads({ direction: "downgrade", maxOfferedValue: 12000 })).records.map(({ adId }) => adId), ["5"]);
  assert.deepEqual((await ads({ maxAgeSeconds: 60, offeredItems: [biaId], requestedItems: ["9"], minOfferedValue: 12000 }))
    .records.map(({ provider }) => provider), ["routility", "rolimons"]);
  const limited = await ads({ offeredItems: ["8765"] });
  assert.equal(limited.sources.routility.reason, "page_limit");
  assert.equal(limited.sources.routility.pagesFetched, 10);
  assert.equal(limited.total, 1);
  assert.equal(limited.records[0].tradeUrl, null);
  const timedOut = await ads({ offeredItems: ["8767"] });
  assert.equal(timedOut.partial, true);
  assert.equal(timedOut.sources.routility.reason, "timeout");
  assert.equal(timedOut.sources.routility.pagesFetched, 1);
  assert.deepEqual(timedOut.records.map(({ adId }) => adId), ["5"]);
  assert.equal((await ads({ requestedItems: ["OL"] })).requested[0].reason, "ambiguous");
  assert.equal((await ads({ snapshotId: "97fc114f-ce84-4eb5-95ea-ec753f8e6296" })).status, "snapshot_expired");
  assert.equal((await client.callTool({ name: "search_trade_ads", arguments: { minRequestedValue: 2, maxRequestedValue: 1 } })).isError, true);

  const myAssets = (copies, extra = []) => [{ assetId: "9", copies }, ...extra];
  const known = { uaid: "901", holdStatus: "no_reported_hold" };
  const unknown = { uaid: "902" };
  const held = { uaid: "903", holdStatus: "on_hold" };
  const inventoryFilters = { direction: "upgrade", maxAgeSeconds: 60, limit: 1 };
  const compatible = await ads({ ...inventoryFilters, myAssets: myAssets([known, unknown, held]) });
  assert.equal(compatible.total, 2);
  assert.equal(compatible.sources.rolimons.matchedAds, 1);
  assert.equal(compatible.sources.routility.matchedAds, 1);
  assert.equal(compatible.records[0].provider, "routility");
  assert.deepEqual(compatible.records[0].inventoryCompatibility, { requiresUnknownHolds: false });
  const compatibleNext = await ads({ ...inventoryFilters, myAssets: myAssets([known, unknown, held]),
    snapshotId: compatible.snapshotId, page: 2 });
  assert.deepEqual(compatibleNext.records.map(({ provider, adId }) => [provider, adId]), [["rolimons", "4"]]);
  assert.equal((await ads({ ...inventoryFilters, myAssets: myAssets([unknown]), page: 2,
    snapshotId: compatible.snapshotId })).status, "snapshot_query_mismatch");
  assert.equal((await ads({ ...inventoryFilters, myAssets: [] })).total, 0);

  const repeatedRequest = { offeredItems: ["8766"] };
  const mixedAsset = { assetId: "25", copies: [{ uaid: "904", holdStatus: "no_reported_hold" }] };
  assert.equal((await ads({ ...repeatedRequest, myAssets: myAssets([known, held]) })).total, 0);
  assert.equal((await ads({ ...repeatedRequest, myAssets: myAssets([known, known], [mixedAsset]) })).total, 0);
  const matchesInventory = await ads({ ...repeatedRequest, myAssets: myAssets([known, unknown], [mixedAsset]) });
  assert.deepEqual(matchesInventory.records.map(({ adId, inventoryCompatibility }) =>
    [adId, inventoryCompatibility.requiresUnknownHolds]), [["repeated", true], ["mixed", false]]);

  const discover = (args) => call(discoveryTool, { myUserId: "1", ...args });
  const named = await discover({ partnerUsername: "@ADONLY" });
  assert.equal(named.mode, "named_partner");
  assert.equal(named.myInventory.totalCopies, 3);
  assert.deepEqual(named.partners.map(({ userId, username, availability }) => [userId, username, availability]),
    [["16", "AdOnly", "items_observed"]]);
  assert.deepEqual(named.partners[0].inventory.assets.map(({ assetId }) => assetId), ["27", "28"]);
  assert.equal(named.partners[0].ads[0].preference.itemCoverage, "all");
  assert.equal(named.partners[0].ads[0].requested.robux, 10);
  const fromSnapshots = await call(outboundTool, {
    myAssets: named.myInventory.assets, partnerAssets: named.partners[0].inventory.assets,
    targetAssetId: "27", pricesByAssetId: { 9: 30, 25: 80, 27: 100 }, maxOverpay: 12,
  });
  assert.deepEqual(fromSnapshots.candidates[0].receive.items, [{ id: "27", uaid: "716" }]);
  assert.equal((await discover({ partnerUsername: "Duplicate" })).status, "ambiguous");
  assert.equal((await discover({ partnerUsername: "FixtureTrader" })).status, "same_account");
  const privatePartner = await discover({ partnerUserId: "2", targetAssetId: "27" });
  assert.equal(privatePartner.partners[0].inventory.status, "private");
  assert.equal(privatePartner.partners[0].ads[0].preference.itemCoverage, "all");

  const targetFirst = await discover({ targetAssetId: "27", ownerPages: 3 });
  assert.equal(targetFirst.mode, "target_first");
  assert.deepEqual(targetFirst.partners.map(({ userId, availability }) => [userId, availability]), [
    ["16", "target_observed"], ["11", "target_observed"], ["15", "unknown_hold"],
    ["2", "unconfirmed"], ["12", "reported_hold"], ["13", "not_observed"],
  ]);
  const [adOnly, bothSources] = targetFirst.partners;
  assert.deepEqual(adOnly.inventory.assets.map(({ assetId }) => assetId), ["27"]);
  assert.deepEqual(adOnly.ownerCopies, []);
  assert.equal(bothSources.ownerCopies.length, 1);
  assert.equal(bothSources.ads[0].provider, "routility");
  assert.deepEqual(bothSources.ads[0].preference, { itemCoverage: "some", requestedItems: [
    { assetId: "25", quantity: 2, observedCopiesWithoutReportedHold: 1 },
  ] });
  assert.deepEqual(targetFirst.coverage.ownerPages.map(({ hiddenCopiesOnPage, hasMore }) => [hiddenCopiesOnPage, hasMore]),
    [[1, true], [0, true], [0, false]]);
  assert.equal(targetFirst.coverage.ads.withoutUserId, 1);
  assert.equal(targetFirst.coverage.ads.partial, true);
  const bounded = await discover({ targetAssetId: "27", ownerPages: 2, inventoryLimit: 2 });
  assert.deepEqual(bounded.partners.map(({ userId }) => userId), ["16", "2"]);
  assert.equal(bounded.coverage.uncheckedAccounts, 3);
  assert.equal(bounded.coverage.ownerPages.at(-1).hasMore, true);
  const ownerOutage = await discover({ targetAssetId: "999" });
  assert.equal(ownerOutage.status, "ok");
  assert.equal(ownerOutage.coverage.ownerPages[0].reason, "rate_limited");
  assert.equal(ownerOutage.coverage.ads.sources.routility.status, "unavailable");
  assert.deepEqual(ownerOutage.partners, []);
  for (const args of [{}, { partnerUserId: "16", partnerUsername: "AdOnly", targetAssetId: "27" }]) {
    assert.equal((await client.callTool({ name: discoveryTool, arguments: { myUserId: "1", ...args } })).isError, true);
  }

  for (const [series, key, value, total] of [
    ["rolimons_sales", "price", 12345, 1], ["rolimons_value_changes", "after", 12000, 1], ["roblox_resale", "volume", 4, 3],
  ]) {
    const data = await call("get_market_history", { id: assetId, series, limit: 1 });
    assert.equal(data.records[0][key], value);
    assert.equal(data.hasMore, total > 1);
    assert.equal(data.total, total);
    assert.deepEqual(data.summary.windows.map(({ days }) => days), [7, 30]);
    assert.deepEqual(data.summary.momentum, profile.momentum);
    assert.deepEqual(data.summary.historicalSalePriceRisk, profile.historicalSalePriceRisk);
    assert.ok(data.summary.asOf);
  }
  const resale = await call("get_market_history", { id: assetId, series: "roblox_resale" });
  assert.deepEqual(resale.records.map(({ volume }) => volume), [4, null, 0]);
  const trades = await call("get_trade_observations", { assetId });
  assert.equal(trades.evidenceType, "ownership_transfer_observation");
  assert.equal(trades.trades[0].inferred, false);
  assert.equal(trades.trades[0].sideA[0].valueThen, null);
  assert.equal(trades.trades[0].sideB[0].valueThen, 0);
  assert.equal("user_a_id" in trades.trades[0], false);
  assert.equal(trades.range, "all");
  const recentTrades = await call("get_trade_observations", { assetId, range: "30d", page: 2 });
  assert.equal(recentTrades.range, "30d");
  assert.equal(recentTrades.hasMore, true);
  assert.equal(recentTrades.trades[0].tradeId, "swap-20");

  const [copyByUaid, copyByInstance] = await Promise.all([
    call("get_copy_history", { uaid, limit: 1 }),
    call("get_copy_history", { collectibleInstanceId: collectibleInstanceId.toUpperCase() }),
  ]);
  assert.deepEqual(copyByUaid.copy, {
    uaid, collectibleInstanceId, assetId, name: "Silver King of the Night", serial: "42",
  });
  assert.deepEqual(copyByInstance.copy, copyByUaid.copy);
  assert.equal(copyByUaid.source, `https://routility.io/web/uaid/${uaid}`);
  assert.equal(copyByInstance.source, `https://routility.io/web/ciiid/${collectibleInstanceId}`);
  assert.equal(copyByUaid.total, 3);
  assert.equal(copyByUaid.hasMore, true);
  assert.deepEqual(copyByUaid.records, [{ at: "2025-11-22T00:00:00.000Z", hidden: true }]);
  assert.deepEqual(copyByUaid.currentOwner, copyByUaid.records[0]);
  const nextCopyPage = await call("get_copy_history", { uaid, page: 2, limit: 1 });
  assert.deepEqual(nextCopyPage.records, [{
    at: "2025-11-21T00:00:00.000Z", ownerId: "9007199254740995", username: "EarlierOwner", previousOwner: true,
  }]);
  assert.equal(copyByInstance.hasMore, false);
  assert.equal(copyByInstance.records.length, 3);
  assert.equal(urls.filter((url) => url === copyByUaid.source).length, 1);
  assert.deepEqual(copyByUaid.copyRisk, {
    ownership: { status: "ok", source: 0, timestamps: 2, ambiguousOrHiddenTimestamps: 1, hasMore: false },
    reports: { status: "unsupported_uaid" }, flags: [],
  });
  assert.deepEqual(nextCopyPage.copyRisk, copyByUaid.copyRisk);
  assert.deepEqual(copyByInstance.copyRisk, copyByUaid.copyRisk);
  const withoutUaid = await call("get_copy_history", { collectibleInstanceId: instanceWithoutUaid });
  assert.equal(withoutUaid.copyRisk.reports.status, "no_uaid");
  assert.equal(withoutUaid.sources.length, 1);
  assert.ok(!urls.includes("https://rotility.com/api/ext/stolen"));
  assert.equal((await call("get_copy_history", { uaid: "777" })).status, "not_found");
  const unavailableHistory = await call("get_copy_history", { uaid: "888" });
  assert.equal(unavailableHistory.httpStatus, 429);
  assert.equal(unavailableHistory.copyRisk.ownership.status, "unavailable");
  assert.equal(unavailableHistory.copyRisk.reports.status, "no_match");
  assert.equal(unavailableHistory.sources[unavailableHistory.copyRisk.ownership.source].httpStatus, 429);
  assert.equal((await call("get_copy_history", { uaid: "999" })).status, "unavailable");
  const callsBeforeInvalid = urls.length;
  for (const args of [{}, { uaid, collectibleInstanceId }, { collectibleInstanceId: uaid }, { uaid: 42 },
    { uaid, limit: 51 }]) {
    const result = await client.callTool({ name: "get_copy_history", arguments: args });
    assert.equal(result.isError, true);
  }
  assert.equal(urls.length, callsBeforeInvalid);

  const biaLookup = { query: "BIA", limit: 30 };
  const biaSearches = () => urls.filter((url) => url.includes("discord.com/api/")).map((url) => {
    const params = new URL(url).searchParams;
    return [params.get("content"), params.get("offset")];
  });
  const biaFirst = await call("get_trade_proofs", biaLookup);
  assert.deepEqual(biaSearches().slice(-3), [["BIA", "0"], ["BIA", "25"], [biaName, "0"]]);
  assert.deepEqual(biaFirst.records.map(({ postId }) => postId), biaPostIds.slice(1).reverse());
  assert.equal(biaFirst.providerCount, 31);
  assert.equal(biaFirst.hasMore, true);
  const biaSecond = await call("get_trade_proofs", { ...biaLookup, page: 2 });
  assert.deepEqual(biaSecond.records.map(({ postId }) => postId), [biaPostIds[0]]);
  assert.equal(biaSecond.hasMore, false);

  const proofArgs = { id: assetId };
  const live = await call("get_trade_proofs", { query: " SKOTN ", limit: 1 });
  assert.match(live.instanceId, /^[0-9a-f-]{36}$/);
  assert.deepEqual(live.item, { id: assetId, kind: "asset" });
  assert.equal(live.evidenceType, "discord_proof_post");
  assert.deepEqual(live.proofOrigin, { name: proofChannelName, url: link.slice(0, link.lastIndexOf("/")) });
  assert.equal(live.providerCount, 2);
  assert.equal(live.total, 2);
  assert.equal(live.hasMore, true);
  assert.equal(live.records[0].postId, "1450000001000000000");
  assert.equal(live.records[0].content, tradeCaption);
  assert.equal(live.records[0].direction, undefined);
  const older = await call("get_trade_proofs", { ...proofArgs, limit: 1, page: 2 });
  assert.equal(older.hasMore, false);
  assert.equal(older.records[0].postId, postId);
  assert.equal(older.records[0].discordUrl, link);
  assert.equal(older.records[0].content, tradeCaption);
  assert.deepEqual(older.records[0].attachments, [attachment]);
  assert.deepEqual(older.records[0].attachmentLinks, [{ attachment, imageUrl: cdnUrl(imageId) }]);
  assert.deepEqual(older.records[0].reviewed.direction, ["upgrade", "downgrade"]);

  const indexedProofs = (item, page = 1) => tradeProofs(proofs, item, { page, limit: 1, includeComparableProofs: true },
    readLiveProofs, { readAliases, screenshots });
  const parsed = await indexedProofs({ kind: "asset", id: assetId }, 2);
  const [screenshot] = parsed.records[0].screenshots;
  const storedScreenshot = screenshot;
  assert.equal(screenshot.status, "indexed");
  assert.equal(screenshot.tradeId, "777001");
  const { overpayStats: parsedStats, ...parsedGroups } = parsed.comparableProofs;
  assert.deepEqual(parsedGroups, { total: 2, evidenceCount: 2, conflictingGroups: 0, records: [
    { representative: { postId, reviewed: true }, evidence: [{ postId, reviewed: true }],
      overpay: null, reason: "unknown_robux_or_fee" },
    { representative: { postId, attachment }, evidence: [{ postId, attachment }], tradeId: "777001", overpay: 24050 },
  ] });
  assert.ok(Date.parse(parsedStats.priceAsOf) > 0);
  assert.deepEqual(parsedStats, {
    priceBasis: "current_rolimons_value_or_rap", perspective: "side_giving_lookup_item_after_robux_fee",
    priceAsOf: parsedStats.priceAsOf, sampleSize: 1, unpricedCount: 1,
    median: 24050, range: [24050, 24050], lowballCount: 0, lowballFrequency: 0,
  });
  assert.equal(screenshot.priceBasis, "screenshot");
  assert.equal(screenshot.baskets[0][0].quantity, 2);
  assert.deepEqual(screenshot.baskets[1].map(({ kind, id }) => [kind, id]), [["bundle", "12345"], ["asset", "10"]]);
  assert.equal(screenshot.baskets[1][1].serial, "3");
  assert.deepEqual(screenshot.afterFees, {
    robux: [
      { amount: 20, basis: "offered", offered: 20, credited: 14 },
      { amount: 100, basis: "offered", offered: 100, credited: 70 },
    ],
    netRobux: [50, -86], creditedDifference: 56, netRap: [2050, -2086], netValue: [1050, -1086],
    netDisplayedPrice: [2050, -2086],
  });
  for (const [kind, id] of [["asset", "10"], ["asset", "44444"], ["bundle", "12345"]]) {
    const result = await indexedProofs({ kind, id });
    assert.equal(result.discord.status, "ok");
    assert.equal(result.total, 1);
    assert.deepEqual(result.records[0].screenshots, [screenshot]);
  }
  const restored = await tradeProofs(null, { kind: "asset", id: "44444" }, { page: 1, limit: 1 },
    readLiveProofs, { readAliases: async () => null, screenshots });
  assert.deepEqual(restored.records[0].screenshots, [storedScreenshot]);
  const legacyAttachment = "https://nevos-extension.com/api/proofs/images/123456";
  await writeFile(path.join(indexDirectory, `${postId}-123456.json`), JSON.stringify({ ...saved, tradeId: undefined, attachment: legacyAttachment }));
  const migrated = await createScreenshotIndex(indexDirectory);
  const { tradeId: _tradeId, ...legacyScreenshot } = storedScreenshot;
  assert.deepEqual(migrated.forPost(postId), [{ ...legacyScreenshot, attachment: legacyAttachment }, storedScreenshot]);

  await writeFile(repostFile, JSON.stringify({ ...saved, postId: newerId, attachment: partialAttachment,
    evidenceSha256: "a".repeat(64) }));
  await writeFile(separateFile, JSON.stringify({ ...saved, postId: newerId, attachment: unavailableAttachment,
    tradeId: undefined, evidenceSha256: "b".repeat(64),
    payments: [{ amount: 25000, basis: "offered" }, saved.payments[1]] }));
  const reposted = await createScreenshotIndex(indexDirectory);
  const groupedPage = (page) => tradeProofs(proofs, { kind: "asset", id: assetId },
    { page, limit: 1, includeComparableProofs: true }, readLiveProofs, { readAliases, screenshots: reposted });
  const [firstGroupPage, secondGroupPage] = await Promise.all([groupedPage(1), groupedPage(2)]);
  assert.deepEqual(firstGroupPage.records.map(({ postId }) => postId), [newerId]);
  const { overpayStats: firstStats, ...firstGroups } = firstGroupPage.comparableProofs;
  assert.deepEqual(firstGroups, { total: 3, evidenceCount: 5, conflictingGroups: 0, records: [
    { representative: { postId: newerId, attachment: partialAttachment }, tradeId: "777001", evidence: [
      { postId: newerId, attachment: partialAttachment },
      { postId, attachment: legacyAttachment },
      { postId, attachment },
    ], overpay: 24050 },
    { representative: { postId: newerId, attachment: unavailableAttachment },
      evidence: [{ postId: newerId, attachment: unavailableAttachment }], overpay: -930 },
  ] });
  assert.deepEqual(secondGroupPage.comparableProofs.records, [
    { representative: { postId, reviewed: true }, evidence: [{ postId, reviewed: true }],
      overpay: null, reason: "unknown_robux_or_fee" },
  ]);
  assert.deepEqual(firstStats, { ...parsedStats, sampleSize: 2, median: 11560, range: [-930, 24050],
    lowballCount: 1, lowballFrequency: 0.5 });
  assert.deepEqual(secondGroupPage.comparableProofs.overpayStats, firstStats);
  const contradictory = { ...storedScreenshot, tradeId: "777002" };
  const { overpayStats: emptyStats, ...contradictoryGroups } = await comparableProofGroups(
    [{ postId }], new Set([postId]), [`asset:${assetId}`], { forPost: () => [storedScreenshot, contradictory] });
  assert.deepEqual(contradictoryGroups, {
    total: 0, evidenceCount: 2, conflictingGroups: 1, records: [],
  });
  assert.deepEqual(emptyStats, { ...parsedStats, sampleSize: 0, unpricedCount: 0,
    median: null, range: null, lowballFrequency: null });
  const even = { ...storedScreenshot, tradeId: undefined, evidenceSha256: "c".repeat(64),
    afterFees: proofRobux(storedScreenshot.baskets, [{ amount: 24070, basis: "offered" }, saved.payments[1]]) };
  const changedAmount = { ...even, tradeId: storedScreenshot.tradeId };
  const statsFor = async (images) => (await comparableProofGroups([{ postId }], new Set([postId]),
    ["bundle:12345"], { forPost: () => images })).overpayStats;
  const evenSample = await comparableProofGroups([{ postId }], new Set([postId]), [`asset:${assetId}`],
    { forPost: () => [storedScreenshot, even] });
  assert.deepEqual(evenSample.overpayStats, { ...parsedStats, sampleSize: 2, unpricedCount: 0,
    median: 12025, range: [0, 24050] });
  assert.deepEqual(await statsFor([storedScreenshot]), { ...parsedStats, unpricedCount: 0,
    median: -24086, range: [-24086, -24086], lowballCount: 1, lowballFrequency: 1 });
  assert.deepEqual(await statsFor([storedScreenshot, changedAmount]), { ...emptyStats, unpricedCount: 1 });

  const context = await call("get_trade_context", {
    give: { items: ["SKOTN", { query: "Silver King of the Night", uaid }], robux: 100 },
    receive: { items: ["9"], robux: 300 }, tradeId: "123", proofLimit: 2, ownershipLimit: 2,
  });
  const givenKey = `asset:${assetId}`;
  assert.deepEqual(context.items[givenKey].profile.tradeDemand, demand);
  assert.deepEqual(context.communityDiscussions.items[givenKey].postIds, [discussionId]);
  const publicContext = await publicClient.callTool({ name: "get_trade_context", arguments: {
    give: { items: ["SKOTN"] }, proofLimit: 0,
  } });
  assert.deepEqual(publicContext.structuredContent.communityDiscussions.items[givenKey].postIds, [discussionId]);
  const withoutDiscussion = await call("get_trade_context", { give: { items: [assetId] }, proofLimit: 0, discussionLimit: 0 });
  assert.equal("communityDiscussions" in withoutDiscussion, false);
  assert.deepEqual(Object.keys(context.items), [givenKey, "asset:9"]);
  assert.equal(context.give.totalRap, 20100);
  assert.equal(context.give.totalValue, 24100);
  assert.equal(context.receive.effectiveRobux, 210);
  assert.equal(context.receive.totalValue, 22210);
  assert.deepEqual(context.nominalWL, { rap: 2110, value: -1890 });
  assert.equal(context.items["asset:9"].valueBasis, "rap");
  assert.deepEqual(context.items[givenKey].robloxResellerDepth, depth);
  assert.deepEqual(context.items[givenKey].profile.valuations, profile.valuations);
  assert.equal(context.items["asset:9"].profile.valuations.rolimons.status, "unassigned");
  assert.equal(context.items["asset:9"].profile.valuations.routility.status, "not_found");
  assert.equal(context.items["asset:9"].profile.rap.amount, 22000);
  assert.deepEqual(context.items["asset:9"].robloxResellerDepth, unvaluedStats.robloxResellerDepth);
  assert.equal(urls.filter((url) => url.startsWith(depth.source)).length, 2);
  assert.equal(context.items[givenKey].sales.records[0].price, 12345);
  assert.equal(context.items[givenKey].robloxResale.records[0].volume, 4);
  assert.equal(context.sources[context.items[givenKey].sources.rolimonsDailySales].httpStatus, 403);
  assert.equal(context.items[givenKey].sources.rolimons, context.items["asset:9"].sources.rolimons);
  assert.equal(context.give.items[0].copy, undefined);
  assert.equal(context.give.items[1].copy.collectibleInstanceId, collectibleInstanceId);
  assert.equal(context.ownership[uaid].records.filter(({ hidden }) => hidden).length, 1);
  assert.equal(context.ownership[uaid].records[0].current, true);
  assert.equal(context.ownership[uaid].hasMore, true);
  assert.equal(context.ownership[uaid].records.length, 2);
  assert.equal(context.give.items[1].copyRisk.ownership.status, "ok");
  assert.equal(context.give.items[1].copyRisk.ownership.latestVisibleOwnerChange, undefined);
  assert.equal(context.give.items[1].copyRisk.ownership.ambiguousOrHiddenTimestamps, 1);
  assert.equal(context.give.items[1].copyRisk.reports.status, "unsupported_uaid");
  assert.deepEqual(context.give.items[1].copyRisk.flags, []);
  assert.equal(context.sources[context.tradeLookup].reason, "requires_authorized_roblox_session");
  assert.equal(Object.keys(context.proofs).length, 2);
  assert.deepEqual(context.proofOrigin, live.proofOrigin);
  assert.equal(context.proofs[postId].discordUrl, link);
  assert.deepEqual(context.proofs[postId].screenshots, [storedScreenshot]);
  assert.deepEqual(context.proofs[postId].discord.attachmentLinks, [{ attachment, imageUrl: cdnUrl(imageId) }]);
  assert.deepEqual(context.items[givenKey].proofs.postIds, context.items["asset:9"].proofs.postIds);

  const byCopy = await call("get_trade_context", {
    give: { items: [{ collectibleInstanceId }] }, receive: { items: [{ query: "OL" }] }, proofLimit: 0,
  });
  assert.equal(byCopy.give.items[0].item, givenKey);
  assert.equal(byCopy.give.items[0].copy.uaid, uaid);
  assert.equal(byCopy.receive.items[0].resolution, "ambiguous");
  assert.equal(byCopy.nominalWL.rap, null);
  assert.equal(byCopy.ownership, undefined);
  assert.equal(byCopy.proofs, undefined);
  assert.equal(byCopy.comparableOverpay, undefined);

  const iceValk = await call("get_trade_context", {
    give: { items: [" iCe VALK ", "IV"] }, receive: { items: ["Ice Valkyrie"] },
    proofLimit: 0, discussionLimit: 0,
  });
  const iceValkKey = `asset:${iceValkId}`;
  assert.deepEqual(iceValk.give.items.map(({ item }) => item), [iceValkKey, iceValkKey]);
  assert.equal(iceValk.receive.items[0].item, iceValkKey);
  assert.deepEqual(iceValk.nominalWL, { rap: -100000, value: -120000 });
  assert.equal(iceValk.give.knownTotals, undefined);

  const partialNames = await call("get_trade_context", {
    give: { items: ["Black Iron", "Limited"] },
    receive: { items: ["Ice Valk", { query: "missing item", quantity: 2 }], robux: 100 },
    proofLimit: 0, discussionLimit: 0,
  });
  assert.equal(partialNames.give.items[0].resolution, "partial_match");
  assert.deepEqual(partialNames.give.items[0].matches, [{ id: biaId, kind: "asset", name: biaName }]);
  assert.equal(partialNames.give.items[1].resolution, "partial_match");
  assert.equal(partialNames.give.items[1].matches[0].id, "9");
  assert.equal(partialNames.receive.items[1].resolution, "not_found");
  assert.equal(partialNames.receive.totalRap, null);
  assert.equal(partialNames.receive.totalValue, null);
  assert.deepEqual(partialNames.receive.knownTotals, {
    itemRap: 100000, itemValue: 120000, totalRap: 100070, totalValue: 120070,
    missingRapCopies: 2, missingValueCopies: 2,
  });
  assert.deepEqual(partialNames.nominalWL, { rap: null, value: null });

  const screened = await call("get_trade_context", {
    give: { items: [{ id: assetId, uaid: "501" }, { id: assetId, uaid: "503" }] },
    receive: { items: [{ id: assetId, uaid: "502" }, { id: assetId, uaid: "504" },
      { id: assetId, uaid: "888" }, { id: assetId, uaid: "505" }] }, proofLimit: 0, discussionLimit: 0,
  });
  assert.equal(screened.ownership, undefined);
  assert.deepEqual(Object.keys(screened.items), [givenKey]);
  assert.equal(screened.items[givenKey].profile.copyRisk, undefined);
  const active = screened.give.items[0].copyRisk;
  assert.equal(active.ownership.status, "ok");
  const ownerSource = screened.sources[active.ownership.source];
  assert.equal(ownerSource.url, "https://routility.io/web/uaid/501");
  assert.deepEqual(active.ownership.latestVisibleOwnerChange, {
    earlierObservedAt: "2025-11-22T04:00:00.000Z", laterObservedAt: "2025-11-22T06:00:00.000Z",
  });
  assert.deepEqual(active.flags, [
    { type: "active_stolen_report", url: "https://rotility.com/stolen/31", source: active.reports.source },
  ]);
  assert.equal(screened.give.items[1].copyRisk.reports.status, "item_mismatch");
  assert.deepEqual(screened.give.items[1].copyRisk.flags, []);
  const [disputed, unlisted, missingOwnership, observationsOnly] = screened.receive.items.map(({ copyRisk }) => copyRisk);
  assert.deepEqual(disputed.flags, [
    { type: "disputed_stolen_report", url: "https://rotility.com/stolen/32", source: active.reports.source },
  ]);
  assert.equal(unlisted.reports.status, "no_match");
  assert.equal(unlisted.ownership.ambiguousOrHiddenTimestamps, 1);
  assert.equal(unlisted.ownership.latestVisibleOwnerChange, undefined);
  assert.deepEqual(unlisted.flags, []);
  assert.equal(missingOwnership.ownership.status, "unavailable");
  assert.equal(missingOwnership.reports.status, "no_match");
  assert.equal(screened.sources[missingOwnership.ownership.source].httpStatus, 429);
  assert.equal(observationsOnly.reports.status, "no_match");
  assert.deepEqual(observationsOnly.ownership.latestVisibleOwnerChange, active.ownership.latestVisibleOwnerChange);
  assert.deepEqual(observationsOnly.flags, []);

  const standaloneRisks = await Promise.all([
    { uaid: "501", page: 26, limit: 1 },
    { collectibleInstanceId: reportedInstanceId },
    { uaid: "502" }, { uaid: "503" }, { uaid: "504" },
  ].map((args) => call("get_copy_history", args)));
  assert.equal(standaloneRisks[0].records[0].ownerId, "101");
  assert.equal(standaloneRisks[0].hasMore, false);
  assert.equal(standaloneRisks[0].copyRisk.ownership.hasMore, true);
  assert.equal(standaloneRisks[1].copy.uaid, "501");
  const riskWithSources = ({ ownership, reports, flags }, sources) => ({
    ownership: { ...ownership, source: sources[ownership.source] },
    reports: { ...reports, source: sources[reports.source] },
    flags: flags.map((flag) => ({ ...flag, source: sources[flag.source] })),
  });
  for (const [index, risk] of [active, active, disputed, screened.give.items[1].copyRisk, unlisted].entries()) {
    const standalone = standaloneRisks[index];
    const expected = riskWithSources(risk, screened.sources);
    if (index === 1) {
      assert.equal(standalone.sources[0].url, `https://routility.io/web/ciiid/${reportedInstanceId}`);
      expected.ownership.source = standalone.sources[0];
    }
    assert.deepEqual(riskWithSources(standalone.copyRisk, standalone.sources), expected);
  }
  assert.equal(urls.filter((url) => url === "https://rotility.com/api/ext/stolen").length, 1);

  const mismatch = await call("get_trade_context", {
    give: { items: [{ id: "9", uaid }] }, receive: { items: [{ id: "777" }] }, proofLimit: 0, ownershipLimit: 1,
  });
  assert.equal(mismatch.give.items[0].copyStatus, "mismatch");
  assert.deepEqual(mismatch.give.items[0].copyRisk.flags, []);
  assert.equal(mismatch.give.items[0].copyRisk.reports.status, "copy_identity_unverified");
  assert.deepEqual(mismatch.ownership, {});
  assert.equal(mismatch.receive.totalRap, null);
  assert.equal(mismatch.nominalWL.value, null);
  assert.equal(mismatch.items["asset:777"].robloxResellerDepth.status, "unavailable");
  assert.equal(mismatch.items["asset:777"].robloxResellerDepth.lowestAskVsRapPercent, null);

  const onlyTradeId = await call("get_trade_context", { tradeId: "123" });
  assert.equal(onlyTradeId.give, null);
  assert.equal(onlyTradeId.receive, null);
  assert.equal(onlyTradeId.nominalWL.value, null);
  assert.equal(urls.some((url) => url.includes("trades.roblox.com")), false);
  for (const args of [{}, { proofLimit: 11 }, { give: { items: [{ id: assetId, quantity: 2, uaid }] } },
    { give: { items: [{ id: assetId, quantity: 4 }, "SKOTN"] } }]) {
    assert.equal((await client.callTool({ name: "get_trade_context", arguments: args })).isError, true);
  }
  const beforeInvalidLookups = urls.length;
  assert.equal((await call("get_trade_proofs", { ...proofArgs, kind: "bundle" })).discord.reason, "no_item_search_terms");
  assert.equal((await call("get_trade_proofs", { query: "missing item" })).status, "not_found");
  for (const args of [{}, { ...proofArgs, query: "SKOTN" }]) {
    assert.equal((await client.callTool({ name: "get_trade_proofs", arguments: args })).isError, true);
  }
  assert.equal(urls.length, beforeInvalidLookups);

  for (const [failure, reason, status] of [
    ["invalid", "invalid_proof_response", 200], ["empty", undefined, undefined],
    ["403", "http_error", 403], ["network", "request_failed", undefined],
    ["timeout", "timeout", undefined], ["429", "rate_limited", 429],
  ]) {
    discordFailure = failure;
    const fallback = await call("get_trade_proofs", proofArgs);
    assert.equal(fallback.instanceId, live.instanceId);
    assert.equal(fallback.evidenceType, "reviewed_screenshot");
    assert.equal(fallback.discord.reason, reason);
    assert.equal(fallback.discord.httpStatus, status);
    assert.equal(JSON.stringify(fallback).includes(proofToken), false);
    assert.equal(fallback.total, 1);
    assert.deepEqual(fallback.records[0].robux, [0, null]);
    assert.equal(fallback.records[0].source, link);
    assert.deepEqual(fallback.records[0].direction, ["upgrade", "downgrade"]);
  }
  const requestCount = urls.length;
  const beyond = await call("get_trade_proofs", { ...proofArgs, page: 2, limit: 1 });
  assert.equal(beyond.discord.reason, "rate_limited");
  assert.deepEqual(beyond.records, []);
  assert.equal(urls.length, requestCount);
  const reviewedContext = await call("get_trade_context", {
    give: { items: [{ id: assetId, quantity: 2 }] }, receive: { items: ["Other Limited"] },
  });
  assert.deepEqual(Object.keys(reviewedContext.proofs), [postId]);
  assert.deepEqual(reviewedContext.proofs[postId].reviewed.robux, [0, null]);
  assert.equal(reviewedContext.comparableOverpay.proposedOverpay, -2000);
  assert.equal(reviewedContext.comparableOverpay.comparableCount, 1);
  assert.equal(reviewedContext.comparableOverpay.sampleSize, 0);
  assert.equal(reviewedContext.comparableOverpay.median, null);
  assert.equal(reviewedContext.comparableOverpay.samples[0].reason, "unknown_robux_or_fee");
  assert.equal(reviewedContext.comparableOverpay.diagnostics.pricingFailures, 1);
  assert.equal(reviewedContext.comparableOverpay.tradeFrequency.windows[0].observedTrades, 1);
  assert.equal(reviewedContext.comparableOverpay.historicalOverpay.sampleSize, 0);
  assert.equal(reviewedContext.comparableOverpay.historicalOverpay.unpricedCount, 1);
  assert.equal(reviewedContext.comparableOverpay.historicalOverpay.samples[0].reason, "unknown_robux_or_fee");
  assert.equal(reviewedContext.items["asset:9"].proofs.postIds[0], postId);
  assert.equal(reviewedContext.sources[reviewedContext.items["asset:9"].proofs.discord].httpStatus, 429);
  const pricedContext = await call("get_trade_context", {
    give: { items: [{ id: fedoraId, quantity: 2 }] }, receive: { items: [iceValkId] }, discussionLimit: 0,
  });
  const benchmark = pricedContext.comparableOverpay;
  assert.equal(benchmark.median, 96040);
  assert.equal(benchmark.tradeFrequency.windows[1].observedTrades, 1);
  assert.equal(benchmark.historicalOverpay.sampleSize, 1);
  assert.equal(benchmark.historicalOverpay.median, 10040);
  assert.equal(benchmark.historicalOverpay.samples[0].postId, pricedPostId);
  assert.equal(benchmark.historicalOverpay.sources[`asset:${fedoraId}`].status, "ok");
  assert.equal(pricedContext.items[`asset:${fedoraId}`].profile.historicalOverpay, undefined);
  assert.equal((await client.callTool({ name: "get_item_stats", arguments: { id: "https://example.com" } })).isError, true);
  assert.equal((await originalFetch(endpoint, { method: "POST", headers: { Origin: "https://example.com" } })).status, 403);
});

test("trade context OP benchmarks match a CF downgrade, deduplicate proofs, and report exclusions", async () => {
  const now = Date.parse("2026-12-02T00:00:00Z");
  const at = "2026-11-25T00:00:00Z";
  const item = (id, quantity = 1, kind = "asset") => ({ kind, id, quantity });
  const [focal, filler, other] = [item("1029025"), item("2"), item("3", 1, "bundle")];
  const offered = [focal];
  const requested = [item("2", 2)];
  const proof = (baskets, robux, hash, extra) => ({
    baskets, completedAtReported: at, evidenceSha256: [hash],
    afterFees: proofRobux(baskets, robux.map((amount) => ({ amount, basis: "offered" }))),
    ...extra,
  });
  const exact = proof([[filler, filler], [focal]], [100, 20], "exact");
  const focalMatch = proof([[other, filler], [focal]], [0, 0], "focal");
  const indexed = { ...focalMatch, status: "indexed", evidenceSha256: "focal", postedAt: at, attachment: "image" };
  const proofRecords = new Map([
    ["exact", { reviewed: exact }],
    ["focal", { screenshots: [indexed] }],
    ["repost", { screenshots: [indexed] }],
    ["wrong-shape", { reviewed: proof([[focal], [filler]], [0, 0], "swap") }],
    ["old", { reviewed: proof([offered, requested], [0, 0], "old", { completedAtReported: "2026-10-01" }) }],
    ["self", { reviewed: proof([offered, requested], [0, 0], "self", { tradeId: "42" }) }],
    ["caption-only", { postedAt: at, content: "3000 OP" }],
  ]);
  const side = (basket, robux) => ({ robux, items: basket.map(({ kind, id, quantity }) =>
    ({ item: `${kind}:${id}`, quantity })) });
  const feed = new Map([
    ["asset:1029025", { value: 1000, rap: 999, checkedAt: now }],
    ["asset:2", { value: null, rap: 475, checkedAt: now }],
    ["bundle:3", { value: 625, checkedAt: now }],
  ]);
  const args = { given: side(offered, 0), received: side(requested, 100), proofRecords, feed, tradeId: "42", now };
  const reads = [];
  const readHistory = async ({ id }) => {
    reads.push(id);
    const time = Date.parse("2026-11-01");
    const value = id === focal.id ? 1000 : 575;
    return { status: "ok", changes: [{ time, after: value }] };
  };
  const stats = await comparableOverpay({ ...args, readHistory });
  assert.equal(stats.proposedOverpay, 20);
  assert.equal(stats.comparableCount, 2);
  assert.equal(stats.sampleSize, 2);
  assert.deepEqual(stats.diagnostics, { candidatesFound: 7, wrongTradeShape: 0, unparsedProofs: 1,
    pricingFailures: 0, outsideWindow: 1, excludedTradePosts: 1 });
  assert.equal(stats.median, 50);
  assert.deepEqual(stats.range, [0, 100]);
  assert.deepEqual(stats.quartiles, [25, 75]);
  assert.equal(stats.nearby.sampleSize, 1);
  assert.deepEqual(stats.nearby.samples.map(({ postId, match, overpay }) => [postId, match, overpay]),
    [["wrong-shape", "shared_main_items", -525]]);
  assert.deepEqual(stats.samples.map(({ match, overpay, dateBasis }) => [match, overpay, dateBasis]), [
    ["exact_baskets", 0, "reported_completion"], ["same_focal_item_and_shape", 100, "discord_post"],
  ]);
  assert.deepEqual(reads.toSorted(), [focal.id, filler.id]);
  assert.deepEqual(stats.tradeFrequency.windows.map(({ observedTrades, exactBasketTrades, completionDatedTrades }) =>
    [observedTrades, exactBasketTrades, completionDatedTrades]), [[0, 0, 0], [2, 1, 1]]);
  assert.equal(stats.tradeFrequency.windows[1].tradesPerDay, 2 / 30);
  assert.equal(stats.historicalOverpay.median, 200);
  assert.deepEqual(stats.historicalOverpay.range, [200, 200]);
  assert.equal(stats.historicalOverpay.samples.find(({ match }) => match === "same_focal_item_and_shape").reason,
    "missing_completion_date");

  const moreProofs = new Map(proofRecords);
  moreProofs.set("with-add", { reviewed: proof([[other, other], [focal, filler]], [0, 0], "add") });
  moreProofs.set("reversed-add-repost", { reviewed: proof([[focal, filler], [other, other]], [0, 0], "add") });
  moreProofs.set("small-counterbasket", { reviewed: proof([[focal, filler], [item("4")]], [0, 0], "small") });
  feed.set("asset:4", { value: 100, checkedAt: now });
  const recentAt = "2026-11-29T00:00:00Z";
  const recent = proof([offered, requested], [0, 50], "recent", { tradeId: "43", completedAtReported: recentAt });
  moreProofs.set("recent", { reviewed: recent });
  moreProofs.set("different-image-same-trade", { screenshots: [{ ...recent, status: "indexed",
    postedAt: recentAt, evidenceSha256: "different-image" }] });
  moreProofs.set("ambiguous-date", { reviewed: proof([offered, requested], [0, 0], "ambiguous", {
    completedAtReported: "2026-11-27",
  }) });
  for (const key of ["old", "self"]) {
    const { reviewed } = proofRecords.get(key);
    moreProofs.set(`${key}-repost`, { screenshots: [{ ...reviewed, tradeId: undefined, status: "indexed",
      postedAt: recentAt, evidenceSha256: key.toUpperCase() }] });
  }
  const changed = await comparableOverpay({ ...args, proofRecords: moreProofs, async readHistory(item) {
    const history = await readHistory(item);
    if (item.id === filler.id) history.changes.push({ time: Date.parse("2026-11-27T12:00:00Z"), after: 600 });
    return history;
  } });
  assert.equal(changed.comparableCount, 4);
  assert.equal(changed.nearby.comparableCount, 2);
  assert.deepEqual(changed.nearby.range, [-525, -225]);
  assert.equal(changed.diagnostics.wrongTradeShape, 1);
  assert.deepEqual(changed.tradeFrequency.windows.map(({ observedTrades }) => observedTrades), [2, 4]);
  assert.equal(changed.historicalOverpay.sampleSize, 2);
  assert.equal(changed.historicalOverpay.unpricedCount, 2);
  assert.equal(changed.historicalOverpay.median, 217.5);
  assert.deepEqual(changed.historicalOverpay.quartiles, [208.75, 226.25]);
  assert.deepEqual(changed.historicalOverpay.range, [200, 235]);
  assert.equal(changed.historicalOverpay.samples.find(({ postId }) => postId === "ambiguous-date").reason,
    "missing_dated_assigned_value");

  const unavailable = await comparableOverpay({ ...args, async readHistory() {
    return { status: "rate_limited", httpStatus: 429 };
  } });
  assert.equal(unavailable.sampleSize, 2);
  assert.equal(unavailable.historicalOverpay.sampleSize, 0);
  assert.equal(unavailable.historicalOverpay.range, null);
  assert.equal(unavailable.historicalOverpay.sources[`asset:${filler.id}`].status, "rate_limited");
  proofRecords.delete("exact");
  feed.delete("bundle:3");
  const unpriced = await comparableOverpay({ ...args, readHistory });
  assert.equal(unpriced.sampleSize, 0);
  assert.equal(unpriced.comparableCount, 1);
  assert.equal(unpriced.tradeFrequency.windows[1].observedTrades, 1);
  assert.equal(unpriced.samples[0].reason, "missing_market_price");
  assert.deepEqual(unpriced.diagnostics, { candidatesFound: 6, wrongTradeShape: 0, unparsedProofs: 1,
    pricingFailures: 1, outsideWindow: 1, excludedTradePosts: 1 });
});

test("community discussions pace requests by guild, retry short limits, and reuse searches", async () => {
  let activeRequest = false;
  const requestTimes = [];
  const result = { messages: [], total_results: 0 };
  const client = createCommunityDiscussionClient({ ROXOL_DISCORD_TOKEN: "fixture" }, {
    requestIntervalMs: 5,
    async request(url) {
      assert.equal(new URL(url).pathname, "/api/v9/guilds/415246288779608064/messages/search");
      assert.equal(activeRequest, false);
      activeRequest = true;
      requestTimes.push(performance.now());
      await delay(1);
      activeRequest = false;
      if (requestTimes.length === 1) {
        return new Response(null, { status: 429, headers: { "Retry-After": "0.025" } });
      }
      return Response.json(result);
    },
  });
  const query = { items: [{ name: "BIA" }], limit: 1 };
  const responses = await Promise.all([client(query), client({ ...query, limit: 2 })]);
  assert.ok(responses.every(({ sources }) => sources.length === 2 && sources.every(({ status }) => status === "ok")));
  assert.equal(requestTimes.length, 3);
  const [first, retry] = requestTimes;
  assert.ok(retry - first >= 25);
  await client(query);
  assert.equal(requestTimes.length, 3);
});

test("Discord requests rotate tokens after a 429 and keep searching with the remaining account", async () => {
  const used = [];
  const env = { ROXOL_DISCORD_TOKEN: "token-a", ROXOL_DISCORD_TOKEN_2: "token-b" };
  async function request(url, init) {
    used.push(init.headers.Authorization);
    if (init.headers.Authorization === "token-a") {
      return new Response(null, { status: 429, headers: { "Retry-After": "120" } });
    }
    const search = new URL(url).pathname.endsWith("/search");
    return search ? Response.json({ messages: [], total_results: 0 }) : Response.json([]);
  }
  const discussions = createCommunityDiscussionClient(env, { requestIntervalMs: 0, request });
  const discussion = await discussions({ items: [{ name: "BIA" }], limit: 1 });
  assert.equal(discussion.status, "ok");
  assert.ok(discussion.sources.every(({ status }) => status === "ok"));
  const proofs = createDiscordProofClient(env, {
    request, cacheMs: 0, readItemFeed: async () => new Map([["asset:1", { name: "BIA", acronym: "BIA" }]]),
  });
  const proof = await proofs({ kind: "asset", id: "1" });
  assert.equal(proof.status, "ok");
  assert.deepEqual([...new Set(used)].sort(), ["token-a", "token-b"]);
  assert.ok(used.filter((token) => token === "token-a").length >= 1);
  assert.ok(used.includes("token-b"));
  const cooled = used.length;
  await discussions({ items: [{ name: "SKOTN" }], limit: 1 });
  assert.equal(used.slice(cooled).includes("token-a"), false);
});

test("Discord requests stay rate limited only after both tokens return 429", async () => {
  const used = [];
  const client = createCommunityDiscussionClient({
    ROXOL_DISCORD_TOKEN: "token-a", ROXOL_DISCORD_TOKEN_2: "token-b",
  }, {
    requestIntervalMs: 0,
    async request(url, init) {
      used.push(init.headers.Authorization);
      return new Response(null, { status: 429, headers: { "Retry-After": "120" } });
    },
  });
  const first = await client({ items: [{ name: "BIA" }], limit: 1 });
  assert.equal(first.partial, true);
  assert.deepEqual(first.sources.map(({ httpStatus }) => httpStatus), [429, 429]);
  assert.deepEqual([...new Set(used)].sort(), ["token-a", "token-b"]);
  const cooled = used.length;
  const second = await client({ items: [{ name: "SKOTN" }], limit: 1 });
  assert.equal(second.partial, true);
  assert.deepEqual(second.sources.map(({ httpStatus }) => httpStatus), [429, 429]);
  assert.equal(used.length, cooled);
});

test("community discussions honor a long cooldown across channels in the same guild", async () => {
  const requests = [];
  const client = createCommunityDiscussionClient({ ROXOL_DISCORD_TOKEN: "fixture" }, {
    requestIntervalMs: 0,
    async request(url) {
      requests.push(url);
      return new Response(null, { status: 429, headers: { "Retry-After": "120" } });
    },
  });
  for (const name of ["BIA", "SKOTN"]) {
    const { sources, partial } = await client({ items: [{ name }], limit: 1 });
    assert.equal(partial, true);
    assert.deepEqual(sources.map(({ httpStatus }) => httpStatus), [429, 429]);
  }
  assert.equal(requests.length, 1);
});

test("standalone discussions page past repeated mentions, rank conversations, and count returned authors", async () => {
  const channelId = "495823320596480020";
  const anchorTime = Date.parse("2026-01-20T12:00:00Z");
  const message = (id, seconds, content, author, reply) => ({
    id: String(1460000000000000000n + BigInt(id)), channel_id: channelId, content, author: { id: author },
    timestamp: new Date(anchorTime + seconds * 1000).toISOString(),
    ...(reply && { message_reference: { channel_id: channelId, message_id: reply.id } }),
  });
  const parent = message(100, -5000, "Did you take the downgrade offer?", "trader-b");
  const rejected = message(101, -4900, "I passed on that CF offer because of the adds.", "trader-a", parent);
  const neighbors = [message(102, -4910, "The adds are projected.", "trader-a"),
    message(103, -4890, "Would you accept pure?", "trader-c"), message(104, -4880, "Depends on the overpay.", "trader-b")];
  const repeated = Array.from({ length: 24 }, (_, i) => message(i, -i, "CF", "trader-a"));
  const older = Array.from({ length: 9 }, (_, i) => message(30 + i, -7200 - i * 3600, "I got a CF offer", "trader-a"));
  const olderReply = message(105, -4100, "I prefer CF", "trader-b", parent);
  const hits = [...repeated, olderReply, rejected, ...older];
  const offsets = [];
  const history = [];
  const client = createCommunityDiscussionClient({ ROXOL_DISCORD_TOKEN: "fixture" }, {
    requestIntervalMs: 0,
    async request(input) {
      const url = new URL(input);
      if (url.pathname.endsWith("/search")) {
        const offset = Number(url.searchParams.get("offset"));
        offsets.push(offset);
        return Response.json({ total_results: hits.length, messages: hits.slice(offset, offset + 25).map((row) => [row]) });
      }
      const around = url.searchParams.get("around");
      history.push(around);
      if (around === rejected.id) return Response.json([neighbors[2], neighbors[1], rejected, neighbors[0]]);
      if (around === parent.id) return Response.json([parent]);
      if (around === older[0].id) return new Response(null, { status: 403 });
      return Response.json(hits.filter((row) => row.id === around));
    },
  });

  const result = await client({ items: [{ name: "CF" }], channel: "value-discussion", limit: 10, withContext: true });
  assert.deepEqual(offsets, [0, 25]);
  assert.equal(result.conversations.length, 10);
  assert.deepEqual(result.items[0].postIds, [rejected.id, ...older.map(({ id }) => id)]);
  assert.equal(result.items[0].hasMore, true);
  assert.equal(result.partial, true);
  const [first, unavailable] = result.conversations;
  assert.equal(first.matchedPosts, 2);
  assert.equal(first.replyTo.content, parent.content);
  assert.equal(first.replyToUrl, `${first.match.discordUrl.slice(0, -rejected.id.length)}${parent.id}`);
  assert.ok(history.includes(parent.id));
  assert.deepEqual(first.before.map(({ content }) => content), [neighbors[0].content]);
  assert.deepEqual(first.after.map(({ content }) => content), neighbors.slice(1).map(({ content }) => content));
  assert.equal(first.contextStatus, "ok");
  assert.equal(unavailable.contextStatus, "unavailable");
  assert.deepEqual(unavailable.historyIssue, { reason: "http_error", httpStatus: 403 });
  assert.deepEqual(result.coverage, { conversationCount: 10, distinctAuthors: 3,
    dateRange: { from: older.at(-1).timestamp, to: rejected.timestamp } });
});

test("historical discussion batches split dense UTC windows, drain matches, and scan past four pages", async () => {
  const day = Date.parse("2026-01-20");
  const nextDay = day + 86_400_000;
  const end = nextDay + 86_400_000;
  const epoch = 1420070400000;
  const id = (time) => (BigInt(time - epoch) * (1n << 22n)).toString();
  const channel_id = "495823320596480020";
  const rows = new Map();
  const row = (time, content = "OP") => {
    const message = { id: id(time), channel_id, content, timestamp: new Date(time).toISOString() };
    rows.set(message.id, message);
    return message;
  };
  const newest = row(end - 120_000);
  const second = row(end - 240_000);
  const oldest = row(nextDay);
  const outside = row(end);
  const searchRequests = [];
  const contextRequests = [];
  const client = createCommunityDiscussionClient({ ROXOL_DISCORD_TOKEN: "fixture" }, {
    requestIntervalMs: 0, historicalOptions: { pagesPerBatch: 1 },
    async request(input) {
      const url = new URL(input);
      if (!url.pathname.endsWith("/search")) {
        const around = url.searchParams.get("around");
        contextRequests.push(around);
        return Response.json([rows.get(around)]);
      }
      const from = Number((BigInt(url.searchParams.get("min_id")) + 1n) >> 22n) + epoch;
      const before = Number(BigInt(url.searchParams.get("max_id")) >> 22n) + epoch;
      const offset = Number(url.searchParams.get("offset"));
      searchRequests.push([from, before, offset]);
      if (from === day && before === end) return Response.json({ total_results: 10001, messages: [[newest]] });
      if (from === day) return Response.json({ total_results: 0, messages: [] });
      const messages = offset === 0 ? [[newest], [second], [outside]] : offset === 125 ? [[oldest], [second]] : [];
      return Response.json({ total_results: 126, messages });
    },
  });
  let batch = await getItemCommunityDiscussion({
    keyword: "OP", channel: "value-discussion", days: 30, limit: 1, from: "2026-01-20", before: "2026-01-22",
  }, client);
  assert.equal(batch.historical.pendingWindows, 2);
  assert.deepEqual(batch.conversations, []);
  assert.deepEqual(contextRequests, []);
  const delivered = [];
  const windows = [];
  for (let step = 0; batch.historical.nextCursor && step < 9; step++) {
    const cursor = batch.historical.nextCursor;
    const results = await Promise.all([client({ cursor }), client({ cursor })]);
    assert.deepEqual(results[0], results[1]);
    [batch] = results;
    delivered.push(...batch.conversations.map(({ matchId }) => matchId));
    windows.push(...batch.historical.completedWindows);
    assert.deepEqual(contextRequests, delivered);
  }
  assert.equal(batch.historical.nextCursor, undefined);
  assert.equal(batch.partial, false);
  assert.deepEqual(delivered, [newest.id, second.id, oldest.id]);
  assert.deepEqual(searchRequests, [[day, end, 0], [nextDay, end, 0], [day, nextDay, 0],
    ...[25, 50, 75, 100, 125].map((offset) => [nextDay, end, offset])]);
  assert.deepEqual(windows.map(({ from }) => from), ["2026-01-20T00:00:00.000Z", "2026-01-21T00:00:00.000Z"]);
});

test("historical discussions pause on reset headers and resume the same offset after a 429", async (t) => {
  let time = Date.parse("2026-01-22");
  t.mock.method(Date, "now", () => time);
  const offsets = [];
  const client = createCommunityDiscussionClient({ ROXOL_DISCORD_TOKEN: "fixture" }, {
    requestIntervalMs: 0,
    async request(input) {
      offsets.push(Number(new URL(input).searchParams.get("offset")));
      if (offsets.length === 1) return Response.json({ total_results: 26, messages: [] }, {
        headers: { "X-RateLimit-Remaining": "0", "X-RateLimit-Reset-After": "10" },
      });
      if (offsets.length === 2) return Response.json({ retry_after: 12, global: true }, { status: 429 });
      return Response.json({ total_results: 26, messages: [] });
    },
  });
  const first = await getItemCommunityDiscussion({
    keyword: "OP", channel: "value-discussion", days: 2, limit: 10, historical: true,
  }, client);
  assert.equal(first.historical.retryAt, "2026-01-22T00:00:10.000Z");
  const early = await client({ cursor: first.historical.nextCursor });
  assert.equal(early.status, "pending");
  assert.equal(early.historical.nextCursor, first.historical.nextCursor);
  assert.deepEqual(offsets, [0]);
  time += 10_000;
  const second = await client({ cursor: early.historical.nextCursor });
  assert.equal(second.historical.retryAt, "2026-01-22T00:00:22.000Z");
  assert.deepEqual(offsets, [0, 25]);
  time += 12_000;
  const last = await client({ cursor: second.historical.nextCursor });
  assert.equal(last.partial, false);
  assert.equal(last.historical.pendingWindows, 0);
  assert.deepEqual(offsets, [0, 25, 25]);
});

test("MCP retries an empty legacy face lookup with its mapped bundle name in Discord", async (t) => {
  const legacyId = "2409285794";
  const bundleId = "105919952545574";
  const postId = "1575118416581230723";
  const legacyName = "Legacy Fixture Face";
  const bundleName = "Dynamic Fixture Head";
  const content = `${legacyName} / ${bundleName}`;
  const attachmentId = "1575118416229175408";
  const attachment = `discord-attachment:${postId}:${attachmentId}`;
  const urlForImage = `https://cdn.discordapp.com/attachments/535250426061258753/${attachmentId}/proof.png`;
  const lookups = [];
  let legacyHasProof = false;
  const originalFetch = globalThis.fetch;
  t.mock.method(globalThis, "fetch", (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.hostname === "127.0.0.1") return originalFetch(input, init);
    if (url.hostname === "api.rolimons.com" && url.pathname === "/items/v1/faceassetbundlemap") {
      return Response.json({ face_asset_bundle_map: { [legacyId]: bundleId } });
    }
    assert.equal(url.origin, "https://discord.com");
    const term = url.searchParams.get("content");
    assert.ok([legacyName, bundleName].includes(term));
    lookups.push(term);
    const messages = term === bundleName || legacyHasProof ? [[{ id: postId, content, hit: true,
      channel_id: "535250426061258753", attachments: [{ url: urlForImage }] }]] : [];
    return Response.json({ total_results: messages.length, messages });
  });
  const readAliases = createFaceAliases();
  const readLiveProofs = createDiscordProofClient({ ROXOL_DISCORD_TOKEN: "fixture-token" }, {
    cacheMs: 0,
    readItemFeed: async () => new Map([
      [`asset:${legacyId}`, { name: legacyName }],
      [`bundle:${bundleId}`, { name: bundleName }],
    ]),
  });
  const server = createRoxolServer({ readAliases, readLiveProofs }).listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  t.after(() => new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve())));
  const client = new Client({ name: "roxol-test", version: "1.0.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${server.address().port}/mcp`)));
  t.after(() => client.close());

  for (const [lookup, kind, expectedRequests] of [
    [{ id: legacyId }, "asset", [legacyName, bundleName]],
    [{ query: bundleId }, "bundle", [legacyName, bundleName]],
    [{ id: bundleId }, "bundle", [legacyName, bundleName]],
    [{ id: legacyId, kind: "asset" }, "asset", [legacyName, bundleName]],
    [{ query: legacyId }, "asset", [legacyName]],
  ]) {
    legacyHasProof = expectedRequests.length === 1;
    lookups.length = 0;
    const { structuredContent: result } = await client.callTool({
      name: "get_trade_proofs", arguments: lookup,
    });
    assert.deepEqual(lookups, expectedRequests);
    assert.equal(result.status, "ok");
    assert.deepEqual(result.item, { id: lookup.id ?? lookup.query, kind });
    assert.equal(result.source, "https://discord.com/channels/415246288779608064/535250426061258753");
    const [record] = result.records;
    assert.equal(record.postId, postId);
    assert.equal(record.content, content);
    assert.deepEqual(record.attachments, [attachment]);
    assert.equal(record.screenshots, undefined);
  }
});

test("Discord proof images refresh a signed URL restored from a cached proof", async () => {
  const channelId = "535250426061258753";
  const postId = "1575118416581230723";
  const attachmentId = "1575118416229175408";
  const imageUrl = `https://cdn.discordapp.com/attachments/${channelId}/${attachmentId}/proof.png`;
  let searches = 0;
  const downloaded = [];
  const request = async (input, options) => {
    const url = new URL(input);
    if (url.hostname === "discord.com") {
      assert.equal(options.headers.Authorization, "fixture-token");
      searches++;
      if (searches === 1) return new Response(null, { status: 500 });
      return Response.json({ total_results: 2, messages: [
        [{ id: postId, channel_id: channelId, content: "Fixture Item / Other",
          attachments: [{ url: `${imageUrl}?sig=${searches}` }] }],
        [{ id: "1575118416581230724", channel_id: channelId, content: "Fixture Items / Other" }],
      ] });
    }
    assert.equal(options.headers, undefined);
    downloaded.push(url.href);
    return url.search === "?sig=2" ? new Response(null, { status: 403 })
      : new Response(Buffer.from("89504e470d0a1a0a", "hex"));
  };
  const makeClient = () => createDiscordProofClient({ ROXOL_DISCORD_TOKEN: "fixture-token" }, {
    request, readItemFeed: async () => new Map([["asset:1", { name: "Fixture Item" }]]),
  });
  const item = { kind: "asset", id: "1" };
  const result = await makeClient()(item);
  assert.equal(result.partial, false);
  assert.equal(result.count, 1);
  const [reference] = result.records[0].attachments;
  assert.equal(reference, `discord-attachment:${postId}:${attachmentId}`);
  assert.deepEqual(result.records[0].attachmentLinks, [{ attachment: reference, imageUrl: `${imageUrl}?sig=2` }]);
  const readProofs = makeClient();
  readProofs.restoreAttachments(result);
  assert.equal(await readProofs.readImage(imageUrl), null);
  const image = await readProofs.readImage(reference);
  assert.equal(image.mime, "png");
  assert.equal(image.imageUrl, `${imageUrl}?sig=3`);
  assert.deepEqual(downloaded, [`${imageUrl}?sig=2`, `${imageUrl}?sig=3`]);
  readProofs.restoreAttachments(result);
  assert.equal(readProofs.attachmentUrl(reference), `${imageUrl}?sig=3`);
  assert.equal(searches, 3);
});

test("proof Robux uses separate screenshot item values and leaves unclear fee math unknown", () => {
  const skotn = [[{ quantity: 1, value: 470000 }], [240000, 40000, 150000, 8000]
    .map((value) => ({ quantity: 1, value }))];
  const zero = { amount: 0, basis: "unknown" };
  const proof = proofRobux(skotn, [zero, { amount: 35000, basis: "after_fee" }]);
  assert.deepEqual(proof.robux[1], {
    amount: 35000, basis: "after_fee", offered: 50000, credited: 35000, offeredInferred: true,
  });
  assert.deepEqual(proof.netValue, [3000, -18000]);
  assert.deepEqual(proof.netRap, [null, null]);
  assert.deepEqual(proof.netDisplayedPrice, [null, null]);
  assert.deepEqual(proofRobux(skotn, [zero, { amount: 50000, basis: "offered" }]).netValue, proof.netValue);

  const baskets = [[{ quantity: 1, rap: 100 }], [{ quantity: 1, rap: 200 }]];
  const result = proofRobux(baskets, [zero, { amount: 1, basis: "after_fee" }]);
  assert.deepEqual(result.netRobux, [1, null]);
  assert.deepEqual(result.netRap, [101, null]);
  assert.deepEqual(result.netValue, [null, null]);
  assert.equal(result.creditedDifference, 1);
  const unknown = proofRobux(baskets, [{ amount: null, basis: "unknown" }, { amount: 10, basis: "unknown" }]);
  assert.deepEqual(unknown.netRobux, [null, null]);
  assert.equal(unknown.creditedDifference, null);
  const combinedOnly = proofRobux([[{ quantity: 1 }], [{ quantity: 1 }]],
    [zero, { amount: null, basis: "unknown" }], [{ value: 470000 }, { value: null }]);
  assert.deepEqual(combinedOnly.netValue, [null, null]);
});

test("Nevos proof requests use configured URL and header overrides", async (t) => {
  const readLiveProofs = createNevosProofClient({
    ROXOL_PROOFS_URL: "https://proofs.example/search/",
    ROXOL_PROOFS_ACCEPT: "application/*",
    ROXOL_PROOFS_CONTENT_TYPE: "application/json; charset=UTF-8",
    ROXOL_PROOFS_FROM_EXTENSION: "fixture-extension",
    ROXOL_PROOFS_TOKEN: "fixture-token",
    ROXOL_PROOFS_ORIGIN: "https://extension.example",
    ROXOL_PROOFS_USER_AGENT: "fixture-agent",
    ROXOL_PROOFS_SEC_FETCH_DEST: "document",
    ROXOL_PROOFS_SEC_FETCH_MODE: "same-origin",
    ROXOL_PROOFS_SEC_FETCH_SITE: "same-site",
  });
  const fetch = t.mock.method(globalThis, "fetch", () => Response.json({ results: [] }));
  const result = await readLiveProofs({ id: "439945661", kind: "asset" });
  assert.equal(result.reason, "empty_proof_response");
  assert.equal(fetch.mock.callCount(), 1);
  const [url, init] = fetch.mock.calls[0].arguments;
  assert.equal(url, "https://proofs.example/search/439945661");
  assert.equal(init.mode, "same-origin");
  assert.deepEqual(init.headers, {
    Accept: "application/*",
    "Content-Type": "application/json; charset=UTF-8",
    "From-Extension": "fixture-extension",
    "X-Nte-Client": "fixture-token",
    Origin: "https://extension.example",
    "User-Agent": "fixture-agent",
    "Sec-Fetch-Dest": "document",
    "Sec-Fetch-Mode": "same-origin",
    "Sec-Fetch-Site": "same-site",
  });
});

test("Missing Discord credentials skip live requests and preserve the reviewed fallback", async (t) => {
  const fetch = t.mock.method(globalThis, "fetch", () => {
    throw new Error("Unexpected upstream request");
  });
  const item = { id: "439945661", kind: "asset" };
  const record = { postId: "1450000000000000000", baskets: [[item], []] };
  const reviewed = { loadedAt: Date.now(), records: [record], byItem: new Map([["asset:439945661", [record]]]) };
  const result = await tradeProofs(reviewed, item, { page: 1, limit: 20 }, createDiscordProofClient({}));
  assert.equal(result.evidenceType, "reviewed_screenshot");
  assert.equal(result.discord.reason, "no_discord_token");
  assert.deepEqual(result.records, [{ ...record, discordUrl: `${result.proofOrigin.url}/${record.postId}` }]);
  assert.equal(fetch.mock.callCount(), 0);
});
