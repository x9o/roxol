import { z } from "zod";
import { traderDirectionForTag } from "./outbound-shape.mjs";

const side = z.object({
  items: z.array(z.object({ id: z.string().regex(/^[1-9]\d{0,19}$/) })).max(4),
  robux: z.number().int().nonnegative(),
  usd: z.number().positive().optional(),
  valueTarget: z.number().int().nonnegative().optional(),
});

export const advertisedTradesInput = z.array(z.object({
  provider: z.enum(["rolimons", "routility"]),
  adId: z.string().min(1),
  offered: side,
  requested: side,
  requestedTagIds: z.array(z.number().int()).optional(),
  requestedTags: z.array(z.string()).optional(),
})).max(50).default([]);

export function containsItems(ids, required) {
  const remaining = [...ids];
  for (const id of required) {
    const index = remaining.indexOf(id);
    if (index === -1) return false;
    remaining.splice(index, 1);
  }
  return true;
}

export function advertisedDirections({ requestedTagIds, requestedTags }) {
  return ["upgrade", "downgrade"].filter((tag) =>
    requestedTags?.includes(tag) || requestedTagIds?.includes(tag === "upgrade" ? 5 : 6));
}

export function matchesBroadPreference(ad, direction) {
  const directions = advertisedDirections(ad);
  if (directions.length) return directions.some((tag) => traderDirectionForTag(tag) === direction);
  return Boolean(ad.requestedTags?.includes("any"));
}

export function evaluateAdFit(ad, give, receive, shape) {
  const ids = (basket) => basket.items.map(({ id }) => id);
  const offered = ids(ad.offered);
  const requested = ids(ad.requested);
  const given = ids(give);
  const received = ids(receive);
  const offeredItemsMatch = offered.length === received.length && containsItems(received, offered);
  const requestedItemsCovered = containsItems(given, requested);
  const robuxMatch = give.robux === ad.requested.robux && receive.robux === ad.offered.robux;
  const otherTerms = [ad.offered, ad.requested].some(({ usd, valueTarget }) =>
    usd !== undefined || valueTarget !== undefined);
  const broadMatch = !requested.length && matchesBroadPreference(ad, shape.direction);
  const termsMatch = offeredItemsMatch && requestedItemsCovered && robuxMatch && !otherTerms;
  const match = termsMatch && requested.length ? (requested.length === given.length ? "exact" : "explicit_wants") :
    termsMatch && broadMatch ? "broad" : "mismatch";
  return { provider: ad.provider, adId: ad.adId, match, offeredItemsMatch, requestedItemsCovered, robuxMatch,
    otherTerms, broadPreferenceMatch: broadMatch, offered: ad.offered, requested: ad.requested,
    ...(ad.requestedTags && { requestedTags: ad.requestedTags }),
    ...(ad.requestedTagIds && { requestedTagIds: ad.requestedTagIds }) };
}
