import market from "../../extension/background/public-market.js";
import { rolimonsFeed } from "./data.mjs";
import { getItemOwners } from "./item-owners.mjs";
import { getPlayerInventorySnapshot } from "./player-inventory.mjs";
import { getDiscoveryTradeAds, inventoryCounts, matchInventory } from "./trade-ads.mjs";
import { buildOutboundCandidates } from "./outbound-candidates.mjs";
import { matchesBroadPreference } from "./outbound-ad-fit.mjs";
import { receiveDemandMatches } from "./outbound-shape.mjs";
import { tradeRobuxAfterFee } from "./proofs.mjs";

const ownerPageSize = 50;
const adsPerPartner = 3;
const adWorkLimit = 50;
const ownerAssetLimit = 8;
const preferenceRank = { all: 3, broad: 2, some: 1 };
const availabilityRank = {
  target_observed: 4, items_observed: 4, unknown_hold: 3, unconfirmed: 2, reported_hold: 1, not_observed: 0,
};

async function readOwners(targetAssetId, ownerPages) {
  const pages = [];
  const owners = new Map();
  for (let page = 1; page <= ownerPages; page++) {
    const { owners: records, ...coverage } = await getItemOwners({ assetId: targetAssetId, page, limit: ownerPageSize });
    pages.push(coverage);
    for (const { userId, username, copies } of records) {
      if (!owners.has(userId)) owners.set(userId, { username, copies: new Map() });
      const owner = owners.get(userId);
      owner.username ??= username;
      for (const copy of copies) {
        const key = copy.uaid ?? copy.collectibleInstanceId;
        if (!owner.copies.has(key)) owner.copies.set(key, copy);
      }
    }
    if (!coverage.hasMore) break;
  }
  return { owners, pages };
}

function adPreference(ad, inventory, available) {
  const wanted = new Map();
  for (const { id } of ad.requested.items) wanted.set(id, (wanted.get(id) ?? 0) + 1);
  const requestedItems = [...wanted].map(([assetId, quantity]) => ({
    assetId, quantity, observedCopiesWithoutReportedHold: Math.min(quantity, available.get(assetId) ?? 0),
  }));
  const matched = requestedItems.reduce((sum, item) => sum + item.observedCopiesWithoutReportedHold, 0);
  let itemCoverage = "no_explicit_items";
  if (requestedItems.length) {
    if (inventory.totalAssets === null) itemCoverage = "inventory_unavailable";
    else if (matched === ad.requested.items.length) itemCoverage = "all";
    else if (matched) itemCoverage = "some";
    else itemCoverage = inventory.status === "partial" ? "unconfirmed" : "none";
  }
  return { itemCoverage, requestedItems };
}

function matchAds(records, inventory) {
  const available = new Map([...inventoryCounts(inventory.assets)].map(([id, { total }]) => [id, total]));
  const byUser = new Map();
  for (const ad of records) {
    if (!ad.userId || ad.userId === inventory.userId) continue;
    if (!byUser.has(ad.userId)) byUser.set(ad.userId, []);
    byUser.get(ad.userId).push({ ...ad, preference: adPreference(ad, inventory, available) });
  }
  for (const ads of byUser.values()) {
    // The source snapshot is already ordered by recency, including ties.
    ads.sort((a, b) => adScore(b) - adScore(a));
  }
  return byUser;
}

function adScore(ad) {
  return preferenceRank[ad?.preference.itemCoverage] ?? 0;
}

function availability(inventory, targetAssetId) {
  const copies = inventory.assets.flatMap((asset) => asset.copies);
  if (copies.some(({ holdStatus }) => holdStatus === "no_reported_hold")) {
    return targetAssetId ? "target_observed" : "items_observed";
  }
  if (copies.some(({ holdStatus }) => holdStatus === "unknown")) return "unknown_hold";
  if (copies.length) return "reported_hold";
  return inventory.status === "ok" ? "not_observed" : "unconfirmed";
}

function partnerRecord(inventory, targetAssetId, ads = [], owner) {
  const userId = inventory.userId;
  return {
    userId,
    username: inventory.username ?? ads.find(({ username }) => username)?.username ?? owner?.username ?? null,
    profileUrl: userId ? `https://www.roblox.com/users/${userId}/profile` : null,
    availability: availability(inventory, targetAssetId),
    inventory,
    ownerCopies: owner ? [...owner.copies.values()] : [],
    matchedAds: ads.length,
    ads: ads.slice(0, adsPerPartner),
  };
}

function ageSeconds(timestamp) {
  const time = typeof timestamp === "number" ? timestamp : Date.parse(timestamp);
  return Number.isFinite(time) ? Math.max(0, Math.floor((Date.now() - time) / 1000)) : null;
}

function unobservedBasket(ad, usedUaids) {
  const assets = new Map();
  let next = 1;
  for (const { id } of ad.offered.items) {
    if (!assets.has(id)) assets.set(id, { assetId: id, copies: [] });
    while (usedUaids.has(String(next))) next++;
    assets.get(id).copies.push({ uaid: String(next++), holdStatus: "unknown" });
  }
  return [...assets.values()];
}

function couldStillBeObserved(ad, inventory) {
  if (inventory.status === "terminated" || inventory.status === "ok") return false;
  const offeredIds = ad.offered.items.map(({ id }) => id);
  const all = inventoryCounts(inventory.assets.map((asset) => ({
    ...asset, copies: asset.copies.map((copy) => ({ ...copy, holdStatus: "unknown" })),
  })));
  return !matchInventory(offeredIds, all);
}

async function inventoryFirst({ myUserId, myUsername, receiveDemand, tradeDirection,
  minOverpay = 0, maxOverpay = 0, ownerPages, inventoryLimit }) {
  const base = { mode: "inventory_first", targetAssetId: null, receiveDemand: receiveDemand ?? null,
    tradeDirection: tradeDirection ?? null, minOverpay, maxOverpay, pricingBasis: "rolimons_value_or_rap" };
  const myInventory = await getPlayerInventorySnapshot({ userId: myUserId, username: myUsername });
  const inventoryBase = { ...base, myInventory, myInventoryAgeSeconds: ageSeconds(myInventory.checkedAt) };
  const empty = { discoveredAccounts: 0, inventoriesChecked: 0, uncheckedAccounts: 0, inventoryLimit };
  if (myInventory.totalAssets === null) {
    return { ...inventoryBase, status: myInventory.status, partners: [], coverage: empty };
  }
  const [feed, { records, ...adCoverage }] = await Promise.all([market.readItemFeed(), getDiscoveryTradeAds({})]);
  if (!feed) return { ...inventoryBase, status: "unavailable", partners: [],
    coverage: { ...empty, market: { source: rolimonsFeed, status: "unavailable" }, ads: adCoverage } };

  const marketAssets = [...feed].filter(([key]) => key.startsWith("asset:"))
    .map(([key, item]) => ({ id: key.slice(6), price: item.value || item.rap, rap: item.rap }));
  const pricesByAssetId = Object.fromEntries(marketAssets.filter(({ price }) => price > 0).map(({ id, price }) => [id, price]));
  const rapByAssetId = Object.fromEntries(marketAssets.filter(({ rap }) => rap >= 0 && rap !== null).map(({ id, rap }) => [id, rap]));
  const builder = { myAssets: myInventory.assets, pricesByAssetId, rapByAssetId, receiveDemand, tradeDirection,
    minOverpay, maxOverpay, automaticBaskets: true, limit: adsPerPartner };
  const counts = inventoryCounts(myInventory.assets);
  const available = new Map([...counts].map(([id, { total }]) => [id, total]));
  const unpricedMyAssetIds = [...counts.keys()].filter((id) => pricesByAssetId[id] === undefined);
  const usedUaids = new Set(myInventory.assets.flatMap(({ copies }) => copies.map(({ uaid }) => uaid)));
  const myTopPrices = [...counts].flatMap(([id, { total }]) => pricesByAssetId[id]
    ? Array(Math.min(4, total)).fill(pricesByAssetId[id]) : []).sort((a, b) => b - a).slice(0, 4);
  const maxGive = myTopPrices.reduce((sum, price) => sum + price, 0);
  const maxReceive = maxGive - minOverpay;
  const broadDirections = tradeDirection ? [tradeDirection === "demand_improvement" ? "equal_count" : tradeDirection] :
    ["upgrade", "downgrade", "equal_count"];
  function basketPrice({ items }) {
    if (items.some(({ id }) => pricesByAssetId[id] === undefined)) return null;
    return items.reduce((sum, { id }) => sum + pricesByAssetId[id], 0);
  }
  const possibleAds = records.filter((ad) => {
    const { offered, requested } = ad;
    if (!ad.userId || ad.userId === myInventory.userId || !maxGive ||
        !offered.items.length || offered.items.length > 4 || requested.items.length > 4 ||
        !receiveDemandMatches(offered.items.map(({ id }) => id), receiveDemand, feed)) return false;
    const offeredPrice = basketPrice(offered);
    if (offeredPrice === null) return false;
    const targetGive = offeredPrice + tradeRobuxAfterFee(offered.robux) - requested.robux;
    if (targetGive + minOverpay > maxGive || targetGive + maxOverpay < 1) return false;
    if (requested.items.length) {
      const requestedPrice = basketPrice(requested);
      return requestedPrice !== null && requestedPrice <= targetGive + maxOverpay &&
        matchInventory(requested.items.map(({ id }) => id), counts);
    }
    return broadDirections.some((direction) => matchesBroadPreference(ad, direction));
  });
  possibleAds.sort((a, b) => Number(Boolean(b.requested.items.length)) - Number(Boolean(a.requested.items.length)));

  const byUser = new Map();
  const adSearchTruncations = [];
  const checkedAds = possibleAds.slice(0, adWorkLimit);
  for (const ad of checkedAds) {
    const { candidates, searchTruncated } = await buildOutboundCandidates({
      ...builder, ads: [ad], partnerAssets: unobservedBasket(ad, usedUaids),
    }, feed, { adOnly: true });
    if (searchTruncated) adSearchTruncations.push({ provider: ad.provider, adId: ad.adId });
    if (!candidates.length && !searchTruncated) continue;
    const preference = adPreference(ad, myInventory, available);
    if (!ad.requested.items.length) preference.itemCoverage = "broad";
    if (!byUser.has(ad.userId)) byUser.set(ad.userId, []);
    byUser.get(ad.userId).push({ ...ad, ageSeconds: ageSeconds(ad.postedAt), preference,
      conditionalBaskets: candidates.map(({ receive, unknownHoldUaids, ...candidate }) => ({
      ...candidate, receive: { ...receive, items: receive.items.map(({ id }) => ({ id })) },
      unknownHoldUaids: unknownHoldUaids.filter((uaid) => usedUaids.has(uaid)),
    })) });
  }

  const ownerSeeds = myTopPrices.length ? marketAssets.filter(({ id, price }) => price > 0 && price <= maxReceive &&
    receiveDemandMatches([id], receiveDemand, feed)).sort((a, b) => b.price - a.price || a.id.localeCompare(b.id)) : [];
  const ownersByUser = new Map();
  const ownerCoverage = [];
  const ownerSeedsChecked = [];
  if (byUser.size < inventoryLimit) {
    for (const { id: assetId } of ownerSeeds.slice(0, ownerAssetLimit)) {
      const { owners, pages } = await readOwners(assetId, ownerPages);
      ownerSeedsChecked.push(assetId);
      ownerCoverage.push(...pages);
      for (const [userId, owner] of owners) {
        if (userId === myInventory.userId) continue;
        if (!ownersByUser.has(userId)) ownersByUser.set(userId, []);
        ownersByUser.get(userId).push({ assetId, username: owner.username, copies: [...owner.copies.values()].map((copy) => ({
          ...copy, trackedAgeSeconds: ageSeconds(copy.trackedSince),
        })) });
      }
      if (new Set([...byUser.keys(), ...ownersByUser.keys()]).size >= inventoryLimit) break;
    }
  }
  const userIds = [...new Set([...byUser.keys(), ...ownersByUser.keys()])];
  const partners = await Promise.all(userIds.slice(0, inventoryLimit).map(async (userId) => {
    const inventory = await getPlayerInventorySnapshot({ userId });
    const ads = byUser.get(userId) ?? [];
    const ownerLeads = ownersByUser.get(userId) ?? [];
    const selected = ads.slice(0, adsPerPartner);
    const { candidates, ...basketSearch } = await buildOutboundCandidates({
      ...builder, partnerAssets: inventory.assets, ads: selected,
    }, feed);
    const conditionalBaskets = selected.filter((ad) => couldStillBeObserved(ad, inventory))
      .flatMap((ad) => ad.conditionalBaskets.map((basket) => ({
        ...basket, provider: ad.provider, adId: ad.adId, ageSeconds: ad.ageSeconds, availability: "ad_only",
      })));
    const partner = partnerRecord(inventory, null, ads.map(({ conditionalBaskets, ...ad }) => ad));
    const availability = candidates.length ? (candidates.some(({ unknownHoldUaids }) => !unknownHoldUaids.length)
      ? "items_observed" : "unknown_hold") : conditionalBaskets.length ? "ad_only" :
      inventory.status === "ok" && !basketSearch.searchTruncated ? "no_matching_basket" : "unconfirmed";
    return { ...partner, username: partner.username ?? ownerLeads.find(({ username }) => username)?.username ?? null,
      availability, inventoryAgeSeconds: ageSeconds(inventory.checkedAt), ownerLeads, candidates, conditionalBaskets, basketSearch };
  }));
  const uncheckedAccounts = userIds.length - partners.length;
  const uncheckedAds = possibleAds.length - checkedAds.length;
  const uncheckedOwnerAssets = ownerSeeds.length - ownerSeedsChecked.length;
  return {
    ...inventoryBase, status: adCoverage.status === "unavailable" && ownerCoverage.every(({ status }) => status === "unavailable")
      ? "unavailable" : "ok",
    partners,
    coverage: {
      market: { source: rolimonsFeed, status: unpricedMyAssetIds.length ? "partial" : "ok",
        ageSeconds: ageSeconds(feed.values().next().value?.checkedAt), unpricedMyAssetIds },
      ads: { ...adCoverage, checkedAds: checkedAds.length, uncheckedAds, adWorkLimit, adSearchTruncations,
        withoutUserId: records.filter(({ userId }) => !userId).length },
      ownerPages: ownerCoverage, ownerSeedsChecked, uncheckedOwnerAssets, ownerAssetLimit, ownerPageLimit: ownerPages,
      ownerStopReason: uncheckedOwnerAssets
        ? (ownerSeedsChecked.length === ownerAssetLimit ? "ownerAssetLimit" : "inventoryLimit") : null,
      discoveredAccounts: userIds.length, inventoriesChecked: partners.length, uncheckedAccounts, inventoryLimit, adsPerPartner,
    },
  };
}

export async function findOutboundPartners({ mode: requestedMode, myUserId, myUsername, partnerUserId, partnerUsername,
  targetAssetId, ownerPages, inventoryLimit, ...criteria }) {
  if (requestedMode === "inventory_first") {
    return inventoryFirst({ myUserId, myUsername, ownerPages, inventoryLimit, ...criteria });
  }
  const mode = partnerUserId || partnerUsername ? "named_partner" : "target_first";
  const myInventoryRequest = getPlayerInventorySnapshot({ userId: myUserId, username: myUsername });
  const base = { mode, targetAssetId: targetAssetId ?? null };
  if (mode === "named_partner") {
    const [myInventory, inventory] = await Promise.all([myInventoryRequest, getPlayerInventorySnapshot({
      userId: partnerUserId, username: partnerUsername, assetId: targetAssetId,
    })]);
    if (!inventory.userId || inventory.userId === myInventory.userId) {
      return { ...base, status: inventory.userId ? "same_account" : inventory.status,
        myInventory, partnerLookup: inventory.usernameLookup, partners: [] };
    }
    const { records, ...ads } = await getDiscoveryTradeAds({ userId: inventory.userId, targetAssetId, ...criteria });
    const byUser = matchAds(records, myInventory);
    return { ...base, status: "ok", myInventory, coverage: { ads },
      partners: [partnerRecord(inventory, targetAssetId, byUser.get(inventory.userId))] };
  }

  const [myInventory, { owners, pages }, { records, ...ads }] = await Promise.all([
    myInventoryRequest, readOwners(targetAssetId, ownerPages), getDiscoveryTradeAds({ targetAssetId, ...criteria }),
  ]);
  const byUser = matchAds(records, myInventory);
  const userIds = [...new Set([...byUser.keys(), ...owners.keys()])].filter((id) => id !== myInventory.userId);
  userIds.sort((a, b) => adScore(byUser.get(b)?.[0]) - adScore(byUser.get(a)?.[0]));
  const partners = await Promise.all(userIds.slice(0, inventoryLimit).map(async (userId) => partnerRecord(
    await getPlayerInventorySnapshot({ userId, assetId: targetAssetId }), targetAssetId, byUser.get(userId), owners.get(userId),
  )));
  partners.sort((a, b) => availabilityRank[b.availability] - availabilityRank[a.availability] ||
    adScore(b.ads[0]) - adScore(a.ads[0]));
  return {
    ...base, status: pages.every(({ status }) => status === "unavailable") && ads.status === "unavailable"
      ? "unavailable" : "ok",
    myInventory, partners,
    coverage: {
      ownerPages: pages,
      ads: { ...ads, withoutUserId: records.filter(({ userId }) => !userId).length },
      discoveredAccounts: userIds.length,
      inventoriesChecked: partners.length,
      uncheckedAccounts: userIds.length - partners.length,
    },
  };
}
