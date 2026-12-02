import market from "../../extension/background/public-market.js";
import { getItemOwners } from "./item-owners.mjs";
import { day, iso } from "./market-metrics.mjs";
import { faceMapUrl } from "./proofs.mjs";

const days = 30;
const range = "30d";
const pageSize = 50;
const maxPages = 120;
const maxPeers = 5;
const minPeers = 3;
const maxPriceRatio = 1.5;
const cache = new Map();

function priceOf(row) {
  if (row?.value > 0) return { amount: row.value, basis: "rolimons_value" };
  if (row?.rap > 0) return { amount: row.rap, basis: "rolimons_rap" };
  return null;
}

async function scanSwaps(assetId, from, asOf) {
  const signal = AbortSignal.timeout(40_000);
  const source = market.tradeHistoryUrl(assetId, 1, pageSize, range);
  const read = (page) => market.fetchTradeHistory(assetId, page, pageSize, { range, signal }).catch(() => null);
  const first = await read(1);
  const swaps = new Map();
  let pagesRead = 0;
  let excludedRows = 0;
  const result = (status, reason) => ({
    source, pagesRead, pagesReported: first?.pages ?? null, excludedRows, status,
    ...(reason && { reason }),
    ...(status === "ok" && { distinctSwaps: [...swaps.values()].filter((time) => time >= from && time <= asOf).length }),
  });
  if (first?.status !== "ok") return result("unavailable", "history_unavailable");
  if (first.pages > maxPages) return result("partial", "page_limit");

  for (let page = 1; page <= first.pages; page += 2) {
    if (signal.aborted) return result("partial", "scan_timeout");
    const pages = await Promise.all([
      page === 1 ? first : read(page),
      ...(page < first.pages ? [read(page + 1)] : []),
    ]);
    for (const snapshot of pages) {
      if (snapshot?.status !== "ok") return result("partial", signal.aborted ? "scan_timeout" : "history_unavailable");
      const expectedRows = Math.min(pageSize, first.total - (snapshot.page - 1) * pageSize);
      if (snapshot.total !== first.total || snapshot.pages !== first.pages || snapshot.records.length !== expectedRows) {
        return result("partial", "pagination_changed");
      }
      pagesRead++;
      for (const record of snapshot.records) {
        if (record.invalidReason === "missing-basket" || record.invalidReason === "target-absent") {
          excludedRows++;
          continue;
        }
        const time = Date.parse(record.firstObservedAt);
        if (!record.id || !Number.isFinite(time)) return result("partial", "invalid_observation");
        // The same swap can appear on multiple pages. Use its earliest reported observation.
        swaps.set(record.id, Math.min(time, swaps.get(record.id) ?? Infinity));
      }
    }
  }
  return result("ok");
}

async function measure(assetId) {
  const copies = await getItemOwners({ assetId, page: 1, limit: 1 });
  const asOf = Date.now();
  const from = asOf - days * day;
  const trackedCopies = copies.trackedCopies ?? null;
  const base = {
    assetId, from: iso(from), asOf: iso(asOf), trackedCopies,
    supplySource: copies.source, supplyCheckedAt: copies.checkedAt,
    swapsPer1000TrackedCopies: null, distinctSwaps: null,
  };
  if (!(trackedCopies > 0)) {
    return { ...base, status: "unavailable", reason: trackedCopies === 0 ? "no_tracked_copies" : "supply_unavailable" };
  }
  const { distinctSwaps, ...history } = await scanSwaps(assetId, from, asOf);
  return {
    ...base, status: history.status, reason: history.reason ?? null, history,
    ...(distinctSwaps != null && { distinctSwaps, swapsPer1000TrackedCopies: 1000 * distinctSwaps / trackedCopies }),
  };
}

function readMeasurement(assetId) {
  return market.cached(cache, assetId) || market.remember(cache, assetId, measure(assetId), 160,
    ({ status }) => status === "ok" ? 5 * 60_000 : market.failureTTL);
}

export async function getTradeDemand(item, readAliases) {
  const base = { rating: null, windowDays: days, evidenceType: "ownership_transfer_observation" };
  const key = `${item.kind}:${item.id}`;
  let assetId = item.id;
  if (item.kind === "bundle") {
    const aliases = await readAliases?.();
    const assets = aliases?.get(key) ?? [];
    const status = !aliases ? "unavailable" : assets.length > 1 ? "ambiguous" : assets.length ? "ok" : "not_found";
    base.bundleMapping = { source: faceMapUrl, status };
    if (status !== "ok") return { ...base, status: "unavailable", reason: "bundle_mapping_unavailable" };
    assetId = assets[0].id;
  }

  const [rolimons, utility] = await Promise.all([market.readItemFeed(), market.readUtility()]);
  const price = priceOf(rolimons?.get(key) ?? rolimons?.get(`asset:${assetId}`));
  const candidates = [];
  if (price && utility.items) {
    for (const id of utility.items.keys()) {
      if (id === assetId) continue;
      const peer = priceOf(rolimons?.get(`asset:${id}`));
      if (!peer) continue;
      const ratio = Math.max(price.amount, peer.amount) / Math.min(price.amount, peer.amount);
      if (ratio <= maxPriceRatio) candidates.push({ id, price: peer, ratio });
    }
  }
  candidates.sort((a, b) => a.ratio - b.ratio || a.id.localeCompare(b.id));
  const cohort = candidates.slice(0, maxPeers);
  const [target, peers] = await Promise.all([
    readMeasurement(assetId),
    cohort.length >= minPeers ? Promise.all(cohort.map(async ({ id, price }) => {
      const { assetId, status, reason, asOf, swapsPer1000TrackedCopies } = await readMeasurement(id);
      return { assetId, price, status, reason, asOf, swapsPer1000TrackedCopies };
    })) : [],
  ]);
  const rated = peers.filter((peer) => peer.status === "ok");
  const comparison = { maxPriceRatio, minPeers, eligiblePeers: candidates.length, ratedPeers: rated.length, peers };
  const result = { ...base, ...target, price, comparison };
  if (target.status !== "ok") return result;
  if (rated.length < minPeers) return { ...result, status: "unavailable",
    reason: !price ? "price_unavailable" : !utility.items ? "peer_feed_unavailable" : "insufficient_peers" };

  const rate = target.swapsPer1000TrackedCopies;
  const rank = rated.reduce((sum, peer) => {
    const peerRate = peer.swapsPer1000TrackedCopies;
    return sum + (rate > peerRate ? 1 : rate === peerRate ? 0.5 : 0);
  }, 0);
  const partial = rated.length !== peers.length;
  return { ...result, status: partial ? "partial" : "ok", reason: partial ? "peer_coverage" : null,
    rating: Math.round(100 * rank / rated.length) };
}
