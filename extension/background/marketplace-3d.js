(() => {
  const { cached, remember } = RoxolPublicMarket;
  const publicResponses = new Map();
  const publicPaths = {
    "economy.roblox.com": /^\/v2\/assets\/\d+\/details$/,
    "catalog.roblox.com": /^\/v1\/catalog\/items\/\d+\/details$/,
    "avatar.roblox.com": /^\/v[13]\/outfits\/\d+\/details$/,
  };

  async function read(url, credentials) {
    const response = await fetch(url, {
      credentials,
      redirect: "error",
      signal: AbortSignal.timeout(7000),
    });
    return { status: response.status, data: response.ok ? await response.json() : null };
  }

  function request(value) {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.port || url.username || url.password) return null;
    const { hostname, pathname, searchParams } = url;
    if ((hostname === "avatar.roblox.com" && pathname === "/v4/avatar") ||
        (hostname === "users.roblox.com" && pathname === "/v1/users/authenticated")) {
      return read(url, "include");
    }
    const delivery = hostname === "assetdelivery.roblox.com" && pathname === "/v2/asset" &&
      /^\d+$/.test(searchParams.get("id") || "");
    if (!delivery && !publicPaths[hostname]?.test(pathname)) return null;
    const key = url.href;
    const result = cached(publicResponses, key) || remember(publicResponses, key, read(url, "omit"), 200,
      (result) => result.status === 200 ? 120_000 : 5000);
    if (!delivery) return result;
    return result.then((result) => result.status === 401 ? read(url, "include") : result);
  }

  chrome.runtime.onMessage.addListener((message, sender, reply) => {
    if (message?.type !== "roxol:marketplace-3d" || sender.id !== chrome.runtime.id || sender.frameId !== 0) return;
    const senderUrl = URL.parse(sender.url);
    if (senderUrl?.origin !== "https://www.roblox.com" ||
        !["catalog", "detail"].includes(RoxolTargets.routeOf(sender.url)?.page)) return;
    Promise.resolve().then(() => request(message.url)).then(reply, () => reply(null));
    return true;
  });
})();
