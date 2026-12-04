const RoxolGrokBotWebhook = (() => {
  const key = "grokBotInboundWebhook";

  function settings(value) {
    if (typeof value?.url !== "string" || typeof value.token !== "string") return null;
    const url = value.url.trim();
    const token = value.token.trim();
    if (!url || !/^[!-~]+$/.test(token)) return null;
    try {
      const endpoint = new URL(url);
      if (endpoint.protocol !== "https:" || endpoint.username || endpoint.password || endpoint.hash ||
          endpoint.port || endpoint.hostname.includes("*")) return null;
      return { url: endpoint.href, token, origin: `${endpoint.origin}/*` };
    } catch {
      return null;
    }
  }

  function side({ items, robux }) {
    const basket = items.map(({ target, userAssetId, instanceId }) => {
      const numericInstance = RoxolTargets.idOf(instanceId);
      const uaid = userAssetId ?? numericInstance;
      const collectibleInstanceId = instanceId && !numericInstance ? instanceId : null;
      if (!target && !uaid && !collectibleInstanceId) return null;
      return {
        ...target,
        quantity: 1,
        ...(uaid && { uaid }),
        ...(collectibleInstanceId && { collectibleInstanceId }),
      };
    });
    return basket.includes(null) ? null : { items: basket, robux: robux ?? 0 };
  }

  async function post(destination, tradeId, offers) {
    const [give, receive] = offers.map(side);
    if (!give || !receive) return false;
    try {
      if (!await chrome.permissions.contains({ origins: [destination.origin] })) return false;
      const response = await fetch(destination.url, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${destination.token}` },
        body: JSON.stringify({
          event: "roxol.inbound_trade",
          tradeId,
          tradeUrl: `${ROBLOX_TRADES_URL}?tab=Inbound&roxolTrade=${tradeId}`,
          give,
          receive,
        }),
        credentials: "omit",
        redirect: "error",
        signal: AbortSignal.timeout(8000),
      });
      return response.status === 200;
    } catch {
      return false;
    }
  }

  return { key, settings, post };
})();
