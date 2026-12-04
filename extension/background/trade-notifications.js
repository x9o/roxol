const RoxolTradeNotifications = (() => {
  const alarmName = "roxol-trade-notifications";
  const stateKey = "roxolTradeNotificationState";
  const cancellationKey = "roxolTradeCancellations";
  const webhookKey = "inboundWebhookUrl";
  const grokKey = RoxolGrokBotWebhook.key;
  const maxAge = 5 * 60_000;
  const categories = {
    inbound: { setting: "notifyInbound", tab: "Inbound", title: (name) => `Trade from ${name}` },
    inactive: { setting: "notifyDeclined", tab: "Inactive", title: (name) => `Trade to ${name} declined` },
    completed: { setting: "notifyCompleted", tab: "Completed", title: (name) => `Trade with ${name} completed` },
  };
  const settingsKeys = ["enabled", ...Object.values(categories).map(({ setting }) => setting)];
  const watchKeys = [...settingsKeys, webhookKey, grokKey];
  const enabled = (settings, category) => settings.enabled !== false && settings[categories[category].setting] === true;
  const notificationId = (accountId, category, tradeId) => `roxol-trade:${accountId}:${category}:${tradeId}`;

  function stamp(timestamp) {
    if (typeof timestamp === "number") {
      if (!Number.isFinite(timestamp)) return null;
      return timestamp * (timestamp < 10_000_000_000 ? 1000 : 1);
    }
    if (typeof timestamp !== "string") return null;
    if (/^\d+(?:\.\d+)?$/.test(timestamp)) {
      const value = Number(timestamp);
      return value * (value < 10_000_000_000 ? 1000 : 1);
    }
    const time = Date.parse(timestamp);
    return Number.isFinite(time) ? time : null;
  }

  function recentTrade(trade, category, since, now) {
    const timestamp = category === "inbound"
      ? trade.created ?? trade.createdAt
      : trade.completed ?? trade.completedAt ?? trade.updated ?? trade.updatedAt;
    if (timestamp == null) return category !== "inbound";
    const time = stamp(timestamp);
    return time != null && time >= Math.max(since - 5000, now - maxAge) && time <= now + 5000;
  }

  function valueSummary(offers, feed) {
    const totals = offers.map(({ items, robux }, side) => {
      const prices = items.map(({ target, rap }) => {
        const item = target && feed.get(RoxolTargets.keyOf(target));
        return item?.value ?? item?.fallbackValue ?? item?.rap ?? rap;
      });
      if (robux == null || prices.some((price) => price == null)) return null;
      return prices.reduce((sum, price) => sum + BigInt(price), BigInt(side === 0 ? robux : RoxolTrades.netRobux(robux)));
    });
    const [give, receive] = totals;
    if (give == null || receive == null) return null;
    const change = receive - give;
    const delta = new Intl.NumberFormat(undefined, { signDisplay: "exceptZero" }).format(change);
    return `Value ${delta} · Give ${give.toLocaleString()} · Get ${receive.toLocaleString()}`;
  }

  function start({ requestPrivateRoblox, readAccount, fetchTrade }) {
    const storage = chrome.storage.local;
    let work = Promise.resolve();
    let cancellationWrites = Promise.resolve();

    function enqueue(action) {
      work = work.then(action).catch(() => {});
    }

    async function readList(category) {
      const { response } = await requestPrivateRoblox(
        `https://trades.roblox.com/v1/trades/${category}?limit=100&sortOrder=Desc`,
      );
      if (!response?.ok) return null;
      const body = await response.json();
      if (!Array.isArray(body?.data)) return null;
      const rows = new Map();
      for (const trade of body.data) {
        const id = RoxolTargets.idOf(trade?.id);
        if (id) rows.set(id, trade);
      }
      return rows;
    }

    async function snapshot(category, previous, now) {
      const rows = await readList(category);
      if (!rows) return null;
      const outbound = category === "inactive" ? await readList("outbound") : null;
      if (category === "inactive" && !outbound) return null;

      // After a long gap, seed the lists again so old trades don't flood the desktop.
      const baseline = previous && now - previous.checkedAt <= maxAge ? previous : null;
      const since = baseline?.since ?? now;
      const seen = new Set(baseline?.seen);
      const pending = (previous?.pending ?? []).filter((trade) => trade.detectedAt > now - maxAge);
      if (baseline) {
        for (const [id, trade] of rows) {
          if (seen.has(id) || pending.some((entry) => entry.id === id) ||
              !recentTrade(trade, category, since, Date.now())) continue;
          // Inactive also contains expired, countered, and canceled trades.
          if (category === "inactive" && (trade.status !== "Declined" || !baseline.outbound?.[id])) continue;
          const name = trade.user?.displayName || trade.user?.name || "a Roblox trader";
          const username = typeof trade.user?.name === "string" ? trade.user.name : null;
          pending.push({
            id, name, username, userId: RoxolTargets.idOf(trade.user?.id),
            createdAt: stamp(trade.created ?? trade.createdAt),
            expiresAt: stamp(trade.expiration ?? trade.expiresAt),
            detectedAt: now,
          });
        }
      }
      const next = { checkedAt: now, since, pending, seen: [...new Set([...rows.keys(), ...seen])].slice(0, 300) };
      if (outbound) {
        const earlier = Object.entries(baseline?.outbound ?? {}).filter(([id, time]) => !rows.has(id) && time > now - maxAge);
        next.outbound = Object.fromEntries([...outbound.keys()].map((id) => [id, now])
          .concat(earlier.filter(([id]) => !outbound.has(id))).slice(0, 300));
      }
      return next;
    }

    function inboundDestinations(settings) {
      return {
        discord: RoxolInboundWebhook.url(settings[webhookKey]),
        grok: RoxolGrokBotWebhook.settings(settings[grokKey]),
      };
    }

    function watchOf(settings) {
      const notify = Object.keys(categories).filter((category) => enabled(settings, category));
      const { discord, grok } = inboundDestinations(settings);
      const inbound = settings.enabled !== false && Boolean(discord || grok);
      const polling = [...notify];
      if (inbound && !polling.includes("inbound")) polling.unshift("inbound");
      return { notify, inbound, categories: polling };
    }

    async function tradeOffers(tradeId, accountId) {
      const offers = await fetchTrade(tradeId, accountId);
      return Array.isArray(offers) && offers.length === 2 && offers.every(({ items }) => Array.isArray(items)) ? offers : null;
    }

    async function pricedOffers(offers) {
      if (!offers) return null;
      const feed = await RoxolPublicMarket.readItemFeed();
      if (!feed) return null;
      return { offers, feed };
    }

    async function inboundDetail(offers) {
      const detail = await pricedOffers(offers);
      if (!detail) return null;
      let utility = null;
      if (typeof RoxolPublicMarket.readUtility === "function") {
        const result = await RoxolPublicMarket.readUtility().catch(() => null);
        if (result?.status === "ok") utility = result.items ?? null;
      }
      return { ...detail, utility };
    }

    function needsAccountCheck(previous, next) {
      if (!previous || next.pending.length) return true;
      const seen = new Set(previous.seen);
      return next.seen.some((id) => !seen.has(id)) ||
        Object.keys(next.outbound ?? {}).some((id) => !Object.hasOwn(previous.outbound ?? {}, id));
    }

    async function poll() {
      const settings = await storage.get([...watchKeys, stateKey]);
      const watch = watchOf(settings);
      if (!watch.categories.length) return;
      const canNotify = watch.notify.length > 0 && await chrome.notifications.getPermissionLevel() === "granted";
      const active = canNotify ? watch.categories : (watch.inbound ? ["inbound"] : []);
      if (!active.length) return;
      const account = await readAccount();
      if (account.status !== "signed-in") return;
      const saved = settings[stateKey];
      const state = saved?.accountId === account.id ? saved : { accountId: account.id, categories: {} };
      const now = Date.now();
      let checked = false;
      let verifyAccount = false;
      for (const category of active) {
        const previous = state.categories[category];
        const next = await snapshot(category, previous, now).catch(() => null);
        if (!next) continue;
        verifyAccount ||= needsAccountCheck(previous, next);
        state.categories[category] = next;
        checked = true;
      }
      if (!checked) return;
      const withPending = active.filter((category) => state.categories[category]?.pending.length);
      // Verify new trade IDs and queued alerts against a fresh account lookup.
      if ((verifyAccount || withPending.length) && (await readAccount()).id !== account.id) return;
      // Save the queue before delivery so a suspended worker can resume it.
      await storage.set({ [stateKey]: state });
      if (!withPending.length) return;
      const visible = await chrome.notifications.getAll();
      for (const category of withPending) {
        const queue = state.categories[category].pending.filter((trade) => trade.detectedAt > Date.now() - maxAge);
        state.categories[category].pending = queue;
        for (const trade of queue.slice(0, 5)) {
          const current = await storage.get(watchKeys);
          if (current.enabled === false) break;
          const desktop = canNotify && enabled(current, category);
          const inbound = category === "inbound";
          const { discord, grok } = inbound ? inboundDestinations(current) : {};
          if (!desktop && !discord && !grok) break;

          let offersPromise;
          const loadOffers = () => (offersPromise ??= tradeOffers(trade.id, account.id).catch(() => null));
          let detailPromise;
          const loadDetail = () => (detailPromise ??= loadOffers().then(inboundDetail).catch(() => null));
          if (discord && trade.webhookSent !== true) {
            const loaded = await loadDetail();
            const saved = await storage.get(["enabled", webhookKey]);
            const latest = saved.enabled === false ? null : RoxolInboundWebhook.url(saved[webhookKey]);
            if (latest && loaded && await RoxolInboundWebhook.post(latest, RoxolInboundWebhook.embed({
              trade, offers: loaded.offers, feed: loaded.feed, utility: loaded.utility,
            }))) {
              trade.webhookSent = true;
              await storage.set({ [stateKey]: state });
            }
          }

          if (grok && trade.grokBotSent !== true) {
            const offers = await loadOffers();
            const saved = await storage.get(["enabled", grokKey]);
            const latest = saved.enabled === false ? null : RoxolGrokBotWebhook.settings(saved[grokKey]);
            if (offers && latest && await RoxolGrokBotWebhook.post(latest, trade.id, offers)) {
              trade.grokBotSent = true;
              await storage.set({ [stateKey]: state });
            }
          }

          if (desktop && trade.notified !== true) {
            const id = notificationId(account.id, category, trade.id);
            if (!Object.hasOwn(visible, id) && !(await wasCanceled(category, trade.id))) {
              const loaded = inbound && discord ? await loadDetail() : null;
              const priced = loaded ?? await loadOffers().then(pricedOffers).catch(() => null);
              const summary = priced ? valueSummary(priced.offers, priced.feed) : null;
              if (!enabled(await storage.get(settingsKeys), category)) break;
              try {
                if (!(await wasCanceled(category, trade.id))) {
                  await chrome.notifications.create(id, {
                    type: "basic",
                    iconUrl: chrome.runtime.getURL("assets/roxol-128.png"),
                    title: categories[category].title(trade.name),
                    message: summary ?? "Click to view this trade on Roblox.",
                  });
                  visible[id] = true;
                }
              } catch {
                continue;
              }
            }
            trade.notified = true;
          }

          const destinations = inbound ? inboundDestinations(await storage.get([webhookKey, grokKey])) : {};
          const discordDone = !destinations.discord || trade.webhookSent === true;
          const grokDone = !destinations.grok || trade.grokBotSent === true;
          const desktopDone = !desktop || trade.notified === true;
          if (desktopDone && discordDone && grokDone) queue.splice(queue.indexOf(trade), 1);
          await storage.set({ [stateKey]: state });
        }
      }
    }

    async function wasCanceled(category, id) {
      if (category !== "inactive") return false;
      await cancellationWrites;
      return Boolean((await storage.get(cancellationKey))[cancellationKey]?.[id]);
    }

    async function syncAlarm(reset = []) {
      const settings = await storage.get([...watchKeys, stateKey]);
      const active = watchOf(settings).categories;
      const state = settings[stateKey];
      if (state) {
        for (const category of Object.keys(state.categories)) {
          if (!active.includes(category) || reset.includes(category)) delete state.categories[category];
        }
        await storage.set({ [stateKey]: state });
      }
      if (!active.length) {
        await chrome.alarms.clear(alarmName);
        return;
      }
      if (!await chrome.alarms.get(alarmName)) await chrome.alarms.create(alarmName, { periodInMinutes: 0.5 });
      await poll();
    }

    chrome.runtime.onInstalled.addListener(() => enqueue(() => syncAlarm()));
    chrome.runtime.onStartup.addListener(() => enqueue(() => syncAlarm()));
    chrome.alarms.onAlarm.addListener(({ name }) => {
      if (name === alarmName) enqueue(poll);
    });
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== "local" || !watchKeys.some((key) => Object.hasOwn(changes, key))) return;
      const reset = Object.entries(categories).filter(([, { setting }]) =>
        changes.enabled?.newValue === false || (Object.hasOwn(changes, setting) && changes[setting].newValue !== true),
      ).map(([category]) => category);
      enqueue(async () => {
        let dropping = reset;
        if (dropping.includes("inbound") && changes.enabled?.newValue !== false) {
          const { discord, grok } = inboundDestinations(await storage.get([webhookKey, grokKey]));
          if (discord || grok) dropping = dropping.filter((category) => category !== "inbound");
        }
        await syncAlarm(dropping);
      });
    });

    // Record successful native cancellations without wrapping or changing Roblox's requests.
    chrome.webRequest.onCompleted.addListener(({ method, url, statusCode, initiator }) => {
      if (method !== "POST" || statusCode < 200 || statusCode >= 300 || initiator !== "https://www.roblox.com") return;
      const id = /^\/v[12]\/trades\/([1-9]\d{0,19})\/decline\/?$/.exec(new URL(url).pathname)?.[1];
      if (!id) return;
      cancellationWrites = cancellationWrites.then(async () => {
        if (!enabled(await storage.get(["enabled", "notifyDeclined"]), "inactive")) return;
        const saved = (await storage.get(cancellationKey))[cancellationKey];
        const now = Date.now();
        const recent = Object.entries(saved ?? {}).filter(([, time]) => time > now - maxAge * 2);
        await storage.set({ [cancellationKey]: Object.fromEntries([...recent, [id, now]]) });
      }).catch(() => {});
    }, { urls: ["https://trades.roblox.com/v1/trades/*/decline*", "https://trades.roblox.com/v2/trades/*/decline*"] });

    chrome.notifications.onClicked.addListener((id) => {
      const match = /^roxol-trade:[1-9]\d*:(inbound|inactive|completed):([1-9]\d*)$/.exec(id);
      if (!match) return;
      const [, category, tradeId] = match;
      void chrome.tabs.create({ url: `${ROBLOX_TRADES_URL}?tab=${categories[category].tab}&roxolTrade=${tradeId}` })
        .then(() => chrome.notifications.clear(id)).catch(() => {});
    });
  }

  return { start };
})();
