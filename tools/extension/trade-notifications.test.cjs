const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { resolve } = require("node:path");
const { setImmediate: settle } = require("node:timers/promises");
const vm = require("node:vm");
const test = require("node:test");

const extension = resolve(__dirname, "../../extension");
const scripts = ["shared/market_targets.js", "shared/trades.js", "background/inbound-webhook.js",
  "background/grok-bot-webhook.js", "background/trade-notifications.js"]
  .map((file) => readFileSync(resolve(extension, file), "utf8"));
const webhookUrl = "https://discord.com/api/webhooks/123456789012345678/abcdefghijklmnopqrstuvwxyz";
const grokBotUrl = "https://routine.example/run";
const grokBotSettings = { url: grokBotUrl, token: "sample-key" };
const copyUuid = "16fe4af0-89e4-4529-9983-d82cae4bd545";
const alarmName = "roxol-trade-notifications";
const stateKey = "roxolTradeNotificationState";
const id = (kind, trade, account = "1") => `roxol-trade:${account}:${kind}:${trade}`;

function fixture() {
  const state = {};
  const lists = { inbound: [], completed: [], inactive: [], outbound: [] };
  const requested = [];
  const accountsRead = [];
  const notifications = new Map();
  const posts = [];
  const feed = new Map([["asset:99", { value: 50, name: "Fedora", rap: 40, demand: "High", trend: "Raising" }]]);
  const utility = new Map();
  const tabs = [];
  const failures = new Set();
  const detailed = new Set(["11"]);
  let webhookOk = true;
  let grokBotStatus = 200;
  let allowedGrokOrigin = true;
  let offers;
  let accountId = "1";
  let accountAfterLists;
  let alarm;
  let permission = "granted";
  let listeners;

  function start() {
    listeners = {};
    const event = (name) => ({ addListener: (listener) => { listeners[name] = listener; } });
    const chrome = {
      storage: {
        local: {
          get: async (keys) => structuredClone(Object.fromEntries([keys].flat()
            .filter((key) => Object.hasOwn(state, key)).map((key) => [key, state[key]]))),
          set: async (values) => Object.assign(state, structuredClone(values)),
        },
        onChanged: event("settings"),
      },
      runtime: { getURL: (path) => path, onInstalled: event("install"), onStartup: event("startup") },
      permissions: { contains: async ({ origins }) => allowedGrokOrigin && origins[0] === "https://routine.example/*" },
      alarms: {
        onAlarm: event("alarm"),
        get: async () => alarm,
        create: async (name, options) => { alarm = { name, ...options }; },
        clear: async () => { alarm = undefined; },
      },
      notifications: {
        onClicked: event("click"),
        getPermissionLevel: async () => permission,
        getAll: async () => Object.fromEntries(notifications),
        create: async (key, notification) => {
          if (failures.has(key)) throw new Error("Notification unavailable");
          notifications.set(key, notification);
        },
        clear: async (key) => notifications.delete(key),
      },
      tabs: { create: async ({ url }) => tabs.push(url) },
      webRequest: { onCompleted: event("request") },
    };
    const dependencies = {
      readAccount: async () => {
        accountsRead.push(accountId);
        return accountId ? { status: "signed-in", id: accountId } : { status: "signed-out" };
      },
      requestPrivateRoblox: async (url) => {
        const category = new URL(url).pathname.split("/").at(-1);
        requested.push(category);
        if (category === "completed" && accountAfterLists) accountId = accountAfterLists;
        return {
          response: { ok: !failures.has(category), json: async () => ({ data: structuredClone(lists[category]) }) },
        };
      },
      fetchTrade: async (tradeId) => detailed.has(String(tradeId)) ? offers ?? [
        { items: [{ target: { kind: "asset", id: "99" }, rap: 40 }], robux: 0 },
        { items: [], robux: 100 },
      ] : null,
    };
    const RoxolPublicMarket = {
      readItemFeed: async () => failures.has("feed") ? null : feed,
      readUtility: async () => ({ status: "ok", items: utility }),
    };
    const fetch = async (url, init) => {
      posts.push({ url, body: JSON.parse(init.body), redirect: init.redirect });
      if (url === grokBotUrl) {
        Object.assign(posts.at(-1), { headers: init.headers, credentials: init.credentials });
        return { status: grokBotStatus };
      }
      return { ok: webhookOk, status: webhookOk ? 204 : 500 };
    };
    vm.runInNewContext(scripts.join("\n") + "\nRoxolTradeNotifications.start(dependencies)", {
      chrome, URL, AbortSignal, fetch, dependencies, RoxolPublicMarket,
    });
  }

  start();
  return {
    state, lists, requested, accountsRead, notifications, posts, feed, utility, tabs, failures, restart: start,
    failWebhook: () => { webhookOk = false; },
    allowWebhook: () => { webhookOk = true; },
    grokBotStatus: (value) => { grokBotStatus = value; },
    grokHostPermission: (value) => { allowedGrokOrigin = value; },
    offers: (value) => { offers = value; },
    detail: (id) => detailed.add(String(id)),
    account: (value) => { accountId = value; },
    switchAfterLists: (value) => { accountAfterLists = value; },
    permission: (value) => { permission = value; },
    alarm: () => alarm,
    run: async (name, ...args) => { listeners[name](...args); await settle(); },
    settings: async (values) => {
      const changes = Object.fromEntries(Object.entries(values)
        .map(([key, value]) => [key, { oldValue: state[key], newValue: value }]));
      Object.assign(state, values);
      listeners.settings(changes, "local");
      await settle();
    },
    tick: async () => { listeners.alarm({ name: alarmName }); await settle(); },
  };
}

const trade = (id, status = "Open", created = Date.now()) => ({
  id, status, created: new Date(created).toISOString(), user: { displayName: "Trader" },
});

test("uses one account lookup on idle polls and rechecks before saving new trade IDs or alerts", async () => {
  const app = fixture();
  await app.settings({ notifyInbound: true, notifyDeclined: true, notifyCompleted: true });
  assert.deepEqual(app.accountsRead.splice(0), ["1", "1"]);
  app.requested.length = 0;

  await app.tick();
  assert.deepEqual(app.accountsRead.splice(0), ["1"]);
  assert.deepEqual(app.requested, ["inbound", "inactive", "outbound", "completed"]);

  app.lists.outbound.push(trade(10));
  await app.tick();
  assert.deepEqual(app.accountsRead.splice(0), ["1", "1"]);

  app.lists.inbound.push(trade(11));
  app.switchAfterLists("2");
  const before = structuredClone(app.state[stateKey]);
  await app.tick();
  assert.deepEqual(app.accountsRead, ["1", "2"]);
  assert.deepEqual(app.state[stateKey], before);
  assert.equal(app.notifications.size, 0);
});

test("seeds enabled categories, sends recent notices and resumes across worker restarts", async () => {
  const app = fixture();
  await app.run("install");
  assert.equal(app.alarm(), undefined);
  assert.deepEqual(app.requested, []);

  app.lists.inbound = [trade(10)];
  app.lists.completed = [trade(20, "Completed")];
  await app.settings({ notifyInbound: true, notifyCompleted: true });
  assert.equal(app.alarm().periodInMinutes, 0.5);
  assert.equal(app.notifications.size, 0);
  assert.deepEqual(app.requested, ["inbound", "completed"]);

  app.lists.inbound.unshift(trade(11), trade(12, "Open", Date.now() - 600_000));
  app.lists.completed.unshift(trade(21, "Completed", Date.now() - 600_000));
  await app.tick();
  assert.deepEqual([...app.notifications.keys()], [id("inbound", 11), id("completed", 21)]);
  assert.match(app.notifications.get(id("inbound", 11)).message, /Value \+20.*Give 50.*Get 70/);
  assert.match(app.notifications.get(id("completed", 21)).message, /Click to view/);

  await app.run("click", id("inbound", 11));
  assert.deepEqual(app.tabs, ["https://www.roblox.com/trades?tab=Inbound&roxolTrade=11"]);
  app.restart();
  app.notifications.clear();
  await app.run("startup");
  assert.equal(app.notifications.size, 0);

  app.account("2");
  app.lists.inbound.unshift(trade(13));
  await app.tick();
  assert.equal(app.notifications.size, 0);
  assert.equal(app.state[stateKey].accountId, "2");
  app.lists.inbound.unshift(trade(14));
  await app.tick();
  assert.deepEqual([...app.notifications.keys()], [id("inbound", 14, "2")]);

  app.state[stateKey].categories.inbound.since -= 60_000;
  app.lists.inbound.unshift(trade(15, "Open", Date.now() - 25_000));
  await app.tick();
  assert.equal(app.notifications.has(id("inbound", 15, "2")), true);
});

test("only alerts for known outbound declines and suppresses successful local cancellations", async () => {
  const app = fixture();
  app.lists.outbound = [trade(30), trade(31), trade(32), trade(33)];
  await app.settings({ notifyDeclined: true });
  assert.deepEqual(app.requested, ["inactive", "outbound"]);

  // Open trades can disappear from the outbound list before the inactive response catches up.
  app.lists.outbound = [];
  await app.tick();
  await app.run("request", {
    method: "POST", initiator: "https://www.roblox.com", statusCode: 200,
    url: "https://trades.roblox.com/v1/trades/30/decline",
  });
  await app.run("request", {
    method: "POST", initiator: "https://www.roblox.com", statusCode: 403,
    url: "https://trades.roblox.com/v1/trades/31/decline",
  });
  app.lists.inactive = [trade(30, "Declined"), trade(31, "Declined"),
    trade(32, "Expired"), trade(33, "Countered"), trade(34, "Declined")];
  await app.tick();
  assert.deepEqual([...app.notifications.keys()], [id("inactive", 31)]);
});

test("retries delivery, honors permissions and reseeds after disable or a long gap", async () => {
  const app = fixture();
  app.permission("denied");
  await app.settings({ notifyInbound: true });
  assert.deepEqual(app.requested, []);
  app.permission("granted");
  await app.tick();
  app.lists.inbound = [trade(40)];
  app.failures.add("inbound");
  await app.tick();
  assert.equal(app.notifications.size, 0);
  app.failures.delete("inbound");
  app.failures.add(id("inbound", 40));
  await app.tick();
  assert.equal(app.state[stateKey].categories.inbound.pending.length, 1);
  app.restart();
  app.failures.delete(id("inbound", 40));
  await app.tick();
  assert.equal(app.notifications.size, 1);
  assert.equal(app.state[stateKey].categories.inbound.pending.length, 0);

  app.state[stateKey].categories.inbound.checkedAt -= 600_000;
  app.lists.inbound.unshift(trade(41));
  await app.tick();
  assert.equal(app.notifications.size, 1);
  await app.settings({ enabled: false });
  assert.equal(app.alarm(), undefined);
  app.lists.inbound.unshift(trade(42));
  await app.settings({ enabled: true });
  assert.equal(app.notifications.size, 1);
  await app.settings({ notifyInbound: false });
  assert.equal(app.alarm(), undefined);
});

test("posts one inbound webhook with Rolimon’s, RoUtility, and RAP gain or loss", async () => {
  const app = fixture();
  app.permission("denied");
  await app.settings({ inboundWebhookUrl: "https://example.com/hook" });
  assert.equal(app.alarm(), undefined);
  assert.equal(app.posts.length, 0);

  app.utility.set("99", { value: 80, rap: 40 });
  app.feed.get("asset:99").projected = true;
  const expires = Date.now() + 86_400_000;
  const inbound = trade(11);
  inbound.user = { id: 7, name: "trader", displayName: "Trader" };
  inbound.expiration = new Date(expires).toISOString();
  app.lists.inbound = [trade(10)];
  await app.settings({ inboundWebhookUrl: webhookUrl });
  assert.equal(app.alarm().periodInMinutes, 0.5);
  assert.equal(app.posts.length, 0);
  assert.deepEqual(app.requested, ["inbound"]);

  app.lists.inbound.unshift(inbound);
  app.failWebhook();
  await app.tick();
  assert.equal(app.posts.length, 1);
  assert.equal(app.notifications.size, 0);
  assert.equal(app.state.roxolTradeNotificationState.categories.inbound.pending.length, 1);

  app.allowWebhook();
  await app.tick();
  assert.equal(app.posts.length, 2);
  const body = app.posts[1].body;
  assert.equal(app.posts[1].url, webhookUrl);
  assert.equal(app.posts[1].redirect, "error");
  assert.deepEqual(body.allowed_mentions, { parse: [] });
  assert.match(body.content, /📈 Rolimon’s \+20/);
  assert.match(body.content, /📉 RoUtility -10/);
  assert.match(body.content, /📈 RAP \+30/);
  const embed = body.embeds[0];
  assert.equal(embed.title, "📥 Trade from Trader");
  assert.equal(embed.color, 0x2ECC71);
  assert.equal(embed.url, "https://www.roblox.com/trades?tab=Inbound&roxolTrade=11");
  assert.match(embed.description, /📈 \*\*Rolimon’s\*\* \+20/);
  assert.match(embed.description, /📉 \*\*RoUtility\*\* -10/);
  assert.match(embed.description, /📈 \*\*RAP\*\* \+30/);
  assert.match(embed.fields[0].value, /⚠️ \[Fedora\]\(https:\/\/www\.roblox\.com\/catalog\/99\)/);
  assert.match(embed.fields[0].value, /Rolimon’s 50 · RoUtility 80 · RAP 40/);
  assert.match(embed.fields[0].value, /High demand · Raising/);
  assert.match(embed.fields[1].value, /70\*\* Robux after the 30% fee \(100 sent\)/);
  assert.match(embed.fields[2].value, /\[Trader\]\(https:\/\/www\.roblox\.com\/users\/7\/profile\) \(@trader\)/);
  assert.match(embed.fields.at(-1).value, /<t:\d+:R>/);
  assert.equal(app.state.roxolTradeNotificationState.categories.inbound.pending.length, 0);

  await app.tick();
  assert.equal(app.posts.length, 2);

  app.feed.get("asset:99").value = 500;
  app.detail(12);
  app.lists.inbound.unshift(trade(12));
  await app.tick();
  assert.equal(app.posts.at(-1).body.embeds[0].color, 0xE74C3C);
  assert.match(app.posts.at(-1).body.content, /📉 Rolimon’s -430/);

  await app.settings({ notifyInbound: false, inboundWebhookUrl: webhookUrl });
  app.detail(13);
  app.lists.inbound.unshift(trade(13));
  await app.tick();
  assert.match(app.posts.at(-1).body.embeds[0].url, /roxolTrade=13/);

  await app.settings({ enabled: false });
  assert.equal(app.alarm(), undefined);
});

test("Grok Bot alone watches new inbound trades and sends both baskets without market data", async () => {
  const app = fixture();
  app.permission("denied");
  app.failures.add("feed");
  app.offers([
    { items: [
      { target: { kind: "asset", id: "99" }, userAssetId: "123" },
      { target: { kind: "asset", id: "99" }, instanceId: copyUuid },
    ], robux: 0 },
    { items: [{ target: { kind: "bundle", id: "40" }, instanceId: "456" }], robux: 100 },
  ]);
  await app.settings({ grokBotInboundWebhook: { ...grokBotSettings, token: "Bearer sample-key" } });
  assert.equal(app.alarm(), undefined);
  app.lists.inbound = [trade(10)];
  await app.settings({ grokBotInboundWebhook: grokBotSettings });
  assert.equal(app.alarm().periodInMinutes, 0.5);
  assert.deepEqual(app.requested, ["inbound"]);
  assert.equal(app.posts.length, 0);

  app.lists.inbound.unshift(trade(11));
  app.grokHostPermission(false);
  await app.tick();
  assert.equal(app.posts.length, 0);
  app.grokHostPermission(true);
  await app.tick();
  const [post] = app.posts;
  assert.equal(post.url, grokBotUrl);
  assert.equal(post.headers.Authorization, "Bearer sample-key");
  assert.equal(post.headers["Content-Type"], "application/json");
  assert.equal(post.credentials, "omit");
  assert.equal(post.redirect, "error");
  assert.deepEqual(post.body, {
    event: "roxol.inbound_trade",
    tradeId: "11",
    tradeUrl: "https://www.roblox.com/trades?tab=Inbound&roxolTrade=11",
    give: { items: [
      { kind: "asset", id: "99", quantity: 1, uaid: "123" },
      { kind: "asset", id: "99", quantity: 1, collectibleInstanceId: copyUuid },
    ], robux: 0 },
    receive: { items: [{ kind: "bundle", id: "40", quantity: 1, uaid: "456" }], robux: 100 },
  });
  await app.tick();
  assert.equal(app.posts.length, 1);
  assert.equal(app.notifications.size, 0);
  await app.settings({ grokBotInboundWebhook: undefined });
  assert.equal(app.alarm(), undefined);
});

test("retries only the failed destination after a worker restart", async () => {
  for (const failing of [grokBotUrl, webhookUrl]) {
    const app = fixture();
    await app.settings({ inboundWebhookUrl: webhookUrl, grokBotInboundWebhook: grokBotSettings });
    if (failing === grokBotUrl) app.grokBotStatus(503);
    else app.failWebhook();
    app.lists.inbound = [trade(11)];
    await app.tick();
    assert.deepEqual(app.posts.map(({ url }) => url), [webhookUrl, grokBotUrl]);
    assert.equal(app.state[stateKey].categories.inbound.pending.length, 1);
    app.restart();
    app.grokBotStatus(200);
    app.allowWebhook();
    await app.run("startup");
    assert.deepEqual(app.posts.map(({ url }) => url), [webhookUrl, grokBotUrl, failing]);
    assert.equal(app.state[stateKey].categories.inbound.pending.length, 0);
  }
});

test("builds a sample inbound embed with gain, loss, and the Robux fee", async () => {
  const posts = [];
  const context = {
    URL, AbortSignal, Map, Intl, Date, BigInt,
    fetch: async (url, init) => {
      posts.push({ url, body: JSON.parse(init.body) });
      return { ok: true };
    },
  };
  vm.runInNewContext(`${scripts.join("\n")}\nwebhookApi = RoxolInboundWebhook;`, context);
  const message = context.webhookApi.sample();
  assert.match(message.embed.title, /^🧪 Test · 📥 Trade from Sample Trader$/);
  assert.equal(message.embed.url, "https://www.roblox.com/trades?tab=Inbound");
  assert.match(message.content, /Test · 📈 Rolimon’s \+20,400/);
  assert.match(message.content, /📉 RoUtility -19,600/);
  assert.match(message.content, /📈 RAP \+15,400/);
  assert.match(message.embed.fields[0].value, /⚠️ \[Sample Fedora\].*#42/);
  assert.match(message.embed.fields[0].value, /1,000\*\* Robux/);
  assert.match(message.embed.fields[1].value, /1,400\*\* Robux after the 30% fee \(2,000 sent\)/);
  assert.match(message.embed.footer.text, /^Sample trade/);
  assert.equal(await context.webhookApi.post(webhookUrl, message), true);
  assert.equal(posts[0].url, webhookUrl);
  assert.equal(posts[0].body.embeds[0].title, message.embed.title);
});
