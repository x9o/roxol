import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import market from "../../extension/background/public-market.js";
import discordSearch from "../../extension/shared/discord-proof-search.js";
import { findItems } from "./data.mjs";
import { createRotatingDiscordRequest, discordTokens } from "./discord-request.mjs";
import { rankConversations, readConversations } from "./discussion-conversations.mjs";
import { createHistoricalDiscussionSearch } from "./historical-discussions.mjs";

const { createDiscordPageReader, createDiscordSearch, matchingPosts, searchTerms } = discordSearch;
const dayMs = 86_400_000;
const firstDiscordDay = "2015-01-01";
const discussionNicknameAssets = new Map([["classic fedora", "1029025"]]);
const channelSources = [
  ["RoUtility", "lounge", "1417497445264265348/1515460098296778964", false],
  ["RoUtility", "discussion", "1417497445264265348/1517419062504980540", false],
  ["Rolimon's", "value-discussion", "415246288779608064/495823320596480020", true],
  ["Rolimon's", "trading-lounge", "415246288779608064/442709792839172099", false],
  ["Rolimon's", "lounge", "415246288779608064/430203025659789343", false],
  ["Rolimon's", "value-contributions", "415246288779608064/635582796219547698", true],
];
const activeChannelSources = channelSources.filter(([, , , enabled]) => enabled)
  .map(([community, channel, path]) => ({ community, channel, source: `https://discord.com/channels/${path}` }));

const term = z.string().trim().min(2).max(100);
const item = z.strictObject({
  name: term.describe("Item name or acronym."),
  acronym: term.optional(),
  aliases: z.array(term).max(3).optional(),
});
export const discussionInput = z.strictObject({
  items: z.array(item).min(1).max(4),
  limit: z.number().int().min(1).max(10).default(3).describe("Maximum posts per item across all channels."),
});

export const itemDiscussionInput = z.strictObject({
  query: z.string().trim().min(1).max(100).optional().describe("One Roblox Limited name, acronym, ID, or community nickname. Omit to search by keyword alone."),
  keyword: z.string().trim().min(1).max(100).optional()
    .describe("Exact word or phrase to search, case-insensitive. With query, keep only posts that also mention the item."),
  aliases: item.shape.aliases.describe("Up to three additional names or nicknames for the same item."),
  days: z.number().int().min(1).max(365).default(30).describe("Keep posts from the last N days in the fetched sample."),
  community: z.enum([...new Set(activeChannelSources.map(({ community }) => community))]).optional()
    .describe("Search only this active Discord community. Omit to search all active communities."),
  channel: z.enum([...new Set(activeChannelSources.map(({ channel }) => channel))]).optional()
    .describe("Search only this active Discord channel. Omit to search all active channels in scope."),
  limit: z.number().int().min(1).max(40).default(10).describe("Maximum distinct conversations to return."),
  historical: z.boolean().optional().describe("Opt into resumable historical search. Defaults to the days window unless from is supplied."),
  from: z.iso.date().refine((date) => date >= firstDiscordDay).optional().describe("Historical start date, inclusive, in UTC (YYYY-MM-DD)."),
  before: z.iso.date().refine((date) => date >= firstDiscordDay).optional().describe("Historical end date, exclusive, in UTC (YYYY-MM-DD). Defaults to now."),
  cursor: z.uuid().optional().describe("Resume a historical search using its nextCursor. Send the cursor by itself."),
}).refine(({ query, keyword, cursor }) => Boolean(query || keyword || cursor), "Provide an item query, keyword, or historical cursor.")
  .refine(({ cursor, query, keyword, aliases, community, channel, historical, from, before, days, limit }) =>
    !cursor || (!query && !keyword && !aliases && !community && !channel && historical === undefined &&
      !from && !before && days === 30 && limit === 10), "Send the historical cursor by itself.")
  .refine(({ from, before, days }) => {
    if (!from && !before) return true;
    const now = Date.now();
    const end = before ? Math.min(Date.parse(before), now) : now;
    const start = from ? Date.parse(from) : end - days * dayMs;
    return start >= Date.parse(firstDiscordDay) && start < end;
  }, "Choose a historical start before the end and within Discord's history.")
  .refine(({ community, channel }) =>
  activeChannelSources.some((source) => (!community || source.community === community) && (!channel || source.channel === channel)),
  "Choose a channel in the selected community.");

export async function getItemCommunityDiscussion({
  query, keyword, aliases, days, community, channel, limit, historical, from, before, cursor,
}, readDiscussions) {
  if (cursor) return readDiscussions({ cursor });
  const now = Date.now();
  const end = before ? Math.min(Date.parse(before), now) : now;
  const start = from ? Date.parse(from) : end - days * dayMs;
  const since = new Date(start).toISOString();
  const scope = { ...(!from && { days }), since, limit, ...(community && { community }), ...(channel && { channel }) };
  const bounds = historical || from || before ? { from: start, before: end } : null;
  async function read(items, resolved) {
    const summary = { ...(query && { query }), ...(keyword && { keyword }), scope, item: resolved };
    const discussion = await readDiscussions({
      items, keyword, community, channel, since, limit, withContext: true, bounds, summary,
    });
    return bounds ? discussion : { ...summary, ...discussion };
  }
  if (!query) {
    return read([], null);
  }
  let lookup = await findItems({ query, exact: true, limit: 5 });
  const nicknameAsset = lookup.total === 0 ? discussionNicknameAssets.get(query.toLowerCase()) : undefined;
  if (nicknameAsset) {
    lookup = await findItems({ query: nicknameAsset, kind: "asset", exact: true, limit: 5 });
  }
  if (lookup.total > 1) {
    return { query, scope, status: "ambiguous_item", candidates: lookup.items, candidateCount: lookup.total };
  }
  const [resolved] = lookup.items;
  if (!resolved && /^\d+$/.test(query)) {
    return { query, scope, status: lookup.status === "ok" ? "not_found" : "unavailable", itemSources: lookup.sources };
  }

  return read([{
    name: resolved?.name ?? query,
    acronym: resolved?.acronym,
    aliases: resolved && nicknameAsset ? [query, ...(aliases ?? [])] : aliases,
  }], resolved ?? null);
}

function exactKeywordPattern(keyword) {
  const escaped = keyword.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp("(?<![\\p{L}\\p{M}\\p{N}_])" + escaped + "(?![\\p{L}\\p{M}\\p{N}_])", "iu");
}

function paceSearchRequests(request, intervalMs) {
  const queues = new Map();
  const maxWaitMs = 3000;
  let globalRetryAt = 0;

  return (url, options) => {
    const route = new URL(url).pathname;
    if (!queues.has(route)) queues.set(route, { tail: Promise.resolve(), nextRequestAt: 0, retryAt: 0 });
    const queue = queues.get(route);
    const send = queue.tail.then(async () => {
      for (let attempt = 0; attempt < 2; attempt++) {
        options.signal.throwIfAborted();
        while (true) {
          const now = Date.now();
          const cooldown = Math.max(queue.retryAt, globalRetryAt) - now;
          if (cooldown > maxWaitMs) {
            return new Response(null, { status: 429, headers: { "Retry-After": String(cooldown / 1000) } });
          }
          const wait = Math.max(cooldown, queue.nextRequestAt - now);
          if (wait <= 0) break;
          await delay(wait, undefined, { signal: options.signal });
        }
        queue.nextRequestAt = Date.now() + intervalMs;
        const response = await request(url, options);
        if (response.status !== 429) {
          const resetAfter = response.headers.get("X-RateLimit-Reset-After");
          if (response.headers.get("X-RateLimit-Remaining") === "0" && /^\d+(?:\.\d+)?$/.test(resetAfter ?? "")) {
            queue.retryAt = Date.now() + Math.ceil(Number(resetAfter) * 1000);
          }
          return response;
        }
        const header = response.headers.get("Retry-After");
        const numericHeader = /^\d+(?:\.\d+)?$/.test(header ?? "");
        const headerDate = numericHeader ? NaN : Date.parse(header);
        const body = numericHeader || Number.isFinite(headerDate) ? null : await response.json().catch(() => null);
        const now = Date.now();
        const seconds = numericHeader ? Number(header) : body?.retry_after;
        queue.retryAt = Number.isFinite(seconds) ? now + Math.ceil(Math.max(0, seconds) * 1000) :
          Number.isFinite(headerDate) ? headerDate : now + 60_000;
        if (body?.global === true || response.headers.get("X-RateLimit-Global") === "true" || response.headers.get("X-RateLimit-Scope") === "global") {
          globalRetryAt = Math.max(globalRetryAt, queue.retryAt);
        }
        if (attempt === 1 || queue.retryAt - now > maxWaitMs) {
          if (!response.bodyUsed) void response.body?.cancel().catch(() => {});
          return new Response(null, { status: 429, headers: { "Retry-After": String(Math.max(0, queue.retryAt - now) / 1000) } });
        }
        await response.body?.cancel();
      }
    });
    queue.tail = send.catch(() => {});
    return send;
  };
}

export function createCommunityDiscussionClient(env = process.env, { request = fetch, enabled = true,
  requestIntervalMs = 500, historicalOptions } = {}) {
  const tokens = discordTokens(env);
  const token = tokens[0];
  const pacedRequest = paceSearchRequests(createRotatingDiscordRequest(tokens, request), requestIntervalMs);
  const searches = activeChannelSources.map((channelInfo) => ({
    channelInfo,
    search: createDiscordSearch(token, pacedRequest, {
      source: channelInfo.source, maxPages: 1, includeAttachments: false, invalidResponse: "invalid_discussion_response",
    }),
    searchWithContext: createDiscordSearch(token, pacedRequest, {
      source: channelInfo.source, maxPages: 4, includeAttachments: false, includeContext: true,
      invalidResponse: "invalid_discussion_response",
    }),
    historicalPage: createDiscordPageReader(token, pacedRequest, {
      source: channelInfo.source, includeAttachments: false, includeContext: true,
      invalidResponse: "invalid_discussion_response",
    }),
    cache: new Map(),
  }));
  const historical = createHistoricalDiscussionSearch(pacedRequest, token, historicalOptions);

  return async ({ items, keyword, limit, community, channel, since, withContext = false, cursor, bounds, summary }) => {
    if (cursor) return historical.resume(cursor);
    const itemTerms = items.map(({ name, acronym, aliases = [] }) => searchTerms(name, acronym, ...aliases));
    const terms = keyword ? [keyword] : searchTerms(null, null, ...itemTerms.flat());
    const key = JSON.stringify([withContext, terms]);
    const unavailable = !enabled ? "public_mcp_disabled" : !token ? "no_discord_token" :
      !terms.length ? "no_item_search_terms" : null;
    const selected = searches.filter(({ channelInfo }) =>
      (!community || channelInfo.community === community) && (!channel || channelInfo.channel === channel));
    const pattern = keyword && exactKeywordPattern(keyword);
    const filterMatches = (records) => {
      const keywordMatches = pattern ? records.filter(({ content }) => pattern.test(content ?? "")) : records;
      return itemTerms.length ? matchingPosts(keywordMatches, itemTerms[0]) : keywordMatches;
    };
    if (bounds) {
      return historical.start({ selected, terms, filterMatches, limit, bounds, summary, unavailable,
        name: items[0]?.name ?? keyword });
    }
    const results = await Promise.all(selected.map(({ search, searchWithContext, cache }) => unavailable
      ? { status: "unavailable", reason: unavailable, records: [] }
      : market.cached(cache, key) || market.remember(cache, key, (withContext ? searchWithContext : search)(terms), 80,
        ({ reason }) => reason ? 5000 : 60_000)));
    const latest = new Map();
    for (const [index, result] of results.entries()) {
      for (const post of result.records) {
        if ((!since || post.postedAt >= since) && !latest.has(post.postId)) {
          latest.set(post.postId, { ...post, source: index });
        }
      }
    }
    const ordered = [...latest.values()].sort((a, b) => b.postedAt.localeCompare(a.postedAt) ||
      b.postId.length - a.postId.length || b.postId.localeCompare(a.postId));
    const sources = results.map(({ records, ...result }, index) => ({ ...selected[index].channelInfo, ...result }));
    const status = sources.some(({ status }) => status === "ok") ? "ok" : "unavailable";
    const partial = sources.some(({ status, partial }) => status !== "ok" || partial);
    if (withContext) {
      const groups = rankConversations(filterMatches(ordered));
      const { conversations, coverage, posts, hasMore } = await readConversations(groups, limit, sources, pacedRequest, token);
      return { status, partial: partial || conversations.some(({ contextStatus }) => contextStatus !== "ok"),
        items: [{ name: items[0]?.name ?? keyword, postIds: conversations.map(({ matchId }) => matchId), hasMore }],
        posts, sources, conversations, coverage };
    }
    const posts = {};
    const groups = items.map(({ name }, index) => {
      const matches = matchingPosts(ordered, itemTerms[index]);
      const postIds = matches.slice(0, limit).map(({ postId, postedAt, source, content }) => {
        posts[postId] ??= { postedAt, source, discordUrl: `${selected[source].channelInfo.source}/${postId}`,
          content: content.slice(0, 480), ...(content.length > 480 ? { contentTruncated: true } : {}) };
        return postId;
      });
      return { name, postIds, hasMore: matches.length > limit };
    });
    return { status, partial, items: groups, posts, sources };
  };
}
