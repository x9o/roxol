import targets from "../../extension/shared/market_targets.js";

export const day = 86_400_000;
export const iso = (time) => new Date(time).toISOString();
export const percent = (difference, base) => base > 0 ? 100 * difference / base : null;

export function coveredValueLog(log, cutoff, now) {
  return log?.oldest <= cutoff && log?.newest <= now ? log : null;
}

export function saleVolume(data, now, days, offsetDays = 0) {
  const today = Math.floor(now / day) * day;
  const end = today - offsetDays * day;
  const start = end - days * day;
  // The legacy endpoint can return a frozen pre-migration history for collectible assets.
  const latestPoint = Math.max(data.volumeDays?.[0]?.[0] ?? 0, data.daily?.[0]?.time_ms ?? 0);
  const stale = data.status === "ok" && data.source?.startsWith("https://economy.roblox.com/") && latestPoint < today - 30 * day;
  const incomplete = data.daily?.some(({ time_ms: time, volume }) => time >= start && time < end && volume === null);
  const volumes = stale || incomplete ? null : data.volumeDays?.filter(([time]) => time >= start && time < end);
  const latestSaleDay = volumes?.find(([, count]) => count > 0)?.[0];
  return {
    status: volumes ? "ok" : stale ? "stale" : "unavailable",
    source: data.source ?? null, checkedAt: data.checkedAt ? iso(data.checkedAt) : null,
    from: iso(start), throughExclusive: iso(end),
    copiesSold: volumes ? volumes.reduce((sum, [, count]) => sum + count, 0) : null,
    latestSaleDay: latestSaleDay ? iso(latestSaleDay) : null,
  };
}

export function measuredChange({ basis, days }, item, data, cutoff, now) {
  const source = basis === "value" ? data.source : targets.rolimonsSalesUrl(item);
  const end = item[basis];
  let start = null;
  let startEvidenceAt = null;
  if (basis === "value") {
    const changes = data.changes ?? [];
    const latest = changes.at(-1);
    if (latest && latest.time <= now && latest.after === end) {
      const prior = changes.findLast(({ time }) => time <= cutoff);
      const next = prior ?? changes[0];
      const value = prior ? next.after : next.before;
      start = targets.amount(value) || null;
      startEvidenceAt = start === null ? null : iso(next.time);
    } else if (!latest && data.windowCovered) {
      start = end;
    }
  } else {
    const sales = data.sales?.filter(({ time }) => time <= now) ?? [];
    const prior = sales.find(({ time }) => time <= cutoff);
    const next = sales.findLast(({ time }) => time > cutoff);
    // Pre-sale RAP on the first post-cutoff sale fills gaps where that earlier sale has no post-sale figure.
    if (prior || (next && trackedCoversAll(data))) {
      start = prior?.after ?? next?.before ?? null;
      startEvidenceAt = start === null ? null : iso(prior?.after != null ? prior.time : next.time);
    }
  }
  const difference = start > 0 && end > 0 ? end - start : null;
  return {
    basis, days, from: iso(cutoff), start, startEvidenceAt,
    end, endObservedAt: item.checkedAt != null ? iso(item.checkedAt) : null, difference,
    percent: difference === null ? null : percent(difference, start), source,
  };
}

export function trackedCoversAll({ count, sales }) {
  return count != null && count === sales?.length;
}

export function changeReason(item, data, delta, now) {
  let reason = data.reason ?? data.status;
  if (data.status === "ok") {
    const latest = data.changes?.at(-1);
    if (delta.basis === "value" && !latest) reason = "empty_history";
    else if (latest?.time > now) reason = "future_history";
    else if (latest && latest.after !== item.value) reason = "snapshot_mismatch";
    else reason = "no_cutoff_value";
  }
  return reason;
}
