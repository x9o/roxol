const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { resolve } = require("node:path");
const { setImmediate: settle } = require("node:timers/promises");
const vm = require("node:vm");
const test = require("node:test");

const extension = resolve(__dirname, "../../extension");
const scripts = ["shared/market_targets.js", "shared/trades.js", "background/trade-notifications.js"]
  .map((file) => readFileSync(resolve(extension, file), "utf8"));
const alarmName = "roxol-trade-notifications";
const stateKey = "roxolTradeNotificationState";
const id = (kind, trade, account = "1") => `roxol-trade:${account}:${kind}:${trade}`;

function fixture() {
  const state = {};
  const lists = { inbound: [], completed: [], inactive: [], outbound: [] };
  const requested = [];
  const accountsRead = [];
  const notifications = new Map();
  const tabs = [];
  const failures = new Set();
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
      fetchTrade: async (tradeId) => tradeId === "11" ? [
        { items: [{ target: { kind: "asset", id: "99" }, rap: 40 }], robux: 0 },
        { items: [], robux: 100 },
      ] : null,
    };
    const RoxolPublicMarket = { readItemFeed: async () => new Map([["asset:99", { value: 50 }]]) };
    vm.runInNewContext(scripts.join("\n") + "\nRoxolTradeNotifications.start(dependencies)", {
      chrome, URL, dependencies, RoxolPublicMarket,
    });
  }

  start();
  return {
    state, lists, requested, accountsRead, notifications, tabs, failures, restart: start,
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
