import { z } from "zod";
import market from "../../extension/background/public-market.js";
import { tradeRobuxAfterFee } from "./proofs.mjs";
import { findRepeatedUaids, inventoryAssetsInput } from "./player-inventory.mjs";
import { advertisedTradesInput, containsItems, evaluateAdFit } from "./outbound-ad-fit.mjs";
import { matchesTradeDirection, receiveDemandInput, tradeDirectionInput, tradeShape } from "./outbound-shape.mjs";

const id = z.string().regex(/^[1-9]\d{0,19}$/);
const maxAmount = Math.floor(Number.MAX_SAFE_INTEGER / 8);
export const overpayAmount = z.number().int().min(-maxAmount).max(maxAmount);
const maxGrossRobux = 1_000_000_000;
const grossRobux = z.number().int().min(0).max(maxGrossRobux).optional();
const searchBudget = 100_000;

export const outboundCandidatesInput = z.strictObject({
  myAssets: inventoryAssetsInput,
  partnerAssets: inventoryAssetsInput,
  pricesByAssetId: z.record(id, z.number().int().min(1).max(maxAmount))
    .describe("Positive item prices in Robux on one consistent basis."),
  rapByAssetId: z.record(id, z.number().int().min(0).max(maxAmount)).optional()
    .describe("Current RAP by asset for estimating the Robux cap on sides that add Robux."),
  targetAssetId: id.optional(),
  receiveAssetIds: z.array(id).min(1).max(4).optional()
    .describe("Exact partner item basket, including the target when supplied. Repeat IDs for extra copies."),
  automaticBaskets: z.boolean().default(false)
    .describe("Search up to four copies per side. When set, targetAssetId requires the target anywhere in the receive basket."),
  ads: advertisedTradesInput.describe("Partner ads from discovery or ad search. Automatic baskets seed from these ads and report their fit."),
  receiveDemand: receiveDemandInput,
  tradeDirection: tradeDirectionInput,
  allowRapOnlyAdds: z.boolean().default(false)
    .describe("Allow RAP-only exceptions after the primary item in an exact receive basket. The primary item is targetAssetId or the first receiveAssetIds entry."),
  giveRobux: grossRobux.describe("Fixed gross Robux you offer."),
  receiveRobux: grossRobux.describe("Fixed gross Robux you request from the partner."),
  minOverpay: overpayAmount.default(0),
  maxOverpay: overpayAmount,
  limit: z.number().int().min(1).max(50).default(10),
}).refine(({ minOverpay, maxOverpay }) => minOverpay <= maxOverpay,
  "Minimum overpay must be at most maximum overpay.")
  .refine(({ targetAssetId, receiveAssetIds }) => !targetAssetId || !receiveAssetIds || receiveAssetIds.includes(targetAssetId),
    "The exact partner basket must contain the target asset.")
  .refine(({ allowRapOnlyAdds, receiveDemand, receiveAssetIds }) => !allowRapOnlyAdds ||
    (receiveDemand && receiveAssetIds?.length > 1), "RAP-only add exceptions require receiveDemand and an exact multi-item basket.")
  .refine(({ giveRobux, receiveRobux, rapByAssetId }) => !(giveRobux || receiveRobux) || Boolean(rapByAssetId),
    "Provide current RAP by asset when adding Robux to either side.");

function pricedAssets(assets, prices, inconsistentUaids, unpricedAssetIds) {
  const available = new Map();
  for (const { assetId, copies } of assets) {
    for (const copy of copies) {
      if (copy.holdStatus === "on_hold" || inconsistentUaids.has(copy.uaid)) continue;
      const price = prices[assetId];
      if (price === undefined) {
        unpricedAssetIds.add(assetId);
        continue;
      }
      if (!available.has(assetId)) available.set(assetId, { id: assetId, price, copies: [] });
      available.get(assetId).copies.push(copy);
    }
  }
  for (const asset of available.values()) {
    asset.copies.sort((a, b) => Number(a.holdStatus === "unknown") - Number(b.holdStatus === "unknown") ||
      a.uaid.localeCompare(b.uaid));
  }
  return [...available.values()].sort((a, b) => a.price - b.price || a.id.localeCompare(b.id));
}

function exactBasket(byId, ids, missing = new Set()) {
  const quantities = new Map();
  const items = [];
  const unknownHoldUaids = [];
  let total = 0;
  for (const id of ids) {
    const index = quantities.get(id) ?? 0;
    quantities.set(id, index + 1);
    const asset = byId.get(id);
    const copy = asset?.copies[index];
    if (!copy) {
      missing.add(id);
      continue;
    }
    items.push({ id, uaid: copy.uaid });
    if (copy.holdStatus === "unknown") unknownHoldUaids.push(copy.uaid);
    total += asset.price;
  }
  return missing.size ? null : { items, total, unknownHoldUaids };
}

function collectBaskets(assets, maxCopies, minTotal, maxTotal, accept) {
  let checked = 0;
  let truncated = false;
  const highestPrice = assets.at(-1)?.price ?? 0;
  if (minTotal > maxTotal || minTotal > maxCopies * highestPrice) return { checked, truncated };
  function collect(start, total, items, unknown) {
    for (let index = start; index < assets.length; index++) {
      const { id, price, copies } = assets[index];
      if (total + price > maxTotal) break;
      const nextItems = [...items];
      const nextUnknown = [...unknown];
      const slots = Math.min(maxCopies - items.length, copies.length);
      for (let count = 1; count <= slots; count++) {
        const nextTotal = total + count * price;
        if (nextTotal > maxTotal) break;
        if (checked === searchBudget) {
          truncated = true;
          return;
        }
        checked++;
        const { uaid, holdStatus } = copies[count - 1];
        nextItems.push({ id, uaid });
        if (holdStatus === "unknown") nextUnknown.push(uaid);
        if (nextTotal >= minTotal) accept(nextTotal, nextItems, nextUnknown);
        const remaining = maxCopies - nextItems.length;
        if (remaining && nextTotal + remaining * highestPrice >= minTotal) {
          collect(index + 1, nextTotal, nextItems, nextUnknown);
          if (truncated) return;
        }
      }
    }
  }
  collect(0, 0, [], []);
  return { checked, truncated };
}

function maxBasketTotal(assets) {
  return assets.slice(-4).flatMap(({ price, copies }) => copies.slice(0, 4).map(() => price))
    .sort((a, b) => b - a).slice(0, 4).reduce((sum, price) => sum + price, 0);
}

const basketIds = ({ items }) => items.map(({ id }) => id);
const candidateOrder = (a, b) => a.overpay - b.overpay ||
  a.unknownHoldUaids.length - b.unknownHoldUaids.length || a.give.items.length - b.give.items.length;

export async function buildOutboundCandidates({ myAssets, partnerAssets, pricesByAssetId, rapByAssetId,
  targetAssetId, receiveAssetIds, receiveDemand, allowRapOnlyAdds, automaticBaskets, ads = [],
  tradeDirection, giveRobux, receiveRobux, minOverpay = 0, maxOverpay, limit = 10 }, catalog, { adOnly = false } = {}) {
  const inconsistentUaids = findRepeatedUaids([...myAssets, ...partnerAssets]);
  const unpricedAssetIds = new Set();
  const missingRapAssetIds = new Set();
  const unfilledRequestedAssetIds = new Set();
  let robuxCapFiltered = false;
  function fitsRobuxCap(items, afterFee) {
    if (!afterFee) return true;
    let totalRap = 0;
    let missingRap = false;
    for (const { id } of items) {
      const rap = rapByAssetId?.[id];
      if (rap === undefined) {
        missingRapAssetIds.add(id);
        missingRap = true;
      } else {
        totalRap += rap;
      }
    }
    if (missingRap) return false;
    if (afterFee * 2 <= totalRap) return true;
    robuxCapFiltered = true;
    return false;
  }

  const giveAssets = pricedAssets(myAssets, pricesByAssetId, inconsistentUaids, unpricedAssetIds);
  const requested = new Set(receiveAssetIds ?? (targetAssetId && !automaticBaskets ? [targetAssetId] : []));
  let eligible = partnerAssets.filter(({ assetId }) => !requested.size || requested.has(assetId));
  const demandExcludedAssetIds = [];
  const rapOnlyAdds = new Set();
  const feed = eligible.length ? (catalog === undefined ? await market.readItemFeed() : catalog) : null;
  if (receiveDemand) {
    const primary = targetAssetId ?? receiveAssetIds?.[0];
    eligible = eligible.filter(({ assetId }) => {
      const item = feed?.get(`asset:${assetId}`);
      if (receiveDemand.includes(item?.demand)) return true;
      if (allowRapOnlyAdds && assetId !== primary && !item?.value && item?.rap > 0) {
        rapOnlyAdds.add(assetId);
        return true;
      }
      demandExcludedAssetIds.push(assetId);
      return false;
    });
  }
  const targets = pricedAssets(eligible, pricesByAssetId, inconsistentUaids, unpricedAssetIds);
  const giveById = new Map(giveAssets.map((asset) => [asset.id, asset]));
  const receiveById = new Map(targets.map((asset) => [asset.id, asset]));
  const fixedReceive = receiveAssetIds && exactBasket(receiveById, receiveAssetIds, unfilledRequestedAssetIds);
  const receiveRobuxNet = tradeRobuxAfterFee(receiveRobux ?? 0);
  const robuxDifference = (giveRobux ?? 0) - receiveRobuxNet;
  const canReceive = (items) => !targetAssetId || items.some(({ id }) => id === targetAssetId);
  const receiveBaskets = [];
  const giveBaskets = [];
  let receiveWork = { checked: 0, truncated: false };
  let giveWork = { checked: 0, truncated: false };
  const candidates = [];
  const candidateKeys = new Set();
  let resultTruncated = false;

  function propose(give, receive, giveAmount, receiveAmount, seedAd) {
    const giveTotal = give.total + giveAmount;
    const receiveTotal = receive.total + tradeRobuxAfterFee(receiveAmount);
    const overpay = giveTotal - receiveTotal;
    if (overpay < minOverpay || overpay > maxOverpay) return;
    const shape = tradeShape(basketIds(give), basketIds(receive), feed);
    if (!matchesTradeDirection(tradeDirection, shape)) return;
    const offer = { items: give.items, robux: giveAmount };
    const request = { items: receive.items, robux: receiveAmount };
    if (seedAd && evaluateAdFit(seedAd, offer, request, shape).match === "mismatch") return;
    if (!fitsRobuxCap(give.items, tradeRobuxAfterFee(giveAmount)) ||
        !fitsRobuxCap(receive.items, tradeRobuxAfterFee(receiveAmount))) return;
    const key = JSON.stringify([give.items.map(({ uaid }) => uaid).sort(), giveAmount,
      receive.items.map(({ uaid }) => uaid).sort(), receiveAmount]);
    if (candidateKeys.has(key)) return;
    const candidate = { give: offer, receive: request, giveTotal, receiveTotal, overpay,
      ...shape, unknownHoldUaids: [...give.unknownHoldUaids, ...receive.unknownHoldUaids],
      ...(rapOnlyAdds.size && { rapOnlyAddAssetIds: [...rapOnlyAdds] }) };
    if (candidates.length === limit) {
      resultTruncated = true;
      if (candidateOrder(candidate, candidates.at(-1).candidate) >= 0) return;
      candidateKeys.delete(candidates.pop().key);
    }
    candidates.push({ candidate, key });
    candidateKeys.add(key);
    candidates.sort((a, b) => candidateOrder(a.candidate, b.candidate));
  }

  const seeds = automaticBaskets && !receiveAssetIds ? ads.flatMap((ad) => {
    const receive = exactBasket(receiveById, basketIds(ad.offered));
    if (!receive?.items.length || !canReceive(receive.items)) return [];
    const giveAmount = giveRobux ?? ad.requested.robux;
    const receiveAmount = receiveRobux ?? ad.offered.robux;
    if (giveAmount > maxGrossRobux || receiveAmount > maxGrossRobux) return [];
    const wanted = basketIds(ad.requested);
    const give = exactBasket(giveById, wanted);
    if (wanted.length && !give) return [];
    if (wanted.length) propose(give, receive, giveAmount, receiveAmount, ad);
    return [{ ad, receive, giveAmount, receiveAmount, wanted }];
  }) : [];

  if (fixedReceive) receiveBaskets.push(fixedReceive);
  else if (!receiveAssetIds && !adOnly) {
    const maxReceive = maxBasketTotal(giveAssets) + robuxDifference - minOverpay;
    const minReceive = (giveAssets[0]?.price ?? Infinity) + robuxDifference - maxOverpay;
    receiveWork = collectBaskets(targets, automaticBaskets ? 4 : 1, minReceive, maxReceive, (total, items, unknown) => {
      if (canReceive(items)) receiveBaskets.push({ total, items: [...items], unknownHoldUaids: [...unknown] });
    });
  }
  const searches = [...seeds, ...receiveBaskets.map((receive) =>
    ({ receive, giveAmount: giveRobux ?? 0, receiveAmount: receiveRobux ?? 0 }))];
  const windows = searches.flatMap((search) => {
    const { receive, giveAmount, receiveAmount } = search;
    const offset = receive.total + tradeRobuxAfterFee(receiveAmount) - giveAmount;
    return fitsRobuxCap(receive.items, tradeRobuxAfterFee(receiveAmount))
      ? [{ ...search, min: offset + minOverpay, max: offset + maxOverpay }] : [];
  });
  if (windows.length) {
    let low = Infinity;
    let high = -Infinity;
    for (const { min, max } of windows) {
      low = Math.min(low, min);
      high = Math.max(high, max);
    }
    giveWork = collectBaskets(giveAssets, 4, low, high, (total, items, unknown) => {
      giveBaskets.push({ total, items: [...items], unknownHoldUaids: [...unknown] });
    });
  }

  giveBaskets.sort((a, b) => a.total - b.total || a.unknownHoldUaids.length - b.unknownHoldUaids.length ||
    a.items.length - b.items.length);
  let pairsChecked = 0;
  let pairsTruncated = false;
  for (const { ad, receive, giveAmount, receiveAmount, wanted, min, max } of windows) {
    let start = 0;
    let end = giveBaskets.length;
    while (start < end) {
      const mid = Math.floor((start + end) / 2);
      if (giveBaskets[mid].total < min) start = mid + 1;
      else end = mid;
    }
    for (let index = start; index < giveBaskets.length && giveBaskets[index].total <= max; index++) {
      if (pairsChecked === searchBudget) {
        pairsTruncated = true;
        break;
      }
      pairsChecked++;
      const give = giveBaskets[index];
      if (!wanted?.length || containsItems(basketIds(give), wanted)) propose(give, receive, giveAmount, receiveAmount, ad);
    }
    if (pairsTruncated) break;
  }
  const searchTruncated = receiveWork.truncated || giveWork.truncated || pairsTruncated;
  return { candidates: candidates.map(({ candidate }) => ({
      ...candidate,
      ...(ads.length && { adFits: ads.map((ad) => evaluateAdFit(ad, candidate.give, candidate.receive, candidate)) }),
    })), searchTruncated, resultTruncated,
    searchWork: { perStageLimit: searchBudget, giveBaskets: giveWork, receiveBaskets: receiveWork,
      pairs: { checked: pairsChecked, truncated: pairsTruncated }, resultLimit: limit },
    unpricedAssetIds: [...unpricedAssetIds], inconsistentUaids: [...inconsistentUaids],
    ...(receiveDemand && { demandExcludedAssetIds: [...new Set(demandExcludedAssetIds)],
      demandFeedStatus: feed ? "ok" : demandExcludedAssetIds.length ? "unavailable" : "not_requested" }),
    ...(receiveAssetIds ? { unfilledRequestedAssetIds: [...unfilledRequestedAssetIds] } : {}),
    ...(giveRobux || receiveRobux || ads.some((ad) => ad.offered.robux || ad.requested.robux)
      ? { missingRapAssetIds: [...missingRapAssetIds], robuxCapFiltered } : {}) };
}
