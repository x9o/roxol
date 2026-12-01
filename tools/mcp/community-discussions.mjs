import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import market from "../../extension/background/public-market.js";
import discordSearch from "../../extension/shared/discord-proof-search.js";

const { createDiscordSearch, matchingPosts, searchTerms } = discordSearch;
const channelSources = [
  ["RoUtility", "lounge", "1417497445264265348/1515460098296778964"],
  ["RoUtility", "discussion", "1417497445264265348/1517419062504980540"],
  ["Rolimon's", "value-discussion", "415246288779608064/495823320596480020"],
  ["Rolimon's", "trading-lounge", "415246288779608064/442709792839172099"],
  ["Rolimon's", "lounge", "415246288779608064/430203025659789343"],
].map(([community, channel, path]) => ({ community, channel, source: `https://discord.com/channels/${path}` }));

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
        if (response.status !== 429) return response;
        const header = response.headers.get("Retry-After");
        const now = Date.now();
        const retryAt = /^\d+(?:\.\d+)?$/.test(header ?? "") ? now + Math.ceil(Number(header) * 1000) : Date.parse(header);
        queue.retryAt = Number.isFinite(retryAt) ? retryAt : now + 60_000;
        if (response.headers.get("X-RateLimit-Global") === "true" || response.headers.get("X-RateLimit-Scope") === "global") {
          globalRetryAt = Math.max(globalRetryAt, queue.retryAt);
        }
        if (attempt === 1 || queue.retryAt - now > maxWaitMs) return response;
        await response.body?.cancel();
      }
    });
    queue.tail = send.catch(() => {});
    return send;
  };
}

export function createCommunityDiscussionClient(env = process.env, { request = fetch, enabled = true,
  requestIntervalMs = 500 } = {}) {
  const token = env.ROXOL_DISCORD_TOKEN?.trim();
  const pacedRequest = paceSearchRequests(request, requestIntervalMs);
  const searches = channelSources.map(({ source }) => ({
    search: createDiscordSearch(token, pacedRequest, {
      source, maxPages: 1, includeAttachments: false, invalidResponse: "invalid_discussion_response",
    }),
    cache: new Map(),
  }));

  return async ({ items, limit }) => {
    const itemTerms = items.map(({ name, acronym, aliases = [] }) => searchTerms(name, acronym, ...aliases));
    const terms = searchTerms(null, null, ...itemTerms.flat());
    const key = JSON.stringify(terms);
    const unavailable = !enabled ? "public_mcp_disabled" : !token ? "no_discord_token" :
      !terms.length ? "no_item_search_terms" : null;
    const results = unavailable
      ? channelSources.map(() => ({ status: "unavailable", reason: unavailable, records: [] }))
      : await Promise.all(searches.map(({ search, cache }) =>
        market.cached(cache, key) || market.remember(cache, key, search(terms), 80,
          ({ reason }) => reason ? 5000 : 60_000)));
    const latest = new Map();
    for (const [index, result] of results.entries()) {
      for (const post of result.records) {
        if (!latest.has(post.postId)) latest.set(post.postId, { ...post, source: index });
      }
    }
    const ordered = [...latest.values()].sort((a, b) => b.postedAt.localeCompare(a.postedAt) ||
      b.postId.length - a.postId.length || b.postId.localeCompare(a.postId));
    const posts = {};
    const groups = items.map(({ name }, index) => {
      const matches = matchingPosts(ordered, itemTerms[index]);
      const postIds = matches.slice(0, limit).map(({ postId, postedAt, source, content }) => {
        posts[postId] ??= { postedAt, source, discordUrl: `${channelSources[source].source}/${postId}`,
          content: content.slice(0, 480), ...(content.length > 480 ? { contentTruncated: true } : {}) };
        return postId;
      });
      return { name, postIds, hasMore: matches.length > limit };
    });
    const sources = results.map(({ records, ...result }, index) => ({ ...channelSources[index], ...result }));
    return { status: sources.some(({ status }) => status === "ok") ? "ok" : "unavailable",
      partial: sources.some(({ status, partial }) => status !== "ok" || partial),
      items: groups, posts, sources };
  };
}
