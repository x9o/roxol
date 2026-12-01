import market from "../../extension/background/public-market.js";
import targets from "../../extension/shared/market_targets.js";

const { request, cached, remember } = market;
const { idOf } = targets;
const inventoryCache = new Map();
const inventoryId = (value) => typeof value === "string" || typeof value === "number" ? idOf(value) : null;

async function readInventory(userId) {
  const source = `https://api.rolimons.com/players/v1/playerassets/${userId}`;
  const profileUrl = `https://www.rolimons.com/player/${userId}`;
  const response = await request(source).catch(() => null);
  const checkedAt = new Date().toISOString();
  const { status: httpStatus = null, data } = response ?? {};
  const base = { userId, source, profileUrl, checkedAt, httpStatus };
  if (httpStatus === 404) return { ...base, status: "not_found" };
  if (data?.success !== true || inventoryId(data.playerId) !== userId) {
    return { ...base, status: "unavailable" };
  }
  if (data.playerPrivacyEnabled === true) return { ...base, status: "private" };
  if (data.playerTerminated === true) return { ...base, status: "terminated" };
  if (data.playerPrivacyEnabled !== false || data.playerTerminated !== false ||
      !data.playerAssets || typeof data.playerAssets !== "object" || Array.isArray(data.playerAssets)) {
    return { ...base, status: "unavailable" };
  }

  const holdIds = Array.isArray(data.holds) ? data.holds.map(inventoryId) : null;
  const holds = new Set(holdIds?.filter(Boolean));
  const holdCoverage = !holdIds ? "unavailable" : holdIds.includes(null) ? "partial" : "reported";
  const assets = [];
  const seen = new Set();
  let partial = false;
  for (const [assetId, rawCopies] of Object.entries(data.playerAssets)) {
    if (!idOf(assetId) || !Array.isArray(rawCopies)) {
      partial = true;
      continue;
    }
    const copies = [];
    for (const rawCopy of rawCopies) {
      const uaid = inventoryId(rawCopy);
      if (!uaid || seen.has(uaid)) {
        partial = true;
        continue;
      }
      seen.add(uaid);
      copies.push({ uaid, holdStatus: holds.has(uaid) ? "on_hold" :
        holdCoverage === "reported" ? "no_reported_hold" : "unknown" });
    }
    if (copies.length) assets.push({ assetId, quantity: copies.length, copies });
  }
  assets.sort((a, b) => a.assetId.length - b.assetId.length || a.assetId.localeCompare(b.assetId));
  return { ...base, status: partial ? "partial" : "ok", holdCoverage, assets };
}

export async function getPlayerInventory({ userId, assetId, page, limit }) {
  const { assets, ...snapshot } = await (cached(inventoryCache, userId) ||
    remember(inventoryCache, userId, readInventory(userId), 100, 120_000));
  const matches = assetId ? assets?.filter((asset) => asset.assetId === assetId) : assets;
  const offset = (page - 1) * limit;
  return {
    ...snapshot,
    accountTradeEligibility: snapshot.status === "terminated" ? "ineligible" : "unknown",
    assetId: assetId ?? null,
    page, limit,
    totalAssets: matches?.length ?? null,
    totalCopies: matches?.reduce((sum, asset) => sum + asset.quantity, 0) ?? null,
    hasMore: Boolean(matches && offset + limit < matches.length),
    assets: matches?.slice(offset, offset + limit) ?? [],
  };
}
