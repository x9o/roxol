import { getItemOwners } from "./item-owners.mjs";
import { getPlayerInventorySnapshot } from "./player-inventory.mjs";
import { getDiscoveryTradeAds } from "./trade-ads.mjs";

const ownerPageSize = 50;
const adsPerPartner = 3;
const preferenceRank = { all: 2, some: 1 };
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
  const available = new Map(inventory.assets.map(({ assetId, copies }) => [
    assetId, copies.filter(({ holdStatus }) => holdStatus !== "on_hold").length,
  ]));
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

export async function findOutboundPartners({ myUserId, partnerUserId, partnerUsername, targetAssetId,
  ownerPages, inventoryLimit }) {
  const mode = partnerUserId || partnerUsername ? "named_partner" : "target_first";
  const myInventoryRequest = getPlayerInventorySnapshot({ userId: myUserId });
  const base = { mode, targetAssetId: targetAssetId ?? null };
  if (mode === "named_partner") {
    const [myInventory, inventory] = await Promise.all([myInventoryRequest, getPlayerInventorySnapshot({
      userId: partnerUserId, username: partnerUsername, assetId: targetAssetId,
    })]);
    if (!inventory.userId || inventory.userId === myUserId) {
      return { ...base, status: inventory.userId ? "same_account" : inventory.status,
        myInventory, partnerLookup: inventory.usernameLookup, partners: [] };
    }
    const { records, ...ads } = await getDiscoveryTradeAds({ userId: inventory.userId, targetAssetId });
    const byUser = matchAds(records, myInventory);
    return { ...base, status: "ok", myInventory, coverage: { ads },
      partners: [partnerRecord(inventory, targetAssetId, byUser.get(inventory.userId))] };
  }

  const [myInventory, { owners, pages }, { records, ...ads }] = await Promise.all([
    myInventoryRequest, readOwners(targetAssetId, ownerPages), getDiscoveryTradeAds({ targetAssetId }),
  ]);
  const byUser = matchAds(records, myInventory);
  const userIds = [...new Set([...byUser.keys(), ...owners.keys()])].filter((id) => id !== myUserId);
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
