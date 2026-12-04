(() => {
  const cooldownKey = "robloxAssetDeliveryRetryAt";
  const pending = new Map();
  let retryAt = 0;
  const cooldownReady = chrome.storage.session.get(cooldownKey).then((stored) => {
    retryAt = stored[cooldownKey] ?? 0;
  }).catch(() => {});

  async function fetchAsset(url, headers) {
    await cooldownReady;
    if (Date.now() < retryAt) return { status: 429, retryAt };
    const response = await fetch(url, {
      credentials: "include",
      headers,
      signal: AbortSignal.timeout(7000),
    });
    if (response.status === 429) {
      retryAt = Math.max(retryAt, robloxRetryDeadline(response.headers.get("Retry-After")));
      await chrome.storage.session.set({ [cooldownKey]: retryAt }).catch(() => {});
      return { status: 429, retryAt };
    }
    const data = response.ok ? await response.json() : null;
    return response.ok && !data?.locations?.[0]?.location
      ? { status: 404, data: null }
      : { status: response.status, data };
  }

  async function request(value, headers) {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.port || url.username || url.password) return null;
    const { hostname, pathname, searchParams } = url;
    const delivery = hostname === "assetdelivery.roblox.com" && pathname === "/v2/asset" &&
      /^\d+$/.test(searchParams.get("id") || "");
    if (!delivery) return null;
    const assetHeaders = new Headers(headers);
    const key = JSON.stringify([url.href, [...assetHeaders]]);
    let result = pending.get(key);
    if (!result) {
      result = fetchAsset(url, assetHeaders).finally(() => pending.delete(key));
      pending.set(key, result);
    }
    return result;
  }

  chrome.runtime.onMessage.addListener((message, sender, reply) => {
    if (message?.type !== "roxol:marketplace-3d" || sender.id !== chrome.runtime.id || sender.frameId !== 0) return;
    const senderUrl = URL.parse(sender.url);
    if (senderUrl?.origin !== "https://www.roblox.com" ||
        !["catalog", "detail"].includes(RoxolTargets.routeOf(sender.url)?.page)) return;
    Promise.resolve().then(() => request(message.url, message.headers)).then(reply, () => reply(null));
    return true;
  });
})();
