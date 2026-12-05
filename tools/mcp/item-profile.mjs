import market from "../../extension/background/public-market.js";
import { getItemStats } from "./data.mjs";
import { readMarketSummary } from "./market-history.mjs";
import { iso, percent } from "./market-metrics.mjs";
import { getTradeDemand } from "./trade-demand.mjs";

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

function compareValuations({ rolimons, routility }) {
  if (rolimons.status !== "ok" || routility.status !== "ok") {
    return { status: "unavailable", difference: null, percent: null };
  }
  const difference = routility.value - rolimons.value;
  return { status: "ok", difference, percent: percent(difference, rolimons.value) };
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

function roUtilitySupply(snapshot) {
  const { copies = null, premiumCopies = null, existingCopies = null } = snapshot.data ?? {};
  const status = snapshot.status === "ok" && copies === null && premiumCopies === null && existingCopies === null
    ? "not_reported" : snapshot.status;
  return { ...provenance(snapshot), status, copies, premiumCopies, existingCopies };
}

export async function getItemProfile(item, statsRequest = getItemStats(item), readAliases) {
  const resaleRequest = market.readResale(item);
  const [stats, resale, marketSummary, tradeDemand] = await Promise.all([
    statsRequest, resaleRequest, readMarketSummary(item, resaleRequest), getTradeDemand(item, readAliases),
  ]);
  const { rolimons, routility, roblox, robloxResellerDepth } = stats;
  const tier = rolimons.data?.demand ?? null;
  const valuations = { rolimons: valuation(rolimons, null), routility: valuation(routility, 0) };
  return {
    item, ...marketSummary,
    name: (rolimons.data?.name ?? roblox.data?.name ?? routility.data?.name)?.trim() ?? null,
    valuations,
    valuationComparison: compareValuations(valuations),
    rap: currentRap(stats, resale),
    rolimonsDemand: { ...provenance(rolimons),
      status: rolimons.status === "ok" && tier === null ? "not_reported" : rolimons.status, tier },
    tradeDemand,
    supply: {
      rolimons: stats.rolimonsSupply,
      routility: roUtilitySupply(routility),
      circulatingCopies: { status: "unsupported", count: null },
    },
    robloxResellerDepth,
  };
}
