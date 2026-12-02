import assert from "node:assert/strict";
import { test } from "node:test";
import { createMarketProxyFetch } from "./market-proxies.mjs";

test("market routing fails over on a 429, keeps the working route, and scopes cooldowns by provider", async () => {
  const calls = [];
  const first = {};
  const next = {};
  const request = createMarketProxyFetch([first, next], async (url, options) => {
    calls.push(options.dispatcher);
    const host = new URL(url).hostname;
    if (host === "api.rolimons.com" && options.dispatcher === first) {
      return new Response(null, { status: 429, headers: { "Retry-After": "30" } });
    }
    return new Response("ok");
  }, () => 1_000);

  assert.equal(await (await request("https://api.rolimons.com/data")).text(), "ok");
  await request("https://www.rolimons.com/data");
  await request("https://routility.io/api/public/items");
  await request("https://discord.com/api/v9");
  await request("https://routility.io/api/public/items", { method: "POST" });
  await request("https://routility.io.example.com/");
  assert.deepEqual(calls, [first, next, next, first, undefined, undefined, undefined]);
});

test("a cooling pool returns the earliest retry time without making another upstream request", async () => {
  let time = 1_000;
  const calls = [];
  const first = {};
  const next = {};
  const request = createMarketProxyFetch([first, next], async (_, { dispatcher }) => {
    calls.push(dispatcher);
    return time < 6_000 ? new Response(null, {
      status: 429,
      headers: { "Retry-After": dispatcher === first ? "15" : "5" },
    }) : new Response("ok");
  }, () => time);
  assert.equal((await request("https://routility.io/test")).headers.get("retry-after"), "5");
  time += 2000;
  assert.equal((await request("https://routility.io/test")).headers.get("retry-after"), "3");
  assert.deepEqual(calls, [first, next]);
  time = 6_000;
  assert.equal(await (await request("https://routility.io/test")).text(), "ok");
  assert.deepEqual(calls, [first, next, next]);
});
