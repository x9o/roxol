import { z } from "zod";

const id = z.string().regex(/^[1-9]\d{0,19}$/);
const maxAmount = Math.floor(Number.MAX_SAFE_INTEGER / 8);
const overpayAmount = z.number().int().min(-maxAmount).max(maxAmount);
const inventory = z.array(z.object({
  assetId: id,
  copies: z.array(z.object({
    uaid: id,
    holdStatus: z.enum(["on_hold", "no_reported_hold", "unknown"]).default("unknown"),
  })),
}));
const searchBudget = 100_000;

export const outboundCandidatesInput = z.strictObject({
  myAssets: inventory,
  partnerAssets: inventory,
  pricesByAssetId: z.record(id, z.number().int().min(1).max(maxAmount))
    .describe("Positive item prices in Robux on one consistent basis."),
  targetAssetId: id.optional(),
  minOverpay: overpayAmount.default(0),
  maxOverpay: overpayAmount,
  limit: z.number().int().min(1).max(50).default(10),
}).refine(({ minOverpay, maxOverpay }) => minOverpay <= maxOverpay,
  "Minimum overpay must be at most maximum overpay.");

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

export function buildOutboundCandidates({ myAssets, partnerAssets, pricesByAssetId, targetAssetId,
  minOverpay, maxOverpay, limit }) {
  const seen = new Set();
  const inconsistentUaids = new Set();
  for (const { copies } of [...myAssets, ...partnerAssets]) {
    for (const { uaid } of copies) {
      if (seen.has(uaid)) inconsistentUaids.add(uaid);
      seen.add(uaid);
    }
  }
  const unpricedAssetIds = new Set();
  const giveAssets = pricedAssets(myAssets, pricesByAssetId, inconsistentUaids, unpricedAssetIds);
  const targets = pricedAssets(partnerAssets.filter(({ assetId }) => !targetAssetId || assetId === targetAssetId),
    pricesByAssetId, inconsistentUaids, unpricedAssetIds);
  const giveBaskets = [];
  let searchTruncated = false;
  if (targets.length) {
    const lowestTotal = targets[0].price + minOverpay;
    const highestTotal = targets.at(-1).price + maxOverpay;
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
          if (nextTotal >= lowestTotal) {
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
  for (const { id, price, copies: [{ uaid, holdStatus }] } of targets) {
    while (start < giveBaskets.length && giveBaskets[start].total < price + minOverpay) start++;
    if (start === giveBaskets.length) break;
    for (const basket of giveBaskets.slice(start, start + limit)) {
      const overpay = basket.total - price;
      if (overpay > maxOverpay) break;
      candidates.push({
        give: { items: basket.items, robux: 0 }, receive: { items: [{ id, uaid }], robux: 0 },
        giveTotal: basket.total, receiveTotal: price, overpay,
        unknownHoldUaids: holdStatus === "unknown" ? [...basket.unknownHoldUaids, uaid] : basket.unknownHoldUaids,
      });
    }
    candidates.sort((a, b) => a.overpay - b.overpay || a.unknownHoldUaids.length - b.unknownHoldUaids.length ||
      a.give.items.length - b.give.items.length);
    if (candidates.length > limit) candidates.length = limit;
  }
  return { candidates, searchTruncated,
    unpricedAssetIds: [...unpricedAssetIds], inconsistentUaids: [...inconsistentUaids] };
}
