import { z } from "zod";
import market from "../../extension/background/public-market.js";
import { tradeRobuxAfterFee } from "./proofs.mjs";
import { findRepeatedUaids, inventoryAssetsInput } from "./player-inventory.mjs";
import { demandTierInput } from "./search-limiteds.mjs";

const id = z.string().regex(/^[1-9]\d{0,19}$/);
const maxAmount = Math.floor(Number.MAX_SAFE_INTEGER / 8);
const overpayAmount = z.number().int().min(-maxAmount).max(maxAmount);
const grossRobux = z.number().int().min(0).max(1_000_000_000).default(0);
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
  receiveDemand: z.array(demandTierInput).min(1).max(5).optional()
    .describe("Require each receive item to match a known Rolimon's demand tier."),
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

function partnerBaskets(assets, receiveAssetIds, unfilledRequestedAssetIds) {
  if (!receiveAssetIds) {
    return assets.map(({ id, price, copies: [{ uaid, holdStatus }] }) => ({
      items: [{ id, uaid }], total: price, unknownHoldUaids: holdStatus === "unknown" ? [uaid] : [],
    }));
  }
  const byId = new Map(assets.map((asset) => [asset.id, asset]));
  const quantities = new Map();
  const items = [];
  const unknownHoldUaids = [];
  let total = 0;
  for (const id of receiveAssetIds) {
    const index = quantities.get(id) ?? 0;
    quantities.set(id, index + 1);
    const asset = byId.get(id);
    const copy = asset?.copies[index];
    if (!copy) {
      unfilledRequestedAssetIds.add(id);
      continue;
    }
    items.push({ id, uaid: copy.uaid });
    if (copy.holdStatus === "unknown") unknownHoldUaids.push(copy.uaid);
    total += asset.price;
  }
  return unfilledRequestedAssetIds.size ? [] : [{ items, total, unknownHoldUaids }];
}

export async function buildOutboundCandidates({ myAssets, partnerAssets, pricesByAssetId, rapByAssetId,
  targetAssetId, receiveAssetIds, receiveDemand, allowRapOnlyAdds,
  giveRobux = 0, receiveRobux = 0, minOverpay, maxOverpay, limit }) {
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

  const giveAfterFee = tradeRobuxAfterFee(giveRobux);
  const receiveAfterFee = tradeRobuxAfterFee(receiveRobux);
  const robuxDifference = giveRobux - receiveAfterFee;
  const giveAssets = pricedAssets(myAssets, pricesByAssetId, inconsistentUaids, unpricedAssetIds);
  const requested = new Set(receiveAssetIds ?? (targetAssetId ? [targetAssetId] : []));
  let eligible = partnerAssets.filter(({ assetId }) => !requested.size || requested.has(assetId));
  const demandExcludedAssetIds = [];
  const rapOnlyAdds = new Set();
  const feed = receiveDemand && eligible.length ? await market.readItemFeed() : null;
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
  const receiveBaskets = partnerBaskets(targets, receiveAssetIds, unfilledRequestedAssetIds)
    .filter(({ items }) => fitsRobuxCap(items, receiveAfterFee));
  const giveBaskets = [];
  let searchTruncated = false;
  if (receiveBaskets.length) {
    const lowestTotal = receiveBaskets[0].total + minOverpay - robuxDifference;
    const highestTotal = receiveBaskets.at(-1).total + maxOverpay - robuxDifference;
    let checked = 0;
    function collect(start, copiesUsed, total, items, unknownHoldUaids) {
      for (let index = start; index < giveAssets.length; index++) {
        const { id, price, copies } = giveAssets[index];
        if (total + price > highestTotal) break;
        const nextItems = [...items];
        const nextUnknown = [...unknownHoldUaids];
        const slots = Math.min(4 - copiesUsed, copies.length);
        for (let count = 1; count <= slots; count++) {
          const nextTotal = total + count * price;
          if (nextTotal > highestTotal) break;
          if (checked === searchBudget) {
            searchTruncated = true;
            return;
          }
          checked++;
          const { uaid, holdStatus } = copies[count - 1];
          nextItems.push({ id, uaid });
          if (holdStatus === "unknown") nextUnknown.push(uaid);
          if (nextTotal >= lowestTotal && fitsRobuxCap(nextItems, giveAfterFee)) {
            giveBaskets.push({ total: nextTotal, items: [...nextItems], unknownHoldUaids: [...nextUnknown] });
          }
          if (copiesUsed + count < 4) {
            collect(index + 1, copiesUsed + count, nextTotal, nextItems, nextUnknown);
            if (searchTruncated) return;
          }
        }
      }
    }
    collect(0, 0, 0, [], []);
  }

  giveBaskets.sort((a, b) => a.total - b.total || a.unknownHoldUaids.length - b.unknownHoldUaids.length ||
    a.items.length - b.items.length);
  const candidates = [];
  let start = 0;
  for (const receive of receiveBaskets) {
    while (start < giveBaskets.length && giveBaskets[start].total < receive.total + minOverpay - robuxDifference) start++;
    if (start === giveBaskets.length) break;
    for (const basket of giveBaskets.slice(start, start + limit)) {
      const giveTotal = basket.total + giveRobux;
      const receiveTotal = receive.total + receiveAfterFee;
      const overpay = giveTotal - receiveTotal;
      if (overpay > maxOverpay) break;
      candidates.push({
        give: { items: basket.items, robux: giveRobux }, receive: { items: receive.items, robux: receiveRobux },
        giveTotal, receiveTotal, overpay,
        unknownHoldUaids: [...basket.unknownHoldUaids, ...receive.unknownHoldUaids],
        ...(rapOnlyAdds.size && { rapOnlyAddAssetIds: [...rapOnlyAdds] }),
      });
    }
    candidates.sort((a, b) => a.overpay - b.overpay || a.unknownHoldUaids.length - b.unknownHoldUaids.length ||
      a.give.items.length - b.give.items.length);
    if (candidates.length > limit) candidates.length = limit;
  }
  return { candidates, searchTruncated,
    unpricedAssetIds: [...unpricedAssetIds], inconsistentUaids: [...inconsistentUaids],
    ...(receiveDemand && { demandExcludedAssetIds: [...new Set(demandExcludedAssetIds)],
      demandFeedStatus: feed ? "ok" : demandExcludedAssetIds.length ? "unavailable" : "not_requested" }),
    ...(receiveAssetIds ? { unfilledRequestedAssetIds: [...unfilledRequestedAssetIds] } : {}),
    ...(giveRobux || receiveRobux ? { missingRapAssetIds: [...missingRapAssetIds], robuxCapFiltered } : {}) };
}
