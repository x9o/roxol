const RoxolInboundWebhook = (() => {
  const hosts = new Set(["discord.com", "canary.discord.com", "ptb.discord.com", "discordapp.com"]);
  const signed = new Intl.NumberFormat("en-US", { signDisplay: "exceptZero" });
  const plain = new Intl.NumberFormat("en-US");
  const metrics = [["Rolimon’s", "rolimons"], ["RoUtility", "routility"], ["RAP", "rap"]];

  function url(value) {
    if (typeof value !== "string") return null;
    let parsed;
    try {
      parsed = new URL(value.trim());
    } catch {
      return null;
    }
    if (parsed.protocol !== "https:" || parsed.username || parsed.password || parsed.search || parsed.hash) return null;
    if (!hosts.has(parsed.hostname.toLowerCase())) return null;
    if (!/^\/api\/webhooks\/\d{17,20}\/[\w-]{20,200}\/?$/.test(parsed.pathname)) return null;
    parsed.pathname = parsed.pathname.replace(/\/$/, "");
    return parsed.toString();
  }

  function tone(delta) {
    if (delta == null) return { emoji: "❔", color: null };
    if (delta > 0n) return { emoji: "📈", color: 0x2ECC71 };
    if (delta < 0n) return { emoji: "📉", color: 0xE74C3C };
    return { emoji: "⚖️", color: 0x95A5A6 };
  }

  function text(value, max = 80) {
    return String(value ?? "").replace(/[\u0000-\u001f]/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
  }

  function markdown(value) {
    return text(value).replace(/[\\[\]()*_`~|@]/g, "") || "Unknown item";
  }

  function money(value) {
    return plain.format(value);
  }

  function metaOf(item, feed) {
    return item.target ? feed.get(RoxolTargets.keyOf(item.target)) : null;
  }

  function utilityOf(item, utility) {
    return item.target?.kind === "asset" && utility ? utility.get(item.target.id) : null;
  }

  function rapOf(item, feed, utility) {
    return metaOf(item, feed)?.rap ?? utilityOf(item, utility)?.rap ?? item.rap ?? null;
  }

  function figure(item, feed, utility, metric) {
    const rap = rapOf(item, feed, utility);
    if (metric === "rap") return { amount: rap, note: null };
    if (metric === "rolimons") {
      const meta = metaOf(item, feed);
      if (meta?.value != null) return { amount: meta.value, note: null };
      const fallback = meta?.fallbackValue ?? null;
      if (fallback != null && fallback !== rap) return { amount: fallback, note: "fallback" };
      const amount = fallback ?? rap;
      return { amount, note: amount == null ? null : "RAP" };
    }
    if (!item.target) return { amount: null, note: null };
    if (item.target.kind !== "asset") return { amount: rap, note: rap == null ? null : "RAP" };
    if (!utility?.has(item.target.id)) return { amount: null, note: null };
    const assigned = utilityOf(item, utility)?.value;
    if (assigned > 0) return { amount: assigned, note: null };
    return { amount: rap, note: rap == null ? null : "RAP" };
  }

  function sideTotal(offer, side, feed, utility, metric) {
    if (offer?.robux == null || !Array.isArray(offer.items)) return null;
    const robux = side === 0 ? offer.robux : RoxolTrades.netRobux(offer.robux);
    if (robux == null) return null;
    let sum = BigInt(robux);
    for (const item of offer.items) {
      const price = figure(item, feed, utility, metric).amount;
      if (price == null) return null;
      sum += BigInt(price);
    }
    return sum;
  }

  function metricBlock(name, give, receive) {
    const delta = give == null || receive == null ? null : receive - give;
    const { emoji } = tone(delta);
    if (delta == null) return `${emoji} **${name}** unavailable`;
    return `${emoji} **${name}** ${signed.format(delta)}\nGive ${money(give)} · Get ${money(receive)}`;
  }

  function priced(price) {
    if (price.amount == null) return "—";
    return `${money(price.amount)}${price.note ? ` (${price.note})` : ""}`;
  }

  function itemLine(item, feed, utility) {
    const meta = metaOf(item, feed);
    const utilityItem = utilityOf(item, utility);
    const name = markdown(meta?.name || utilityItem?.name);
    const href = item.target ? RoxolTargets.robloxItemUrl(item.target) : null;
    const serial = RoxolTargets.idOf(item.serial);
    const projected = meta?.projected === true || utilityItem?.projected === true;
    const head = `${projected ? "⚠️ " : ""}${href ? `[${name}](${href})` : name}${serial ? ` #${serial}` : ""}`;
    const prices = [
      `Rolimon’s ${priced(figure(item, feed, utility, "rolimons"))}`,
      `RoUtility ${priced(figure(item, feed, utility, "routility"))}`,
      `RAP ${priced(figure(item, feed, utility, "rap"))}`,
    ].join(" · ");
    const notes = [meta?.demand ? `${meta.demand} demand` : "", meta?.trend].filter(Boolean).join(" · ");
    return [head, prices, notes].filter(Boolean).join("\n");
  }

  function sideValue(offer, side, feed, utility) {
    const lines = (offer.items ?? []).map((item) => itemLine(item, feed, utility));
    if (offer.robux > 0) {
      const net = RoxolTrades.netRobux(offer.robux);
      lines.push(side === 0
        ? `💵 **${money(offer.robux)}** Robux`
        : `💵 **${money(net)}** Robux after the 30% fee (${money(offer.robux)} sent)`);
    }
    if (!lines.length) lines.push("No items or Robux");
    const value = lines.join("\n\n");
    return value.length > 1000 ? `${value.slice(0, 980)}\n…` : value;
  }

  function embed({ trade, offers, feed, utility }) {
    const scored = metrics.map(([name, metric]) => {
      const give = sideTotal(offers[0], 0, feed, utility, metric);
      const receive = sideTotal(offers[1], 1, feed, utility, metric);
      return { name, give, receive, delta: give == null || receive == null ? null : receive - give };
    });
    const lead = scored.find((metric) => metric.delta != null) ?? scored[0];
    const partnerName = text(trade.name) || "a Roblox trader";
    const partnerId = RoxolTargets.idOf(trade.userId);
    const safeName = markdown(partnerName);
    const profile = partnerId ? `[${safeName}](https://www.roblox.com/users/${partnerId}/profile)` : safeName;
    const username = text(trade.username, 20).replace(/[^\w]/g, "");
    const projected = offers.reduce((count, offer) => count + offer.items.filter((item) => {
      const meta = metaOf(item, feed);
      return meta?.projected === true || utilityOf(item, utility)?.projected === true;
    }).length, 0);
    const fields = [
      { name: "📤 You give", value: sideValue(offers[0], 0, feed, utility), inline: true },
      { name: "📥 You get", value: sideValue(offers[1], 1, feed, utility), inline: true },
      { name: "👤 Partner", value: `${profile}${username ? ` (@${username})` : ""}`.slice(0, 1024) },
    ];
    if (projected) fields.push({
      name: "⚠️ Projected",
      value: `${projected} projected item${projected === 1 ? "" : "s"}`,
    });
    if (Number.isFinite(trade.expiresAt)) {
      fields.push({ name: "⏳ Expires", value: `<t:${Math.floor(trade.expiresAt / 1000)}:R>` });
    }
    return {
      content: scored.map((metric) => {
        const { emoji } = tone(metric.delta);
        return `${emoji} ${metric.name} ${metric.delta == null ? "n/a" : signed.format(metric.delta)}`;
      }).join("   ").slice(0, 2000),
      embed: {
        title: `📥 Trade from ${partnerName}`.slice(0, 256),
        url: `${ROBLOX_TRADES_URL}?tab=Inbound&roxolTrade=${trade.id}`,
        color: tone(lead.delta).color ?? 0x5865F2,
        description: scored.map((metric) => metricBlock(metric.name, metric.give, metric.receive)).join("\n\n").slice(0, 4096),
        fields,
        ...(Number.isFinite(trade.createdAt) ? { timestamp: new Date(trade.createdAt).toISOString() } : {}),
        footer: { text: `Trade ${trade.id} · Rolimon’s, RoUtility, and RAP include Robux. Incoming Robux is after the 30% fee.` },
      },
    };
  }

  function sample() {
    const fedora = { kind: "asset", id: "19027209" };
    const dominus = { kind: "asset", id: "21070012" };
    const feed = new Map([
      [RoxolTargets.keyOf(fedora), {
        name: "Sample Fedora", value: 50_000, rap: 40_000, demand: "High", trend: "Raising", projected: true,
      }],
      [RoxolTargets.keyOf(dominus), {
        name: "Sample Dominus", value: 70_000, rap: 55_000, demand: "Amazing", trend: "Stable",
      }],
    ]);
    const utility = new Map([
      [fedora.id, { value: 80_000 }],
      [dominus.id, { value: 60_000 }],
    ]);
    const message = embed({
      trade: {
        id: "sample", name: "Sample Trader", username: "sampletrader", userId: "1",
        createdAt: Date.now(), expiresAt: Date.now() + 86_400_000,
      },
      offers: [
        { items: [{ target: fedora, rap: 40_000, serial: "42" }], robux: 1000 },
        { items: [{ target: dominus, rap: 55_000 }], robux: 2000 },
      ],
      feed, utility,
    });
    message.content = `Test · ${message.content}`.slice(0, 2000);
    message.embed.title = `🧪 Test · ${message.embed.title}`.slice(0, 256);
    message.embed.url = `${ROBLOX_TRADES_URL}?tab=Inbound`;
    message.embed.footer.text = `Sample trade · ${message.embed.footer.text}`;
    return message;
  }

  async function post(target, message, fetchImpl = fetch) {
    const endpoint = url(target);
    if (!endpoint || !message?.embed) return false;
    try {
      const response = await fetchImpl(endpoint, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          username: "Roxol",
          content: message.content,
          embeds: [message.embed],
          allowed_mentions: { parse: [] },
        }),
        redirect: "error",
        signal: AbortSignal.timeout(8000),
      });
      return response.ok === true;
    } catch {
      return false;
    }
  }

  return { url, embed, sample, post };
})();
