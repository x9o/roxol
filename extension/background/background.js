importScripts(
  "../shared/market_targets.js", "../shared/trades.js", "../vendor/nevos/nte_sales_core.js",
  "../shared/trade-valuations.js", "../shared/item-overpay.js", "../shared/discord-proof-search.js", "../shared/proof-overpay.js",
  "../vendor/nevos/rolimons_item_details.js", "rolimons.js", "public-market.js", "market.js",
);

const AUTHENTICATED_USER_URL = "https://users.roblox.com/v1/users/authenticated";
const SETTINGS_PAGE = chrome.runtime.getURL("popup/popup.html");
const COOLDOWN_KEY = "robloxAuthenticatedRetryAt";
let privateRetryAt = 0;
const cooldownReady = chrome.storage.session.get(COOLDOWN_KEY).then((stored) => {
  privateRetryAt = stored[COOLDOWN_KEY] ?? 0;
}).catch(() => {});
let privateRequests = Promise.resolve();

function requestPrivateRoblox(url) {
  const request = privateRequests.then(async () => {
    await cooldownReady;
    if (Date.now() < privateRetryAt) return { retryAt: privateRetryAt };
    const response = await fetch(url, {
      credentials: "include",
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(5000),
    });
    if (response.status !== 429) return { response };
    const header = response.headers.get("Retry-After")?.trim();
    const now = Date.now();
    const deadline = /^\d+$/.test(header ?? "") ? now + Number(header) * 1000 : Date.parse(header);
    privateRetryAt = Number.isFinite(deadline) ? Math.max(now + 1000, deadline) : now + 60_000;
    await chrome.storage.session.set({ [COOLDOWN_KEY]: privateRetryAt }).catch(() => {});
    return { retryAt: privateRetryAt };
  });
  privateRequests = request.catch(() => {});
  return request;
}

async function fetchAccount() {
  const { response, retryAt } = await requestPrivateRoblox(AUTHENTICATED_USER_URL);
  if (retryAt) return { status: "rate_limited", retryAt };
  if (response.status === 401) return { status: "signed-out" };
  if (!response.ok) return { status: "unavailable" };

  const account = await response.json();
  if (!Number.isSafeInteger(account?.id) || account.id < 1 ||
      typeof account.name !== "string" || !account.name.trim()) {
    return { status: "unavailable" };
  }

  return { status: "signed-in", username: account.name, id: String(account.id) };
}

let accountRequest;
const accountByDocument = new Map();
const tradeDetails = new Map();
const { cached, remember } = RoxolPublicMarket;

function readAccount() {
  accountRequest ??= fetchAccount().finally(() => { accountRequest = null; });
  return accountRequest;
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (sender.url !== SETTINGS_PAGE || message?.type !== "roxol:read-account") {
    return;
  }

  readAccount().then(({ status, username }) => sendResponse({ status, username }),
    () => sendResponse({ status: "unavailable" }));
  return true;
});

async function fetchTrade(id, selfId) {
  const { response, retryAt } = await requestPrivateRoblox(`https://trades.roblox.com/v2/trades/${id}`);
  if (retryAt) return { status: "rate_limited", retryAt };
  if (!response.ok) return null;
  const detail = await response.json();
  if (detail?.id != null && RoxolTargets.idOf(detail.id) !== id) return null;
  return RoxolTrades.tradeOf(detail, selfId);
}

async function readTrade(id, documentId) {
  const account = await (documentId
    ? cached(accountByDocument, documentId) || remember(accountByDocument, documentId, readAccount(), 100,
      (result) => result.status === "rate_limited" ? 0 : result.status === "signed-in" ? 60_000 : 10_000)
    : readAccount());
  if (account.status === "rate_limited") return account;
  if (account.status !== "signed-in") return null;
  const key = `${account.id}:${id}`;
  return cached(tradeDetails, key) || remember(tradeDetails, key, fetchTrade(id, account.id), 200,
    (result) => result?.status === "rate_limited" ? 0 : 60_000);
}

chrome.runtime.onMessage.addListener((message, sender, reply) => {
  if (message?.type !== "roxol:trade-detail" || sender.id !== chrome.runtime.id || sender.frameId !== 0 ||
      RoxolTargets.routeOf(sender.url)?.page !== "trades") return;
  const id = RoxolTargets.idOf(message.id);
  if (!id) return;
  readTrade(id, sender.documentId).then(reply, () => reply(null));
  return true;
});
