import targets from "../../extension/shared/market_targets.js";
import overpay from "../../extension/shared/item-overpay.js";
import { priceAt } from "../overpay/history.mjs";
import { shapeFor, validBasket } from "../overpay/stats.mjs";
import { readValueChanges } from "./data.mjs";
import { day, iso } from "./market-metrics.mjs";
import { currentBasketValue, currentProofOverpay, groupProofEvidence, proofRobux } from "./proofs.mjs";

const { keyOf } = targets;
const { distribution, recentDays } = overpay;

function basketQuantities(basket) {
  const quantities = new Map();
  for (const item of basket) {
    const key = keyOf(item);
    quantities.set(key, (quantities.get(key) ?? 0) + item.quantity);
  }
  return quantities;
}

function basketKey(basket) {
  return JSON.stringify([...basketQuantities(basket)].sort());
}

function orient(baskets, offered, offeredKeys) {
  const keys = baskets.map(basketKey);
  const exact = [0, 1].filter((side) => keys[side] === offeredKeys[0] && keys[1 - side] === offeredKeys[1]);
  if (exact.length) return exact.length === 1 ? { side: exact[0], match: "exact_baskets" } : null;
  const matchingSides = [0, 1].filter((side) => offered.some((_, index) => {
    const proofSide = index === 0 ? side : 1 - side;
    const shape = shapeFor(offered, index);
    return shape && shape === shapeFor(baskets, proofSide) && offeredKeys[index] === keys[proofSide];
  }));
  return matchingSides.length === 1 ? { side: matchingSides[0], match: "same_focal_item_and_shape" } : null;
}

function orientNearby(baskets, offered, offeredPrices, feed) {
  const proofPrices = baskets.map((basket) => currentBasketValue(basket, feed));
  if ([...offeredPrices, ...proofPrices].some((value) => !(value > 0))) return null;
  const matches = [0, 1].filter((side) => offered.some((basket, index) => {
    const proofSide = index === 0 ? side : 1 - side;
    const otherKeys = new Set([...offered[1 - index], ...baskets[1 - proofSide]].map(keyOf));
    const proposed = basketQuantities(basket);
    const proven = basketQuantities(baskets[proofSide]);
    const shared = [...proposed].flatMap(([key, count]) => {
      if (!proven.has(key) || otherKeys.has(key)) return [];
      const [kind, id] = key.split(":");
      return [{ kind, id, quantity: Math.min(count, proven.get(key)) }];
    });
    const overlap = currentBasketValue(shared, feed);
    const opposingRatio = proofPrices[1 - proofSide] / offeredPrices[1 - index];
    return overlap >= Math.max(offeredPrices[index], proofPrices[proofSide]) / 2 &&
      opposingRatio >= 0.5 && opposingRatio <= 2;
  }));
  return matches.length === 1 ? { side: matches[0], match: "shared_main_items" } : null;
}

function summarizeOverpay(samples) {
  const values = samples.flatMap(({ overpay }) => overpay == null ? [] : [overpay]);
  return {
    sampleSize: values.length,
    ...distribution(values),
    range: values.length ? [values[0], values.at(-1)] : null,
  };
}

function chooseOverpay(samples) {
  const priced = samples.filter(({ overpay }) => overpay != null);
  const choices = priced.length ? priced : samples;
  const best = choices.find(({ dateBasis }) => dateBasis === "reported_completion") ?? choices[0];
  return priced.some(({ overpay }) => overpay !== best.overpay)
    ? { ...best, overpay: null, reason: "conflicting_proof_amounts" } : best;
}

function frequencyDate(group) {
  return group.toSorted((a, b) => (a.dateBasis === "discord_post") - (b.dateBasis === "discord_post") ||
    Date.parse(a.at) - Date.parse(b.at))[0];
}

function tradeFrequency(distinct, now) {
  return {
    scope: "returned_proof_sample",
    windows: [7, recentDays].map((days) => {
      const start = now - days * day;
      const matches = distinct.filter(({ at }) => Date.parse(at) > start);
      return {
        days, fromExclusive: iso(start), to: iso(now), observedTrades: matches.length,
        tradesPerDay: matches.length / days,
        exactBasketTrades: matches.filter(({ match }) => match === "exact_baskets").length,
        completionDatedTrades: matches.filter(({ dateBasis }) => dateBasis === "reported_completion").length,
      };
    }),
  };
}

async function historicalOverpay(groups, readHistory, now) {
  const targets = new Map();
  for (const { dateBasis, proof, side } of groups.flat()) {
    if (dateBasis !== "reported_completion" || proof.afterFees?.netRobux?.[side] == null) continue;
    for (const item of proof.baskets.flat()) targets.set(keyOf(item), item);
  }
  const histories = new Map();
  const items = [...targets];
  for (let start = 0; start < items.length; start += 8) {
    await Promise.all(items.slice(start, start + 8).map(async ([key, item]) => {
      histories.set(key, await readHistory(item));
    }));
  }
  const samples = groups.map((group) => chooseOverpay(group.map(({ proof, side, offsetMinutes, ...reference }) => {
    const { at, dateBasis } = reference;
    const robux = proof.afterFees?.netRobux?.[side];
    if (dateBasis !== "reported_completion") return { ...reference, overpay: null, reason: "missing_completion_date" };
    if (robux == null) return { ...reference, overpay: null, reason: "unknown_robux_or_fee" };
    const totals = proof.baskets.map((basket) => {
      let total = 0;
      for (const item of basket) {
        const history = histories.get(keyOf(item));
        const price = history?.status === "ok" ? priceAt(history, at, offsetMinutes, now) : null;
        if (!price) return null;
        total += price.value * item.quantity;
      }
      return Number.isSafeInteger(total) ? total : null;
    });
    if (totals.includes(null)) return { ...reference, overpay: null, reason: "missing_dated_assigned_value" };
    const net = totals[1 - side] - totals[side] + robux;
    return Number.isSafeInteger(net) ? { ...reference, overpay: net }
      : { ...reference, overpay: null, reason: "invalid_overpay" };
  }))).sort((a, b) => Date.parse(b.at) - Date.parse(a.at) || a.postId.localeCompare(b.postId));
  const summary = summarizeOverpay(samples);
  return {
    priceBasis: "rolimons_assigned_value_at_reported_completion",
    ...summary,
    unpricedCount: samples.length - summary.sampleSize,
    samples,
    sources: Object.fromEntries(items.map(([key]) => {
      const { changes, ...metadata } = histories.get(key);
      return [key, metadata];
    })),
  };
}

function proofHashes(proof) {
  return [proof.evidenceSha256].flat().filter(Boolean).map((hash) => hash.toLowerCase());
}

export async function comparableOverpay({ given, received, proofRecords, feed, tradeId, now = Date.now(),
  readHistory = readValueChanges }) {
  if (!given || !received || [given, received].some(({ items }) =>
    items.some(({ item, resolution }) => !item || resolution))) return null;
  const offered = [given, received].map(({ items }) => items.map(({ item, quantity }) => {
    const [kind, id] = item.split(":");
    return { kind, id, quantity };
  }));
  if (!offered.every(validBasket)) return null;

  const offeredKeys = offered.map(basketKey);
  const prices = offered.map((basket) => currentBasketValue(basket, feed));
  const windowStart = now - recentDays * day;
  const inWindow = (time) => time > windowStart && time <= now;
  const diagnostics = {
    candidatesFound: proofRecords.size, wrongTradeShape: 0, unparsedProofs: 0,
    pricingFailures: 0, outsideWindow: 0, excludedTradePosts: 0,
  };
  const candidates = [];
  for (const [postId, post] of proofRecords) {
    const review = post.reviewed ?? (post.baskets ? post : null);
    const indexed = (post.screenshots ?? []).filter(({ status }) => status === "indexed");
    const reviewedHashes = review ? proofHashes(review) : [];
    const parsed = [...(review ? [review] : []), ...indexed].filter(({ baskets }) =>
      baskets?.length === 2 && baskets.every(validBasket));
    if (!parsed.length) diagnostics.unparsedProofs++;
    let excluded = false;
    for (const proof of parsed) {
      const hashes = proofHashes(proof);
      const associatedReview = proof === review || hashes.some((hash) => reviewedHashes.includes(hash));
      const reviewedDate = associatedReview && review.completedAtReported != null;
      const proofTradeId = proof.tradeId ?? (associatedReview ? review.tradeId : null);
      const keys = hashes.map((hash) => `image:${hash}`);
      if (proofTradeId) keys.push(`trade:${proofTradeId}`);
      if (tradeId && proofTradeId === tradeId) {
        excluded = true;
        candidates.push({ keys, evidence: { excluded: true } });
        continue;
      }
      const at = reviewedDate ? review.completedAtReported : proof.postedAt ?? post.postedAt;
      const time = Date.parse(at);
      if (!inWindow(time)) diagnostics.outsideWindow++;
      if (!Number.isFinite(time)) continue;
      const comparable = orient(proof.baskets, offered, offeredKeys) ??
        orientNearby(proof.baskets, offered, prices, feed);
      if (!comparable) {
        if (inWindow(time)) diagnostics.wrongTradeShape++;
        continue;
      }
      const { side, match } = comparable;
      candidates.push({
        keys,
        evidence: { postId, ...(proof.attachment ? { attachment: proof.attachment } : {}), match, at,
          dateBasis: reviewedDate ? "reported_completion" : "discord_post",
          proof, side, offsetMinutes: reviewedDate ? review.offsetMinutes : null },
      });
    }
    if (excluded) diagnostics.excludedTradePosts++;
  }

  const groups = [];
  const nearbyGroups = [];
  const distinct = [];
  for (const group of groupProofEvidence(candidates)) {
    if (group.some(({ excluded }) => excluded)) continue;
    const direct = group.filter(({ match }) => match !== "shared_main_items");
    const chosen = direct.length ? direct : group;
    const dated = frequencyDate(chosen);
    if (!inWindow(Date.parse(dated.at))) continue;
    const inRange = chosen.filter(({ at }) => inWindow(Date.parse(at)));
    if (!direct.length) {
      nearbyGroups.push(inRange);
      continue;
    }
    distinct.push(dated);
    groups.push(inRange);
  }
  const priceGroups = (matches) => matches.map((group) => chooseOverpay(group.map(({ proof, side, offsetMinutes, ...reference }) =>
    ({ ...reference, ...currentProofOverpay(proof, side, feed),
      ...(reference.match === "shared_main_items" ? {
        give: proof.baskets[side].map(({ id, kind, quantity }) => ({ id, kind, quantity })),
        receive: proof.baskets[1 - side].map(({ id, kind, quantity }) => ({ id, kind, quantity })),
        netRobux: proof.afterFees?.netRobux?.[side] ?? null,
      } : {}),
    }))))
    .sort((a, b) => Date.parse(b.at) - Date.parse(a.at) || a.postId.localeCompare(b.postId));
  const samples = priceGroups(groups);
  const nearbySamples = priceGroups(nearbyGroups);
  const summary = summarizeOverpay(samples);
  diagnostics.pricingFailures = samples.length - summary.sampleSize;
  const payments = [given, received].map(({ robux }) => ({ amount: robux, basis: "offered" }));
  const proposed = proofRobux(offered, payments, prices.map((value) => ({ value }))).netValue[0];
  return {
    priceBasis: "current_rolimons_value_or_rap",
    priceAsOf: feed?.size ? new Date(feed.values().next().value.checkedAt).toISOString() : null,
    perspective: "received_minus_given_after_robux_fee",
    window: { fromExclusive: iso(windowStart), to: iso(now) },
    proposedOverpay: Number.isSafeInteger(proposed) ? proposed : null,
    comparableCount: samples.length, diagnostics,
    ...summary,
    samples,
    nearby: { comparableCount: nearbySamples.length, ...summarizeOverpay(nearbySamples), samples: nearbySamples },
    tradeFrequency: tradeFrequency(distinct, now),
    historicalOverpay: await historicalOverpay(groups, readHistory, now),
  };
}
