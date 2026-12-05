import { randomUUID } from "node:crypto";
import { z } from "zod";
import market from "../../extension/background/public-market.js";
import targets from "../../extension/shared/market_targets.js";
import { pageOf, rolimonsFeed } from "./data.mjs";
import { findRepeatedUaids, inventoryAssetsInput } from "./player-inventory.mjs";
import { readRoUtilityAds } from "./routility-trade-ads.mjs";
import { advertisedDirections, containsItems } from "./outbound-ad-fit.mjs";
import { matchesTradeDirection, receiveDemandInput, receiveDemandMatches, tradeDirectionInput, tradeShape,
  traderDirectionForTag } from "./outbound-shape.mjs";

const source = "https://api.rolimons.com/tradeads/v1/getrecentads";
const { cached, remember, request, readItemFeed } = market;
const { idOf } = targets;
const current = new Map();
const recentRolimons = new Map();
const snapshots = new Map();
const refreshMs = 15_000;
const snapshotMs = 5 * 60_000;

const itemQueries = z.array(z.string().trim().min(1).max(100)).min(1).max(4)
  .describe("All listed items must be present on this side. Use item IDs, exact names, or acronyms. Repeat an item to require multiple copies.");
const bound = z.number().int().nonnegative().optional();

export const searchTradeAdsInput = z.strictObject({
  offeredItems: itemQueries.optional(),
  requestedItems: itemQueries.optional(),
  myAssets: inventoryAssetsInput.optional()
    .describe("Your Limited inventory, in the assets format returned by get_player_inventory. Supply all relevant pages. Keeps ads whose explicit requested items are covered by these copies."),
  direction: z.enum(["upgrade", "downgrade"]).optional().describe("Request tag from the advertiser's perspective."),
  tradeDirection: tradeDirectionInput,
  receiveDemand: receiveDemandInput,
  minOfferedValue: bound,
  maxOfferedValue: bound,
  minRequestedValue: bound,
  maxRequestedValue: bound,
  maxAgeSeconds: bound,
  page: z.number().int().min(1).max(10_000).default(1),
  limit: z.number().int().min(1).max(50).default(20),
  snapshotId: z.string().uuid().optional(),
}).refine(({ minOfferedValue, maxOfferedValue }) =>
  minOfferedValue === undefined || maxOfferedValue === undefined || minOfferedValue <= maxOfferedValue,
  "minOfferedValue must be at most maxOfferedValue.")
  .refine(({ minRequestedValue, maxRequestedValue }) =>
    minRequestedValue === undefined || maxRequestedValue === undefined || minRequestedValue <= maxRequestedValue,
  "minRequestedValue must be at most maxRequestedValue.");

function parseSide(side) {
  if (!side || typeof side !== "object" || Array.isArray(side)) return null;
  const { items = [], tags = [], robux = 0 } = side;
  if (!Array.isArray(items) || !Array.isArray(tags) || !tags.every(Number.isSafeInteger) ||
      !Number.isSafeInteger(robux) || robux < 0) return null;
  const ids = items.map(idOf);
  return ids.includes(null) ? null : { ids, tags, robux };
}

function parseAd(row) {
  if (!Array.isArray(row)) return null;
  const [rawId, seconds, rawUserId, username, offer, request] = row;
  const adId = idOf(rawId);
  const userId = idOf(rawUserId);
  const offered = parseSide(offer);
  const requested = parseSide(request);
  if (!adId || !userId || typeof username !== "string" || !username ||
      !Number.isSafeInteger(seconds) || seconds <= 0 || seconds > 8.64e12 || !offered || !requested) return null;
  return {
    provider: "rolimons", adId, userId, username, time: seconds * 1000, offered, requested,
    url: `https://www.rolimons.com/tradead/${adId}`, urlKind: "ad",
  };
}

async function readRolimonsAds() {
  const feed = await request(source).catch(() => null);
  if (feed?.status !== 200 || feed.data?.success !== true || !Array.isArray(feed.data.trade_ads)) {
    return { status: "unavailable", source, ads: [], skippedAds: 0,
      ...(feed ? { httpStatus: feed.status } : {}) };
  }
  const records = new Map();
  let skippedAds = 0;
  for (const row of feed.data.trade_ads) {
    const ad = parseAd(row);
    if (ad) records.set(ad.adId, ad);
    else skippedAds++;
  }
  return { source, ads: [...records.values()], skippedAds, status: skippedAds ? "partial" : "ok",
    ...(skippedAds ? { reason: "invalid_ads" } : {}) };
}

const normalize = (term) => term.trim().toLowerCase();

function resolveItems(queries, items) {
  const ids = [];
  const unresolved = [];
  for (const query of queries ?? []) {
    const id = idOf(query);
    if (id) {
      ids.push(id);
      continue;
    }
    if (!items) {
      unresolved.push({ query, reason: "catalog_unavailable" });
      continue;
    }
    const term = normalize(query);
    const matches = [];
    for (const [key, item] of items) {
      if (key.startsWith("asset:") &&
          (normalize(item.name) === term || (item.acronym && normalize(item.acronym) === term))) {
        matches.push({ id: key.slice(6), name: item.name });
      }
    }
    if (matches.length === 1) ids.push(matches[0].id);
    else unresolved.push({ query, reason: matches.length ? "ambiguous" : "not_found", candidates: matches.slice(0, 10) });
  }
  return { ids, unresolved };
}

export function inventoryCounts(assets) {
  const repeated = findRepeatedUaids(assets);
  const counts = new Map();
  for (const { assetId, copies } of assets) {
    for (const { uaid, holdStatus } of copies) {
      if (holdStatus === "on_hold" || repeated.has(uaid)) continue;
      if (!counts.has(assetId)) counts.set(assetId, { total: 0, noReportedHold: 0 });
      const entry = counts.get(assetId);
      entry.total++;
      if (holdStatus === "no_reported_hold") entry.noReportedHold++;
    }
  }
  return counts;
}

export function matchInventory(requestedIds, counts) {
  if (!requestedIds.length) return null;
  const needed = new Map();
  let requiresUnknownHolds = false;
  for (const id of requestedIds) {
    const quantity = (needed.get(id) ?? 0) + 1;
    const available = counts.get(id);
    if (!available || quantity > available.total) return null;
    if (quantity > available.noReportedHold) requiresUnknownHolds = true;
    needed.set(id, quantity);
  }
  return { requiresUnknownHolds };
}

function basket({ ids, names, robux, usd, valueTarget }, catalog) {
  const items = ids.map((id) => {
    const entry = catalog?.get(`asset:${id}`);
    return { id, kind: "asset", name: entry?.name ?? names?.get(id) ?? null, rap: entry?.rap ?? null, value: entry?.value ?? null };
  });
  const complete = items.length > 0 && items.every(({ value, rap }) => (value ?? rap) !== null);
  return { items, robux, value: complete ? items.reduce((sum, { value, rap }) => sum + (value ?? rap), 0) : null,
    ...(usd === undefined ? {} : { usd }), ...(valueTarget === undefined ? {} : { valueTarget }) };
}

function inRange(value, min, max) {
  return (min === undefined || value !== null && value >= min) &&
    (max === undefined || value !== null && value <= max);
}

function queryKey({ offeredItems, requestedItems, direction, tradeDirection, receiveDemand, maxAgeSeconds, limit,
  minOfferedValue, maxOfferedValue, minRequestedValue, maxRequestedValue }, counts) {
  return JSON.stringify([offeredItems?.map(normalize), requestedItems?.map(normalize), direction, tradeDirection,
    receiveDemand && [...new Set(receiveDemand)].sort(), maxAgeSeconds, limit,
    minOfferedValue, maxOfferedValue, minRequestedValue, maxRequestedValue,
    counts && [...counts.keys()].sort().map((id) => [id, counts.get(id)])]);
}

async function loadSnapshot(args, key, counts) {
  const { offeredItems, requestedItems, direction, tradeDirection, receiveDemand, maxAgeSeconds,
    minOfferedValue, maxOfferedValue, minRequestedValue, maxRequestedValue } = args;
  const items = await readItemFeed();
  const metadata = { catalog: { source: rolimonsFeed, status: items ? "ok" : "unavailable" } };
  const offerFilter = resolveItems(offeredItems, items);
  const requestFilter = resolveItems(requestedItems, items);
  if (offerFilter.unresolved.length || requestFilter.unresolved.length) {
    return { ...metadata, status: "unresolved_items", offered: offerFilter.unresolved, requested: requestFilter.unresolved };
  }
  if (!items && (receiveDemand || tradeDirection === "demand_improvement" ||
      [minOfferedValue, maxOfferedValue, minRequestedValue, maxRequestedValue].some((bound) => bound !== undefined))) {
    return { ...metadata, status: "unavailable", reason: "catalog_unavailable" };
  }

  const checkedAt = Date.now();
  const oldestTime = maxAgeSeconds === undefined ? -Infinity : checkedAt - (maxAgeSeconds + 1) * 1000 + 1;
  const [rolimons, routility] = await Promise.all([
    cached(recentRolimons, source) || remember(recentRolimons, source, readRolimonsAds(), 1, refreshMs),
    readRoUtilityAds({ offeredIds: offerFilter.ids, requestedIds: requestFilter.ids, direction, oldestTime }),
  ]);
  const sources = Object.fromEntries(Object.entries({ rolimons, routility }).map(([provider, { ads, ...info }]) =>
    [provider, { ...info, adsScanned: ads.length, matchedAds: 0 }]));
  if ([rolimons, routility].every(({ status }) => status === "unavailable")) {
    return { ...metadata, status: "unavailable", sources };
  }

  const matches = [];
  for (const ad of [...rolimons.ads, ...routility.ads]) {
    const ageSeconds = Math.max(0, Math.floor((checkedAt - ad.time) / 1000));
    const tags = ad.provider === "rolimons" ? { requestedTagIds: ad.requested.tags } : { requestedTags: ad.requested.tags };
    const directions = advertisedDirections(tags);
    const traderDirectionTags = directions.map(traderDirectionForTag);
    const traderShape = ad.offered.ids.length && ad.requested.ids.length
      ? tradeShape(ad.requested.ids, ad.offered.ids, items) : null;
    if (ad.time < oldestTime || (direction && !directions.includes(direction)) ||
        (tradeDirection && !(traderShape ? matchesTradeDirection(tradeDirection, traderShape) :
          traderDirectionTags.includes(tradeDirection))) ||
        !receiveDemandMatches(ad.offered.ids, receiveDemand, items) ||
        !containsItems(ad.offered.ids, offerFilter.ids) || !containsItems(ad.requested.ids, requestFilter.ids)) continue;
    const inventoryCompatibility = counts && matchInventory(ad.requested.ids, counts);
    if (counts && !inventoryCompatibility) continue;
    const offered = basket(ad.offered, items);
    const requested = basket(ad.requested, items);
    if (!inRange(offered.value, minOfferedValue, maxOfferedValue) ||
        !inRange(requested.value, minRequestedValue, maxRequestedValue)) continue;
    sources[ad.provider].matchedAds++;
    matches.push({
      provider: ad.provider, adId: ad.adId, username: ad.username, userId: ad.userId, offered, requested, directions,
      tradeUrl: ad.userId ? `https://www.roblox.com/users/${ad.userId}/trade` : null,
      ...(inventoryCompatibility ? { inventoryCompatibility } : {}),
      ...tags, traderShape, traderDirectionTags,
      postedAt: new Date(ad.time).toISOString(), ageSeconds, url: ad.url, urlKind: ad.urlKind,
    });
  }
  matches.sort((a, b) => b.postedAt.localeCompare(a.postedAt) || a.provider.localeCompare(b.provider) ||
    b.adId.length - a.adId.length || b.adId.localeCompare(a.adId));
  const snapshotId = randomUUID();
  for (const [id, snapshot] of snapshots) {
    if (Date.now() - snapshot.checkedAt >= snapshotMs) snapshots.delete(id);
  }
  const snapshot = { key, checkedAt, snapshotId, matches, result: {
    ...metadata, status: "ok", snapshotId, checkedAt: new Date(checkedAt).toISOString(), sources,
    adsScanned: rolimons.ads.length + routility.ads.length, skippedAds: rolimons.skippedAds + routility.skippedAds,
    partial: Object.values(sources).some(({ status }) => status !== "ok"),
  } };
  snapshots.set(snapshotId, snapshot);
  if (snapshots.size > 64) snapshots.delete(snapshots.keys().next().value);
  return snapshot;
}

async function getTradeAdSnapshot(args) {
  const { snapshotId, myAssets } = args;
  const counts = myAssets === undefined ? undefined : inventoryCounts(myAssets);
  const key = queryKey(args, counts);
  const snapshot = snapshotId ? snapshots.get(snapshotId) :
    await (cached(current, key) || remember(current, key, loadSnapshot(args, key, counts), 32, refreshMs));
  if (!snapshot || (snapshotId && Date.now() - snapshot.checkedAt >= snapshotMs)) {
    return { status: "snapshot_expired", snapshotId };
  }
  if (snapshot.status) return snapshot;
  if (snapshot.key !== key) return { status: "snapshot_query_mismatch", snapshotId };
  return snapshot;
}

export async function searchTradeAds(args) {
  const { page, limit } = args;
  const snapshot = await getTradeAdSnapshot(args);
  if (snapshot.status) return snapshot;
  return { ...snapshot.result, ...pageOf(snapshot.matches, page, limit) };
}

export async function getDiscoveryTradeAds({ userId, targetAssetId, receiveDemand, tradeDirection }) {
  const maxAgeSeconds = 7 * 86_400;
  const snapshot = await getTradeAdSnapshot({
    offeredItems: targetAssetId ? [targetAssetId] : undefined, receiveDemand, tradeDirection, maxAgeSeconds, limit: 50,
  });
  if (snapshot.status) return { ...snapshot, maxAgeSeconds, records: [] };
  const records = userId ? snapshot.matches.filter((ad) => ad.userId === userId) : snapshot.matches;
  return { ...snapshot.result, maxAgeSeconds, records };
}
