const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { resolve } = require("node:path");
const { setImmediate: settle } = require("node:timers/promises");
const test = require("node:test");
const vm = require("node:vm");

const extension = resolve(__dirname, "../../extension");
const read = (file) => readFileSync(resolve(extension, file), "utf8");

test("asset delivery shares matching requests and honors Retry-After across worker restarts", async () => {
  const session = {};
  const requests = [];
  let now = 10_000;

  function worker() {
    const listeners = [];
    const context = vm.createContext({
      URL, Headers, AbortSignal,
      Date: class extends Date { static now() { return now; } },
      fetch: (url) => new Promise((respond) => requests.push({ url: url.href, respond })),
      chrome: {
        storage: { session: {
          get: async (key) => ({ [key]: session[key] }),
          set: async (values) => Object.assign(session, values),
        } },
        runtime: { id: "roxol", onMessage: { addListener: (listener) => listeners.push(listener) } },
      },
      RoxolPublicMarket: {},
      RoxolTradeNotifications: { start() {} },
      importScripts: (...files) => files.filter((file) => ["../shared/market_targets.js", "marketplace-3d.js"].includes(file))
        .forEach((file) => vm.runInContext(read("background/" + file), context)),
    });
    vm.runInContext(read("background/background.js"), context);
    return (id, headers) => new Promise((reply) => {
      const url = `https://assetdelivery.roblox.com/v2/asset?id=${id}`;
      const sender = { id: "roxol", frameId: 0, url: "https://www.roblox.com/catalog" };
      assert.ok(listeners.some((listener) => listener({ type: "roxol:marketplace-3d", url, headers }, sender, reply)));
    });
  }

  let request = worker();
  const first = request(123, { Accept: "application/json" });
  const duplicate = request(123, { accept: "application/json" });
  await settle();
  assert.equal(requests.length, 1);
  requests[0].respond(new Response(null, { status: 429, headers: { "Retry-After": "3" } }));
  assert.equal(await first, await duplicate);
  assert.equal((await first).retryAt, 13_000);

  request = worker();
  now = 12_999;
  assert.equal((await request(456)).status, 429);
  assert.equal(requests.length, 1);

  now++;
  const next = request(456);
  await settle();
  assert.equal(requests.length, 2);
  assert.match(requests[1].url, /id=456$/);
  const asset = { locations: [{ location: "https://example.invalid/asset" }] };
  requests[1].respond(Response.json(asset));
  assert.deepEqual((await next).data, asset);
});
