import market from "../../extension/background/public-market.js";
import { getItemStats } from "./data.mjs";
import { readMarketSummary } from "./market-history.mjs";
import { iso } from "./market-metrics.mjs";

function provenance({ source, status, checkedAt, httpStatus }) {
  return { source: source ?? null, status,
    checkedAt: typeof checkedAt === "number" ? iso(checkedAt) : checkedAt ?? null,
    ...(httpStatus != null && { httpStatus }) };
}

function valuation(snapshot, unassignedValue) {
  const { value } = snapshot.data ?? {};
  const status = snapshot.status === "ok" && !(value > 0)
    ? value === unassignedValue ? "unassigned" : "not_reported"
    : snapshot.status;
  return { ...provenance(snapshot), value: value > 0 ? value : null,
    status };
}

function currentRap(stats, resale) {
  // Retain the common RAP basis used by trade context and reseller-depth benchmarks.
  for (const [provider, amount, snapshot] of [
    ["rolimons", stats.rolimons.data?.rap, stats.rolimons],
    ["roblox", stats.roblox.data?.rap, stats.roblox],
    ["robloxResale", resale.rap, resale],
    ["routility", stats.routility.data?.rap, stats.routility],
  ]) {
    if (amount != null) return { ...provenance(snapshot), amount, provider };
  }
  return { source: null, status: "unavailable", checkedAt: null, amount: null, provider: null };
}

export async function getItemProfile(item, statsRequest = getItemStats(item)) {
  const resaleRequest = market.readResale(item);
  const [stats, resale, summary] = await Promise.all([
    statsRequest, resaleRequest, readMarketSummary(item, resaleRequest),
  ]);
  const { rolimons, routility, roblox, robloxResellerDepth } = stats;
  return {
    item, asOf: summary.asOf,
    name: (rolimons.data?.name ?? roblox.data?.name ?? routility.data?.name)?.trim() ?? null,
    valuations: { rolimons: valuation(rolimons, null), routility: valuation(routility, 0) },
    rap: currentRap(stats, resale),
    robloxResellerDepth,
    windows: summary.windows,
  };
}
