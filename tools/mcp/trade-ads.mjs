import { randomUUID } from "node:crypto";
import { z } from "zod";
import market from "../../extension/background/public-market.js";
import targets from "../../extension/shared/market_targets.js";
import { pageOf, rolimonsFeed } from "./data.mjs";

const source = "https://api.rolimons.com/tradeads/v1/getrecentads";
const { cached, remember, request, readItemFeed } = market;
const { idOf } = targets;
const tagIds = { upgrade: 5, downgrade: 6 };
const current = new Map();
const snapshots = new Map();
const refreshMs = 15_000;
const snapshotMs = 5 * 60_000;

const itemQueries = z.array(z.string().trim().min(1).max(100)).min(1).max(4)
  .describe("All listed items must be present on this side. Use item IDs, exact names, or acronyms. Repeat an item to require multiple copies.");
const bound = z.number().int().nonnegative().optional();

export const searchTradeAdsInput = z.strictObject({
  offeredItems: itemQueries.optional(),
  requestedItems: itemQueries.optional(),
  direction: z.enum(["upgrade", "downgrade"]).optional().describe("Rolimon's request tag from the advertiser's perspective."),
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
  return { adId, userId, username, time: seconds * 1000, offered, requested };
}

async function loadSnapshot() {
  const [feed, items] = await Promise.all([request(source).catch(() => null), readItemFeed()]);
  if (feed?.status !== 200 || feed.data?.success !== true || !Array.isArray(feed.data.trade_ads)) {
    return { status: "unavailable", source, httpStatus: feed?.status };
  }
  const records = new Map();
  let skippedAds = 0;
  for (const row of feed.data.trade_ads) {
    const ad = parseAd(row);
    if (ad) records.set(ad.adId, ad);
    else skippedAds++;
  }
  const snapshot = {
    snapshotId: randomUUID(), checkedAt: Date.now(), items, skippedAds,
    ads: [...records.values()].sort((a, b) => b.time - a.time ||
      b.adId.length - a.adId.length || b.adId.localeCompare(a.adId)),
  };
  for (const [id, previous] of snapshots) {
    if (snapshot.checkedAt - previous.checkedAt >= snapshotMs) snapshots.delete(id);
  }
  snapshots.set(snapshot.snapshotId, snapshot);
  return snapshot;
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

function containsItems(ids, required) {
  if (!required.length) return true;
  const available = [...ids];
  for (const id of required) {
    const index = available.indexOf(id);
    if (index === -1) return false;
    available.splice(index, 1);
  }
  return true;
}

function basket({ ids, robux }, catalog) {
  const items = ids.map((id) => {
    const entry = catalog?.get(`asset:${id}`);
    return { id, kind: "asset", name: entry?.name ?? null, rap: entry?.rap ?? null, value: entry?.value ?? null };
  });
  const complete = items.length > 0 && items.every(({ value, rap }) => (value ?? rap) !== null);
  return { items, robux, value: complete ? items.reduce((sum, { value, rap }) => sum + (value ?? rap), 0) : null };
}

function inRange(value, min, max) {
  return (min === undefined || value !== null && value >= min) &&
    (max === undefined || value !== null && value <= max);
}

export async function searchTradeAds(args) {
  const { offeredItems, requestedItems, direction, maxAgeSeconds, page, limit, snapshotId,
    minOfferedValue, maxOfferedValue, minRequestedValue, maxRequestedValue } = args;
  const snapshot = snapshotId ? snapshots.get(snapshotId) :
    await (cached(current, source) || remember(current, source, loadSnapshot(), 1, refreshMs));
  if (!snapshot || (snapshotId && Date.now() - snapshot.checkedAt >= snapshotMs)) {
    return { status: "snapshot_expired", source, snapshotId };
  }
  if (snapshot.status === "unavailable") return snapshot;
  const { items, ads, checkedAt, skippedAds } = snapshot;
  const metadata = {
    source, snapshotId: snapshot.snapshotId, checkedAt: new Date(checkedAt).toISOString(),
    adsScanned: ads.length, skippedAds,
    catalog: { source: rolimonsFeed, status: items ? "ok" : "unavailable" },
  };
  const offerFilter = resolveItems(offeredItems, items);
  const requestFilter = resolveItems(requestedItems, items);
  if (offerFilter.unresolved.length || requestFilter.unresolved.length) {
    return { ...metadata, status: "unresolved_items", offered: offerFilter.unresolved, requested: requestFilter.unresolved };
  }
  if (!items && [minOfferedValue, maxOfferedValue, minRequestedValue, maxRequestedValue].some((bound) => bound !== undefined)) {
    return { ...metadata, status: "unavailable", reason: "catalog_unavailable" };
  }

  const matches = [];
  for (const ad of ads) {
    const ageSeconds = Math.max(0, Math.floor((checkedAt - ad.time) / 1000));
    if ((maxAgeSeconds !== undefined && ageSeconds > maxAgeSeconds) ||
        (direction && !ad.requested.tags.includes(tagIds[direction])) ||
        !containsItems(ad.offered.ids, offerFilter.ids) || !containsItems(ad.requested.ids, requestFilter.ids)) continue;
    const offered = basket(ad.offered, items);
    const requested = basket(ad.requested, items);
    if (!inRange(offered.value, minOfferedValue, maxOfferedValue) ||
        !inRange(requested.value, minRequestedValue, maxRequestedValue)) continue;
    matches.push({
      adId: ad.adId, username: ad.username, userId: ad.userId, offered, requested,
      directions: Object.keys(tagIds).filter((tag) => ad.requested.tags.includes(tagIds[tag])),
      requestedTagIds: ad.requested.tags,
      postedAt: new Date(ad.time).toISOString(), ageSeconds, url: `https://www.rolimons.com/tradead/${ad.adId}`,
    });
  }
  return { ...metadata, status: "ok", ...pageOf(matches, page, limit) };
}
