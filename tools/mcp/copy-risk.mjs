import market from "../../extension/background/public-market.js";

const { request, cached, remember } = market;
const reportRegistry = "https://rotility.com/stolen";
const reportFeed = "https://rotility.com/api/ext/stolen";
const reportCache = new Map();
const dayMs = 86_400_000;
export const screeningLimit = 20;

async function fetchReports() {
  const { status, data } = await request(reportFeed);
  if (!Array.isArray(data?.copies)) {
    return { status: "unavailable", source: reportFeed, httpStatus: status };
  }

  const reports = new Map();
  const ambiguous = new Set();
  let partial = false;
  for (const row of data.copies) {
    const [uaid, item, , reportId, disputed = 0] = Array.isArray(row) ? row : [];
    if (!Number.isSafeInteger(uaid) || typeof item !== "string" || !/^(asset|bundle):[1-9]\d*$/.test(item) ||
        !Number.isSafeInteger(reportId) || reportId < 1 || (disputed !== 0 && disputed !== 1)) {
      partial = true;
      continue;
    }
    // Serial-only entries cannot be matched exactly to a UAID.
    if (uaid <= 0) continue;
    const key = String(uaid);
    const report = { item, reportId, disputed: disputed === 1 };
    const previous = reports.get(key);
    if (previous && (previous.reportId !== reportId || previous.item !== item || previous.disputed !== report.disputed)) {
      ambiguous.add(key);
      partial = true;
    }
    reports.set(key, report);
  }
  for (const key of ambiguous) reports.delete(key);

  return { source: reportFeed, status: "ok", checkedAt: new Date().toISOString(), partial, reports, ambiguous };
}

export function readCopyReports() {
  return cached(reportCache, reportFeed) || remember(reportCache, reportFeed,
    fetchReports().catch(() => ({ status: "unavailable", source: reportFeed })), 1, 5 * 60_000);
}

export function canCheckReports(uaid) {
  return Boolean(uaid) && Number.isSafeInteger(Number(uaid));
}

export function matchCopyReport({ uaid }, item, registry, ref) {
  if (!uaid) return { status: "no_uaid" };
  if (!canCheckReports(uaid)) return { status: "unsupported_uaid" };
  const source = ref(registry);
  if (registry.status !== "ok") return { status: registry.status, source };
  if (registry.ambiguous.has(uaid)) return { status: "conflicting_reports", source };
  const match = registry.reports.get(uaid);
  if (!match) return { status: registry.partial ? "incomplete" : "no_match", source };
  if (item && match.item !== item) return { status: "item_mismatch", source };
  return { status: match.disputed ? "disputed" : "active", source,
    url: `${reportRegistry}/${match.reportId}` };
}

export function screenOwnership(lookup, ref) {
  const { status, currentOwner, records, hasMore } = lookup;
  const source = ref(lookup);
  if (status !== "ok") return { coverage: { status, source }, flags: [] };

  const observations = new Map();
  for (const row of [currentOwner, ...records]) {
    if (!row || row.previousOwner) continue;
    const owners = observations.get(row.at) ?? new Set();
    owners.add(row.hidden ? null : row.ownerId ?? null);
    observations.set(row.at, owners);
  }

  const flags = new Map();
  const recent = [];
  let previousOwner, reviewable = false, gaps = 0;
  // Walk forward in time and restart after hidden or conflicting observations.
  for (const at of [...observations.keys()].sort()) {
    const owners = observations.get(at);
    const [owner] = owners;
    if (owners.size !== 1 || !owner) {
      recent.length = 0;
      previousOwner = undefined;
      gaps++;
      continue;
    }
    if (owner === previousOwner) continue;
    previousOwner = owner;
    recent.push({ owner, at });
    if (recent.length < 3) continue;

    reviewable = true;
    const [first, , last] = recent;
    recent.shift();
    const elapsed = Date.parse(last.at) - Date.parse(first.at);
    if (first.owner !== last.owner && elapsed <= dayMs) {
      flags.set("rapid_owner_changes", { type: "rapid_owner_changes", from: first.at, to: last.at, source });
    }
    if (first.owner === last.owner && elapsed <= 7 * dayMs) {
      flags.set("quick_return_to_owner", { type: "quick_return_to_owner", from: first.at, to: last.at, source });
    }
  }
  return {
    coverage: { status: reviewable ? "ok" : "insufficient_history", source,
      timestamps: observations.size, ambiguousOrHiddenTimestamps: gaps, hasMore },
    flags: [...flags.values()],
  };
}
