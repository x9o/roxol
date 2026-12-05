import market from "../../extension/background/public-market.js";
import targets from "../../extension/shared/market_targets.js";
import discordSearch from "../../extension/shared/discord-proof-search.js";
import { proofOrigin, discordAttachment, downloadProofImage } from "./proofs.mjs";
import { createRotatingDiscordRequest, discordTokens } from "./discord-request.mjs";

const { createDiscordSearch, discordAttachmentKey, searchTerms, matchingPosts } = discordSearch;

export function createDiscordProofClient(env = process.env, {
  request = fetch, readItemFeed = market.readItemFeed, cacheMs = 120_000,
} = {}) {
  const tokens = discordTokens(env);
  const token = tokens[0];
  const scan = createDiscordSearch(token, createRotatingDiscordRequest(tokens, request));
  const results = new Map();
  const images = new Map();
  const refreshing = new Map();
  const unavailable = (reason) => ({ source: proofOrigin.url, status: "unavailable", reason });

  function rememberAttachment(reference, image, itemKey) {
    const itemKeys = [...new Set([...(images.get(reference)?.itemKeys ?? []), ...(image.itemKeys ?? []),
      ...(itemKey ? [itemKey] : [])])];
    images.delete(reference);
    images.set(reference, { ...image, itemKeys });
    if (images.size > 4000) images.delete(images.keys().next().value);
  }

  function attachmentReferences(post, terms, itemKey) {
    return [...new Set(post.attachments.map((url) => {
      const [, , , attachmentId] = discordAttachmentKey(url).split("/");
      const reference = `discord-attachment:${post.postId}:${attachmentId}`;
      rememberAttachment(reference, { url, terms, postedAt: post.postedAt, content: post.content }, itemKey);
      return reference;
    }))];
  }

  async function readLiveProofs(item, { itemName, itemAcronym, bounds } = {}) {
    if (!token) return unavailable("no_discord_token");
    const metadata = !itemName || !itemAcronym ? (await readItemFeed())?.get(targets.keyOf(item)) : null;
    const terms = searchTerms(itemName || metadata?.name, itemAcronym || metadata?.acronym);
    if (!terms.length) return unavailable("no_item_search_terms");
    const key = JSON.stringify([terms, bounds]);
    const lookup = async () => {
      let budgets = 15;
      async function searchWindow(window) {
        const result = await scan(terms, undefined, window);
        if (!window || !result.partial || result.reason || window.before - window.from < 2 || budgets < 2) return result;
        budgets -= 2;
        const middle = Math.floor((window.from + window.before) / 2);
        const newer = await searchWindow({ from: middle, before: window.before });
        if (newer.partial) return newer;
        const older = await searchWindow({ from: window.from, before: middle });
        return { ...older, status: older.status === "ok" ? older.status : newer.status,
          records: [...newer.records, ...older.records] };
      }
      const read = await searchWindow(bounds);
      const { records, ...details } = read;
      const matched = matchingPosts(records, terms)
        .map((post) => ({ ...post, attachments: attachmentReferences(post, terms, targets.keyOf(item)) }));
      return { ...details, records: matched, count: matched.length };
    };
    const result = await (cacheMs ? market.cached(results, key) || market.remember(results, key, lookup(), 80,
      ({ partial }) => partial ? Math.min(cacheMs, 30_000) : cacheMs) : lookup());
    return { ...result, records: result.records.map((post) => {
      const attachmentLinks = post.attachments.flatMap((attachment) => {
        const imageUrl = images.get(attachment)?.url;
        return imageUrl ? [{ attachment, imageUrl }] : [];
      });
      return { ...post, ...(attachmentLinks.length ? { attachmentLinks } : {}) };
    }) };
  }

  async function readImage(reference) {
    if (!discordAttachment.test(reference)) return null;
    const known = images.get(reference);
    if (!known) return null;
    const download = ({ url, postedAt, content, itemKeys }) => downloadProofImage(url, { credentials: "omit", redirect: "error",
      signal: AbortSignal.timeout(8_000) }, request)
      .then((image) => image && { ...image, imageUrl: url, postedAt, content, itemKeys }).catch(() => null);
    const image = await download(known);
    if (image) return image;

    const posted = Number((BigInt(reference.split(":")[1]) >> 22n) + 1420070400000n);
    const key = reference;
    if (!refreshing.has(key)) {
      refreshing.set(key, scan(known.terms, (post) => attachmentReferences(post, known.terms),
        { from: posted, before: posted + 1 })
        .finally(() => refreshing.delete(key)));
    }
    await refreshing.get(key);
    const refreshed = images.get(reference);
    return refreshed && refreshed.url !== known.url ? download(refreshed) : null;
  }

  function restoreAttachments({ records, searches }, item) {
    for (const post of records) {
      for (const { attachment, imageUrl } of post.attachmentLinks ?? []) {
        const [, , , attachmentId] = (discordAttachmentKey(imageUrl) ?? "").split("/");
        if (attachment !== `discord-attachment:${post.postId}:${attachmentId}` ||
            !discordAttachment.test(attachment)) continue;
        const details = images.get(attachment) ?? { url: imageUrl, postedAt: post.postedAt, content: post.content,
          terms: searches.map(({ term }) => term) };
        rememberAttachment(attachment, details, item && targets.keyOf(item));
      }
    }
  }

  return Object.assign(readLiveProofs, { readImage, restoreAttachments,
    attachmentUrl: (reference) => images.get(reference)?.url });
}
