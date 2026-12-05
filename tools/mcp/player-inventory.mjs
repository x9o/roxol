import { randomUUID } from "node:crypto";
import { z } from "zod";
import market from "../../extension/background/public-market.js";
import targets from "../../extension/shared/market_targets.js";
import { rolimonsFeed } from "./data.mjs";

const { request, cached, remember } = market;
const { idOf } = targets;
const inventoryCache = new Map();
const usernameCache = new Map();
const marketSnapshots = new Map();
const snapshotMs = 5 * 60_000;
const inventoryId = (value) => typeof value === "string" || typeof value === "number" ? idOf(value) : null;

const id = z.string().regex(/^[1-9]\d{0,19}$/);
export const inventoryAssetsInput = z.array(z.object({
  assetId: id,
  copies: z.array(z.object({
    uaid: id,
    holdStatus: z.enum(["on_hold", "no_reported_hold", "unknown"]).default("unknown"),
  })),
}));

export function findRepeatedUaids(assets) {
  const seen = new Set();
  const repeated = new Set();
  for (const { copies } of assets) {
    for (const { uaid } of copies) {
      if (seen.has(uaid)) repeated.add(uaid);
      seen.add(uaid);
    }
  }
  return repeated;
}

async function resolveUsername(username) {
  const url = new URL("https://api.rolimons.com/players/v1/playersearch");
  url.searchParams.set("searchstring", username);
  const source = url.href;
  const { data, status: httpStatus = null } = await request(source).catch(() => ({}));
  const base = { source, httpStatus, checkedAt: new Date().toISOString() };
  if (data?.success !== true || !Array.isArray(data.players)) return { ...base, status: "unavailable" };

  const matches = new Map();
  for (const row of data.players) {
    if (!Array.isArray(row) || typeof row[1] !== "string" || row[1].toLowerCase() !== username) continue;
    const userId = inventoryId(row[0]);
    if (!userId) return { ...base, status: "unavailable" };
    matches.set(userId, row[1]);
  }
  if (!matches.size) return { ...base, status: "not_found" };
  if (matches.size > 1) return { ...base, status: "ambiguous" };
  const [[userId, canonicalUsername]] = matches;
  return { ...base, status: "ok", userId, username: canonicalUsername };
}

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

export async function getPlayerInventorySnapshot({ userId, username, assetId }) {
  let usernameLookup;
  if (username) {
    const key = username.toLowerCase();
    usernameLookup = await (cached(usernameCache, key) ||
      remember(usernameCache, key, resolveUsername(key), 100, 120_000));
  }
  const resolvedId = userId ?? usernameLookup?.userId;
  const { assets, ...snapshot } = resolvedId
    ? await (cached(inventoryCache, resolvedId) ||
      remember(inventoryCache, resolvedId, readInventory(resolvedId), 100, 120_000))
    : { ...usernameLookup, userId: null, profileUrl: null };
  const matches = assetId ? assets?.filter((asset) => asset.assetId === assetId) : assets;
  return {
    ...snapshot,
    ...(usernameLookup ? { username: usernameLookup.username ?? username, usernameLookup } : {}),
    accountTradeEligibility: snapshot.status === "terminated" ? "ineligible" : "unknown",
    assetId: assetId ?? null,
    totalAssets: matches?.length ?? null,
    totalCopies: matches?.reduce((sum, asset) => sum + asset.quantity, 0) ?? null,
    assets: matches ?? [],
  };
}

async function loadMarketSnapshot(inventory) {
  const feed = inventory.assets.length ? await market.readItemFeed() : null;
  let missingAssets = 0;
  const assets = inventory.assets.map((asset) => {
    const item = feed?.get(`asset:${asset.assetId}`);
    if (!item) missingAssets++;
    const value = item?.value || null;
    const rap = item?.rap ?? null;
    return { ...asset, name: item?.name ?? null, value, rap, demand: item?.demand ?? null,
      pricingBasis: value ? "value" : rap > 0 ? "rap" : null };
  });
  return { ...inventory, assets, market: {
    source: rolimonsFeed,
    status: !assets.length ? "not_requested" : !feed ? "unavailable" : missingAssets ? "partial" : "ok",
    checkedAt: feed ? new Date(feed.values().next().value.checkedAt).toISOString() : null,
    missingAssets,
  } };
}

export async function getPlayerInventory({ page, limit, snapshotId, includeMarket, ...args }) {
  let inventory;
  if (snapshotId) {
    const saved = cached(marketSnapshots, snapshotId);
    if (!saved) return { status: "snapshot_expired", snapshotId };
    if (limit !== undefined && limit !== saved.limit) return { status: "snapshot_query_mismatch", snapshotId };
    ({ inventory, limit } = saved);
  } else {
    limit ??= 20;
    inventory = await getPlayerInventorySnapshot(args);
    if (includeMarket) {
      inventory = await loadMarketSnapshot(inventory);
      if (inventory.assets.length > limit) {
        snapshotId = randomUUID();
        marketSnapshots.set(snapshotId, { result: { inventory, limit }, expires: Date.now() + snapshotMs });
        if (marketSnapshots.size > 64) marketSnapshots.delete(marketSnapshots.keys().next().value);
      }
    }
  }
  const { assets, ...snapshot } = inventory;
  const offset = (page - 1) * limit;
  return { ...snapshot, ...(snapshotId && { snapshotId }), page, limit, hasMore: offset + limit < assets.length,
    assets: assets.slice(offset, offset + limit) };
}
