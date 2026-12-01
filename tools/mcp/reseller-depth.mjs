import market from "../../extension/background/public-market.js";
import targets from "../../extension/shared/market_targets.js";

const { request, cached, remember } = market;
const { amount, copyIdOf } = targets;
const cache = new Map();
const pageSize = 100;
const listingLimit = 20;
const maxPages = 100;
const scanTimeout = 25_000;

async function readDepth(source, collectibleId) {
  const pricesByCopy = new Map();
  const cursors = new Set();
  const signal = AbortSignal.timeout(scanTimeout);
  let cursor = null;
  let pagesFetched = 0;
  let complete = false;
  let checkedAt = null;
  let httpStatus;
  let reason;

  while (pagesFetched < maxPages) {
    const url = new URL(source);
    url.searchParams.set("limit", pageSize);
    if (cursor) url.searchParams.set("cursor", cursor);
    const reply = await request(url.href, { signal }).catch(() => null);
    if (!Array.isArray(reply?.data?.data)) {
      reason = signal.aborted ? "scan_timeout" : "page_unavailable";
      httpStatus = reply?.status;
      break;
    }

    const rows = reply.data.data.map((row) => ({
      id: copyIdOf(collectibleId ? row?.collectibleItemInstanceId : row?.userAssetId),
      price: amount(row?.price),
    }));
    const next = reply.data.nextPageCursor;
    if (rows.some(({ id, price }) => !id || !price) ||
        (next !== null && typeof next !== "string")) {
      reason = "invalid_page";
      break;
    }
    for (const { id, price } of rows) {
      if (!pricesByCopy.has(id)) pricesByCopy.set(id, price);
    }
    pagesFetched++;
    checkedAt = new Date().toISOString();
    if (!next) {
      complete = true;
      break;
    }
    if (cursors.has(next)) {
      reason = "repeated_cursor";
      break;
    }
    cursors.add(next);
    cursor = next;
  }

  return {
    status: complete ? "ok" : pagesFetched ? "partial" : "unavailable",
    source, checkedAt, pagesFetched,
    ...(!complete ? { reason: reason ?? "page_limit" } : {}),
    ...(httpStatus != null ? { httpStatus } : {}),
    prices: [...pricesByCopy.values()].sort((a, b) => a - b),
  };
}

export async function resellerDepth(item, collectibleId, metadataSource, assignedValue, rap) {
  const source = collectibleId ? `https://apis.roblox.com/marketplace-sales/v1/item/${collectibleId}/resellers`
    : item.kind === "asset" ? `https://economy.roblox.com/v1/assets/${item.id}/resellers` : null;
  const depth = source
    ? cached(cache, source) || remember(cache, source, readDepth(source, collectibleId), 120, 30_000)
    : { status: "unavailable", source: metadataSource, reason: "missing_collectible_id",
      checkedAt: null, pagesFetched: 0, prices: [] };
  const [{ prices, ...metadata }, currentRap] = await Promise.all([depth, rap]);
  const complete = metadata.status === "ok";
  const countBelow = (benchmark) => complete && benchmark > 0
    ? prices.findLastIndex((price) => price < benchmark) + 1 : null;
  const lowestAskVs = (benchmark) => prices.length && benchmark > 0
    ? 100 * (prices[0] - benchmark) / benchmark : null;
  return {
    ...metadata,
    listings: prices.slice(0, listingLimit).map((price) => ({ price })),
    totalActiveListings: complete ? prices.length : null,
    listingsBelowValue: countBelow(assignedValue),
    listingsBelowRap: countBelow(currentRap),
    lowestAskVsValuePercent: lowestAskVs(assignedValue),
    lowestAskVsRapPercent: lowestAskVs(currentRap),
  };
}
