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
  const windowSales = tracked.sales?.filter(({ time }) => time >= cutoff && time < now) ?? [];
  const comparable = windowSales.filter(({ price, before }) => price != null && before != null);
  const greenCount = comparable.filter(({ price, before }) => price > before).length;
  return {
    status: tracked.status, source: targets.rolimonsSalesUrl(item),
    checkedAt: tracked.checkedAt ? iso(tracked.checkedAt) : null,
    from: iso(cutoff), through: iso(now),
    windowCovered: coversTrackedWindow(tracked, cutoff),
    trackedSales: tracked.status === "ok" ? windowSales.length : null,
    comparableSales: tracked.status === "ok" ? comparable.length : null,
    greenCount: tracked.status === "ok" ? greenCount : null,
    percent: percent(greenCount, comparable.length),
  };
}

function coversTrackedWindow(tracked, cutoff) {
  return tracked.status === "ok" && (tracked.sales.at(-1)?.time <= cutoff || trackedCoversAll(tracked));
}

function salesFrequency(resale, now, days, offsetDays = 0) {
  const volume = saleVolume(resale, now, days, offsetDays);
  return {
    ...volume,
    windowCovered: volume.status === "ok" && resale.volumeDays.at(-1)?.[0] <= Date.parse(volume.from),
    copiesPerDay: volume.copiesSold === null ? null : volume.copiesSold / days,
  };
}

function sellingPerformance(frequency, previousFrequency, green, previousGreen) {
  const volumeCovered = frequency.windowCovered && previousFrequency.windowCovered;
  const copiesPerDayChange = volumeCovered ? frequency.copiesPerDay - previousFrequency.copiesPerDay : null;
  const greenCovered = [green, previousGreen].every(({ windowCovered, comparableSales, trackedSales }) =>
    windowCovered && comparableSales > 0 && comparableSales === trackedSales);
  return {
    previousSalesFrequency: previousFrequency,
    copiesPerDayChange,
    copiesPerDayChangePercent: copiesPerDayChange === null ? null : percent(copiesPerDayChange, previousFrequency.copiesPerDay),
    previousGreenSales: previousGreen,
    greenSalesChangePercentagePoints: greenCovered ? green.percent - previousGreen.percent : null,
  };
}

function momentum(recent, longer, windowCovered) {
  const { start, end } = recent;
  // Compound daily rates put the last seven days and the preceding 23 days on the same scale.
  const rate = (from, to, days) => 100 * Math.expm1(Math.log(to / from) / days);
  const available = windowCovered && recent.status === "ok" && longer.status === "ok" && end === longer.end;
  const recentPercentPerDay = available ? rate(start, end, recent.days) : null;
  const priorPercentPerDay = available ? rate(longer.start, start, longer.days - recent.days) : null;
  return {
    status: available ? "ok" : "unavailable",
    recentPercentPerDay, priorPercentPerDay,
    changePercentagePointsPerDay: available ? recentPercentPerDay - priorPercentPerDay : null,
  };
}

function volatility(returns) {
  if (returns.length < 2) return null;
  const mean = returns.reduce((sum, value) => sum + value, 0) / returns.length;
  const squares = returns.reduce((sum, value) => sum + (value - mean) ** 2, 0);
  return Math.sqrt(squares / (returns.length - 1));
}

function drawdown(points) {
  if (points.length < 2) return null;
  let peak = points[0];
  let worst = { percent: 0, peak: null, trough: null };
  for (const point of points.slice(1)) {
    const loss = percent(peak.price - point.price, peak.price);
    if (loss > worst.percent) worst = { percent: loss, peak, trough: point };
    if (point.price >= peak.price) peak = point;
  }
  return worst;
}

function salePriceRisk(item, tracked, now, days) {
  const end = Math.floor(now / day) * day;
  const start = end - days * day;
  const sales = tracked.sales?.filter(({ time }) => time >= start && time < end) ?? [];
  const pricesByDay = new Map();
  let pricedSales = 0;
  for (const { time, price } of sales) {
    if (!(price > 0)) continue;
    const utcDay = Math.floor(time / day) * day;
    if (!pricesByDay.has(utcDay)) pricesByDay.set(utcDay, []);
    pricesByDay.get(utcDay).push(price);
    pricedSales++;
  }
  const points = [...pricesByDay].reverse().map(([time, prices]) => {
    prices.sort((a, b) => a - b);
    const middle = Math.floor(prices.length / 2);
    const price = (prices[middle] + prices[Math.floor((prices.length - 1) / 2)]) / 2;
    return { at: iso(time), price };
  });
  const returns = points.slice(1).map(({ price }, index) => percent(price - points[index].price, points[index].price));
  const windowCovered = coversTrackedWindow(tracked, start) && pricedSales === sales.length;
  return {
    status: tracked.status !== "ok" ? tracked.status : !windowCovered ? "partial" : "ok",
    source: targets.rolimonsSalesUrl(item), checkedAt: tracked.checkedAt ? iso(tracked.checkedAt) : null,
    days, from: iso(start), throughExclusive: iso(end), windowCovered,
    trackedSales: tracked.status === "ok" ? sales.length : null,
    pricedSales: tracked.status === "ok" ? pricedSales : null,
    saleDays: tracked.status === "ok" ? points.length : null,
    returnCount: tracked.status === "ok" ? returns.length : null,
    volatilityPercent: volatility(returns),
    maxDrawdown: drawdown(points),
  };
}

export async function readMarketSummary(item, resaleRequest = market.readResale(item)) {
  const [feed, tracked, resale, log] = await Promise.all([
    market.readItemFeed(), market.readTrackedSales(item), resaleRequest, readValueChangeLog(),
  ]);
  const now = Date.now();
  const row = feed?.get(targets.keyOf(item));
  const snapshot = { ...item, checkedAt: row?.checkedAt ?? null, value: row?.value || null, rap: row?.rap ?? null };
  const summaries = await Promise.all([7, 30].map(async (days) => {
    const cutoff = now - days * day;
    const values = row ? await valueHistory(snapshot, coveredValueLog(log, cutoff, now), cutoff) : { status: "unavailable" };
    const frequency = salesFrequency(resale, now, days);
    const green = greenSales(item, tracked, cutoff, now);
    const window = {
      days,
      valueChange: summarizeChange("value", days, snapshot, values, cutoff, now),
      rapChange: summarizeChange("rap", days, snapshot, tracked, cutoff, now),
      salesFrequency: frequency,
      greenSales: green,
      sellingPerformance: sellingPerformance(frequency, salesFrequency(resale, now, days, days),
        green, greenSales(item, tracked, cutoff - days * day, cutoff)),
      salePriceRisk: salePriceRisk(item, tracked, now, days),
    };
    return { window, values };
  }));
  const windows = summaries.map(({ window }) => window);
  const [recent, longer] = windows;
  const valueCutoff = now - longer.days * day;
  const interruptedValue = summaries[1].values.changes?.some(({ time, before, after }) =>
    time > valueCutoff && (before === null || after === null));
  return {
    asOf: iso(now), windows,
    momentum: {
      value: momentum(recent.valueChange, longer.valueChange, !interruptedValue),
      rap: momentum(recent.rapChange, longer.rapChange, longer.greenSales.windowCovered),
    },
    historicalSalePriceRisk: salePriceRisk(item, tracked, now, 90),
  };
}

export async function getMarketHistory(item, args) {
  const [records, summary] = await Promise.all([history(item, args), readMarketSummary(item)]);
  return { ...records, summary };
}
