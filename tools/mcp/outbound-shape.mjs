import { z } from "zod";
import { demandTierInput } from "./search-limiteds.mjs";

export const receiveDemandInput = z.array(demandTierInput).min(1).max(5).optional()
  .describe("Require every item you receive to match one of these known Rolimon's demand tiers.");

export const tradeDirectionInput = z.enum(["upgrade", "downgrade", "equal_count", "demand_improvement"]).optional()
  .describe("From your perspective: fewer copies received is an upgrade, more is a downgrade. Demand improvement requires equal counts.");

export function tradeShape(give, receive, feed) {
  const direction = receive.length > give.length ? "downgrade" :
    receive.length < give.length ? "upgrade" : "equal_count";
  if (direction !== "equal_count") return { direction, demandImprovement: null };
  const ranks = (ids) => ids.map((id) => demandTierInput.options.indexOf(feed?.get(`asset:${id}`)?.demand))
    .sort((a, b) => a - b);
  const before = ranks(give);
  const after = ranks(receive);
  const demandImprovement = before[0] < 0 || after[0] < 0 ? null :
    after.every((rank, index) => rank >= before[index]) && after.some((rank, index) => rank > before[index]);
  return { direction, demandImprovement };
}

export function matchesTradeDirection(filter, shape) {
  if (!filter) return true;
  return filter === "demand_improvement" ? shape?.demandImprovement === true : shape?.direction === filter;
}

export function receiveDemandMatches(ids, tiers, feed) {
  return !tiers || (ids.length > 0 && ids.every((id) => tiers.includes(feed?.get(`asset:${id}`)?.demand)));
}

export function traderDirectionForTag(tag) {
  return tag === "upgrade" ? "downgrade" : "upgrade";
}
