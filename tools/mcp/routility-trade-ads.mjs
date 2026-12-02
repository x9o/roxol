import market from "../../extension/background/public-market.js";
import targets from "../../extension/shared/market_targets.js";

export const routilityAdsSource = "https://routility.io/api/ads/";
const { idOf } = targets;
const maxPages = 10;
const pageSize = 24;

function parseSide(entries, robux) {
  if (!Array.isArray(entries) || !Number.isSafeInteger(robux) || robux < 0) return null;
  const ids = [];
  const tags = [];
  const names = new Map();
  let usd = 0;
  let valueTarget;
  for (const entry of entries) {
    const id = idOf(entry?.asset_id);
    const assetId = typeof entry?.asset_id === "string" ? entry.asset_id : "";
    if (id) {
      ids.push(id);
      if (typeof entry.name === "string" && entry.name) names.set(id, entry.name);
    } else if (entry?.type === "tag" && typeof entry.tag === "string") tags.push(entry.tag);
    else if (assetId.startsWith("usd-") && Number.isFinite(entry.usd) && entry.usd > 0) usd += entry.usd;
    else if (assetId.startsWith("value-") && Number.isSafeInteger(entry.value) && entry.value >= 0) valueTarget = entry.value;
    else if (!assetId.startsWith("robux-")) return null;
  }
  return { ids, tags, names, robux,
    ...(usd > 0 ? { usd } : {}), ...(valueTarget === undefined ? {} : { valueTarget }) };
}

function parseAd(row) {
  const adId = row?.id;
  const seconds = row?.created_at;
  const offered = parseSide(row?.offering, row?.offering_robux);
  const requested = parseSide(row?.looking_for, row?.looking_robux);
  if (typeof adId !== "string" || !adId || !Number.isSafeInteger(seconds) || seconds <= 0 || seconds > 8.64e12 ||
      !offered || !requested) return null;
  const listing = new URL("/trade-ads", routilityAdsSource);
  if (offered.ids.length) listing.searchParams.set("offer", [...new Set(offered.ids)].join(","));
  if (requested.ids.length) listing.searchParams.set("want", [...new Set(requested.ids)].join(","));
  return {
    provider: "routility", adId, userId: idOf(row.roblox_id),
    username: typeof row.roblox_username === "string" && row.roblox_username ? row.roblox_username : null,
    time: seconds * 1000, offered, requested, url: listing.href, urlKind: "listing",
  };
}

export async function readRoUtilityAds({ offeredIds, requestedIds, direction, oldestTime }) {
  const url = new URL(routilityAdsSource);
  // One item per side is a safe prefilter. Roxol checks the complete baskets and repeated copies.
  if (offeredIds.length) url.searchParams.set("offer_items", offeredIds[0]);
  if (requestedIds.length) url.searchParams.set("want_items", requestedIds[0]);
  if (direction) url.searchParams.set("want_tags", direction);
  const ads = new Map();
  let pagesFetched = 0;
  let skippedAds = 0;
  let providerTotal = null;
  let reason = "page_limit";
  let httpStatus;
  for (let page = 0; page < maxPages; page++) {
    url.searchParams.set("page", String(page));
    // Each page uses the shared market client's own request timeout.
    let response;
    try {
      response = await market.request(url.href);
    } catch (error) {
      reason = error?.name === "TimeoutError" ? "timeout" : "request_failed";
      break;
    }
    const data = response?.data;
    if (response.status !== 200 || !Array.isArray(data?.ads) ||
        !Number.isSafeInteger(data.total) || data.total < 0 || data.page !== page) {
      reason = response.status === 200 ? "invalid_response" : "request_failed";
      httpStatus = response.status;
      break;
    }
    pagesFetched++;
    providerTotal = data.total;
    for (const row of data.ads) {
      const ad = parseAd(row);
      if (ad) ads.set(ad.adId, ad);
      else skippedAds++;
    }
    const olderThanCutoff = data.ads.some((row) => Number.isSafeInteger(row?.created_at) &&
      row.created_at * 1000 < oldestTime);
    if (!data.ads.length || (page + 1) * pageSize >= data.total || olderThanCutoff) {
      reason = skippedAds ? "invalid_ads" : null;
      break;
    }
  }
  return {
    status: !pagesFetched ? "unavailable" : reason ? "partial" : "ok", source: routilityAdsSource,
    pagesFetched, skippedAds, providerTotal, ads: [...ads.values()],
    ...(reason ? { reason } : {}), ...(httpStatus ? { httpStatus } : {}),
  };
}
