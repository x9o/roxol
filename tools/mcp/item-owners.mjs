import market from "../../extension/background/public-market.js";
import targets from "../../extension/shared/market_targets.js";
import { iso } from "./market-metrics.mjs";
import { faceMapUrl } from "./proofs.mjs";

const { request, cached, remember } = market;
const { amount, idOf, copyIdOf } = targets;
const cache = new Map();
const readId = (value) => typeof value === "string" || typeof value === "number" ? idOf(value) : null;
const timestamp = (seconds) => Number.isSafeInteger(seconds) && seconds > 0 && seconds <= 8.64e12
  ? iso(seconds * 1000) : null;

async function readOwnerPage(assetId, page, limit, source) {
  const response = await request(source).catch(() => null);
  const { data, status: httpStatus = null, retryAfter } = response ?? {};
  const base = { assetId, provider: "routility", source, checkedAt: new Date().toISOString(), httpStatus, page, limit };
  const total = amount(data?.total);
  if (httpStatus !== 200 || readId(data?.asset_id) !== assetId || data.page !== page - 1 || data.limit !== limit ||
      !Array.isArray(data.uaids) || data.uaids.length > limit || total === null ||
      (typeof data.hasMore !== "boolean" && !(total === 0 && data.uaids.length === 0))) {
    return {
      ...base, status: "unavailable", owners: [], hasMore: null,
      reason: httpStatus === 429 ? "rate_limited" : httpStatus === 200 ? "invalid_response" : "request_failed",
      ...(retryAfter ? { retryAfter } : {}),
    };
  }

  const owners = new Map();
  let hiddenCopiesOnPage = 0;
  let skippedRows = 0;
  for (const row of data.uaids) {
    if (row?.owner_id === null) {
      hiddenCopiesOnPage++;
      continue;
    }
    const userId = readId(row?.owner_id);
    const uaid = readId(row?.uaid);
    const instanceId = typeof row?.ciid === "string" ? copyIdOf(row.ciid) : null;
    const collectibleInstanceId = instanceId && !idOf(instanceId) ? instanceId : null;
    if (!userId || (!uaid && !collectibleInstanceId)) {
      skippedRows++;
      continue;
    }
    if (!owners.has(userId)) {
      owners.set(userId, { userId, username: null, profileUrl: `https://www.roblox.com/users/${userId}/profile`, copies: [] });
    }
    const owner = owners.get(userId);
    if (typeof row.owner_name === "string" && row.owner_name.trim()) owner.username ??= row.owner_name.trim();
    owner.copies.push({
      uaid, collectibleInstanceId, serialNumber: amount(row.serial), trackedSince: timestamp(row.ts),
    });
  }
  const hasMore = data.hasMore ?? false;
  return {
    ...base, status: skippedRows ? "partial" : total === 0 ? "no_indexed_copies" : "ok",
    indexedAt: timestamp(data.indexed_at),
    trackedCopies: total, copiesWithVisibleOwner: amount(data.known), copiesWithoutVisibleOwner: amount(data.unknown),
    hiddenCopiesOnPage, skippedRows, hasMore, ...(hasMore ? { nextPage: page + 1 } : {}),
    owners: [...owners.values()],
  };
}

export function getItemOwners({ assetId, page, limit }) {
  const url = new URL(`https://routility.io/api/public/item-uaids/${assetId}`);
  url.search = new URLSearchParams({ page: page - 1, limit, filter: "all", sort: "since", dir: "desc" });
  const source = url.href;
  return cached(cache, source) || remember(cache, source, readOwnerPage(assetId, page, limit, source), 100, 60_000);
}

export async function getBundleOwners({ bundleId, page, limit }, readAliases) {
  const aliases = await readAliases();
  const assetIds = aliases?.get(`bundle:${bundleId}`)?.map(({ id }) => id) ?? [];
  const bundleMapping = {
    source: faceMapUrl,
    status: !aliases ? "unavailable" : assetIds.length > 1 ? "ambiguous" : assetIds.length ? "ok" : "not_found",
    assetIds,
  };
  if (bundleMapping.status !== "ok") {
    return { bundleId, bundleMapping, status: "unavailable", page, limit, owners: [], hasMore: null };
  }
  return { ...await getItemOwners({ assetId: assetIds[0], page, limit }), bundleId, bundleMapping };
}
