import targets from "../../extension/shared/market_targets.js";
import overpay from "../../extension/shared/item-overpay.js";
import { shapeFor, validBasket } from "../overpay/stats.mjs";
import { proofRobux } from "./proofs.mjs";

const { keyOf } = targets;
const { currentPrice, distribution, recentDays } = overpay;

function basketKey(basket) {
  const quantities = new Map();
  for (const item of basket) {
    const key = keyOf(item);
    quantities.set(key, (quantities.get(key) ?? 0) + item.quantity);
  }
  return JSON.stringify([...quantities].sort());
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

function basketValue(basket, feed) {
  let total = 0;
  for (const { id, kind, quantity } of basket) {
    const price = currentPrice(feed, id, kind);
    if (!price) return null;
    total += price.value * quantity;
  }
  return Number.isSafeInteger(total) ? total : null;
}

export function comparableOverpay({ given, received, proofRecords, feed, tradeId, now = Date.now() }) {
  if (!given || !received || [given, received].some(({ items }) =>
    items.some(({ item, resolution }) => !item || resolution))) return null;
  const offered = [given, received].map(({ items }) => items.map(({ item, quantity }) => {
    const [kind, id] = item.split(":");
    return { kind, id, quantity };
  }));
  if (!offered.every(validBasket)) return null;

  const offeredKeys = offered.map(basketKey);
  const windowStart = now - recentDays * 86_400_000;
  const diagnostics = {
    candidatesFound: proofRecords.size, wrongTradeShape: 0, unparsedProofs: 0,
    pricingFailures: 0, outsideWindow: 0, excludedTradePosts: 0,
  };
  const candidates = [];
  for (const [postId, post] of proofRecords) {
    const review = post.reviewed ?? (post.baskets ? post : null);
    if (tradeId && review?.tradeId === tradeId) {
      diagnostics.excludedTradePosts++;
      continue;
    }
    const indexed = (post.screenshots ?? []).filter(({ status }) => status === "indexed");
    const parsed = [...(review ? [review] : []), ...indexed].filter(({ baskets }) =>
      baskets?.length === 2 && baskets.every(validBasket));
    if (!parsed.length) diagnostics.unparsedProofs++;
    for (const proof of parsed) {
      const hashes = proof === review ? proof.evidenceSha256 : [proof.evidenceSha256];
      const reviewedDate = proof === review || (review && hashes.some((hash) => review.evidenceSha256.includes(hash)));
      const at = reviewedDate ? review.completedAtReported : proof.postedAt ?? post.postedAt;
      const time = Date.parse(at);
      if (!(time > windowStart && time <= now)) {
        diagnostics.outsideWindow++;
        continue;
      }
      const comparable = orient(proof.baskets, offered, offeredKeys);
      if (!comparable) {
        diagnostics.wrongTradeShape++;
        continue;
      }
      const { side, match } = comparable;
      const [give, receive] = [side, 1 - side].map((index) => basketValue(proof.baskets[index], feed));
      const robux = proof.afterFees?.netRobux?.[side];
      let reason = give == null || receive == null ? "missing_market_price" :
        robux == null ? "unknown_robux_or_fee" : null;
      const net = reason ? null : receive - give + robux;
      if (!reason && !Number.isSafeInteger(net)) reason = "invalid_overpay";
      candidates.push({
        hashes,
        sample: { postId, ...(proof.attachment ? { attachment: proof.attachment } : {}), match, at,
          dateBasis: reviewedDate ? "reported_completion" : "discord_post",
          overpay: reason ? null : net, ...(reason ? { reason } : {}) },
      });
    }
  }

  // A reviewed export can link several images from the same trade.
  const groups = new Set();
  const byHash = new Map();
  for (const { hashes, sample } of candidates) {
    const matches = new Set(hashes.map((hash) => byHash.get(hash)).filter(Boolean));
    const group = { hashes: new Set(hashes), samples: [sample] };
    for (const previous of matches) {
      groups.delete(previous);
      for (const hash of previous.hashes) group.hashes.add(hash);
      group.samples.push(...previous.samples);
    }
    groups.add(group);
    for (const hash of group.hashes) byHash.set(hash, group);
  }
  const samples = [...groups].map(({ samples }) => {
    const priced = samples.filter(({ overpay }) => overpay != null);
    const choices = priced.length ? priced : samples;
    const best = choices.find(({ dateBasis }) => dateBasis === "reported_completion") ?? choices[0];
    return priced.some(({ overpay }) => overpay !== best.overpay)
      ? { ...best, overpay: null, reason: "conflicting_proof_amounts" } : best;
  }).sort((a, b) => Date.parse(b.at) - Date.parse(a.at) || a.postId.localeCompare(b.postId));
  const values = samples.flatMap(({ overpay }) => overpay == null ? [] : [overpay]);
  diagnostics.pricingFailures = samples.length - values.length;
  const prices = offered.map((basket) => basketValue(basket, feed));
  const payments = [given, received].map(({ robux }) => ({ amount: robux, basis: "offered" }));
  const proposed = proofRobux(offered, payments, prices.map((value) => ({ value }))).netValue[0];
  return {
    priceBasis: "current_rolimons_value_or_rap",
    priceAsOf: feed?.size ? new Date(feed.values().next().value.checkedAt).toISOString() : null,
    perspective: "received_minus_given_after_robux_fee",
    window: { fromExclusive: new Date(windowStart).toISOString(), to: new Date(now).toISOString() },
    proposedOverpay: Number.isSafeInteger(proposed) ? proposed : null,
    sampleSize: values.length, comparableCount: samples.length, diagnostics,
    ...distribution(values),
    range: values.length ? [Math.min(...values), Math.max(...values)] : null,
    samples,
  };
}
