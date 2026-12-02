import market from "../../extension/background/public-market.js";
import targets from "../../extension/shared/market_targets.js";
import { history, readValueChangeLog, rolimonsFeed, valueHistory } from "./data.mjs";
import { changeReason, coveredValueLog, day, iso, measuredChange, percent, saleVolume, trackedCoversAll } from "./market-metrics.mjs";

function summarizeChange(basis, days, item, data, cutoff, now) {
  const change = measuredChange({ basis, days }, item, data, cutoff, now);
  const status = change.difference !== null ? "ok" : data.status === "ok" ? "unavailable" : data.status;
  return {
    ...change, status,
    source: change.source ?? null,
    checkedAt: typeof data.checkedAt === "number" ? iso(data.checkedAt) : data.checkedAt ?? null,
    endSource: rolimonsFeed,
    ...(change.difference === null && {
      reason: item.checkedAt == null ? "missing_snapshot" : changeReason(item, data, change, now),
    }),
    ...(data.httpStatus !== undefined && { httpStatus: data.httpStatus }),
    ...(data.retryAt && { retryAt: data.retryAt }),
  };
}

function greenSales(item, tracked, cutoff, now) {
  const sales = tracked.sales?.filter(({ time }) => time <= now) ?? [];
  const windowSales = sales.filter(({ time }) => time >= cutoff);
  const comparable = windowSales.filter(({ price, before }) => price != null && before != null);
  const greenCount = comparable.filter(({ price, before }) => price > before).length;
  return {
    status: tracked.status, source: targets.rolimonsSalesUrl(item),
    checkedAt: tracked.checkedAt ? iso(tracked.checkedAt) : null,
    from: iso(cutoff), through: iso(now),
    windowCovered: tracked.status === "ok" && (sales.at(-1)?.time <= cutoff || trackedCoversAll(tracked)),
    trackedSales: tracked.status === "ok" ? windowSales.length : null,
    comparableSales: tracked.status === "ok" ? comparable.length : null,
    greenCount: tracked.status === "ok" ? greenCount : null,
    percent: percent(greenCount, comparable.length),
  };
}

export async function readMarketSummary(item, resaleRequest = market.readResale(item)) {
  const [feed, tracked, resale, log] = await Promise.all([
    market.readItemFeed(), market.readTrackedSales(item), resaleRequest, readValueChangeLog(),
  ]);
  const now = Date.now();
  const row = feed?.get(targets.keyOf(item));
  const snapshot = { ...item, checkedAt: row?.checkedAt ?? null, value: row?.value || null, rap: row?.rap ?? null };
  const windows = await Promise.all([7, 30].map(async (days) => {
    const cutoff = now - days * day;
    const values = row ? await valueHistory(snapshot, coveredValueLog(log, cutoff, now), cutoff) : { status: "unavailable" };
    const volume = saleVolume(resale, now, days);
    return {
      days,
      valueChange: summarizeChange("value", days, snapshot, values, cutoff, now),
      rapChange: summarizeChange("rap", days, snapshot, tracked, cutoff, now),
      salesFrequency: { ...volume, copiesPerDay: volume.copiesSold === null ? null : volume.copiesSold / days },
      greenSales: greenSales(item, tracked, cutoff, now),
    };
  }));
  return { asOf: iso(now), windows };
}

export async function getMarketHistory(item, args) {
  const [records, summary] = await Promise.all([history(item, args), readMarketSummary(item)]);
  return { ...records, summary };
}
