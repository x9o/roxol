const RoxolDiscordProofSearch = (() => {
  const channel = "https://discord.com/channels/415246288779608064/535250426061258753";
  const channelId = new URL(channel).pathname.split("/")[3];
  const cdnPath = new RegExp(`^/attachments/${channelId}/(\\d{17,20})/[^/]+$`);
  const pageSize = 25;
  const imageTypes = /^image\/(?:png|jpeg|webp|gif)$/i;

  function discordAttachmentKey(value) {
    if (typeof value !== "string") return null;
    try {
      const url = new URL(value);
      return url.origin === "https://cdn.discordapp.com" && !url.username && !url.password &&
        cdnPath.test(url.pathname) ? url.pathname : null;
    } catch {
      return null;
    }
  }

  function readHits(groups, sourceChannelId, includeAttachments) {
    return groups.flatMap((group) => {
      if (!Array.isArray(group)) return [];
      const hits = group.length === 1 && group[0]?.hit === undefined ? group : group.filter((row) => row?.hit === true);
      return hits.flatMap((row) => {
        if (row?.channel_id !== sourceChannelId || typeof row.id !== "string" || !/^\d{17,20}$/.test(row.id)) return [];
        const timestamp = typeof row.timestamp === "string" ? Date.parse(row.timestamp) : NaN;
        const postedAt = new Date(Number.isFinite(timestamp) ? timestamp : Number((BigInt(row.id) >> 22n) + 1420070400000n))
          .toISOString();
        const attachments = (includeAttachments && Array.isArray(row.attachments) ? row.attachments : []).flatMap((attachment) => {
          const url = attachment?.url;
          const type = attachment?.content_type;
          const key = discordAttachmentKey(url);
          return key && (typeof type === "string" ? imageTypes.test(type) : /\.(?:png|jpe?g|webp|gif)$/i.test(key))
            ? [url] : [];
        });
        return [{ postId: row.id, postedAt, content: typeof row.content === "string" ? row.content : null, attachments }];
      });
    });
  }

  function createDiscordSearch(token, request = fetch, { source = channel, maxPages = 4,
    includeAttachments = true, invalidResponse = "invalid_proof_response" } = {}) {
    const [, , guildId, sourceChannelId] = new URL(source).pathname.split("/");
    const endpoint = `https://discord.com/api/v9/guilds/${guildId}/messages/search`;
    let retryAt = 0;

    async function readPage(term, offset, signal) {
      const unavailable = (reason, httpStatus) => ({ status: "unavailable", reason, httpStatus });
      if (!token) return unavailable("no_discord_token");
      if (retryAt > Date.now()) return unavailable("rate_limited", 429);
      const query = new URLSearchParams({ channel_id: sourceChannelId, content: term, offset: String(offset),
        sort_by: "timestamp", sort_order: "desc" });
      let httpStatus;
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const response = await request(`${endpoint}?${query}`, {
            headers: { Authorization: token }, credentials: "omit", redirect: "error", signal,
          });
          httpStatus = response.status;
          if (!response.ok) {
            if (httpStatus === 429) {
              const header = response.headers.get("retry-after");
              const now = Date.now();
              const next = /^\d+(?:\.\d+)?$/.test(header ?? "") ? now + Number(header) * 1000 : Date.parse(header);
              retryAt = Math.max(retryAt, Number.isFinite(next) ? next : now + 60_000);
            }
            void response.body?.cancel().catch(() => {});
            if (httpStatus >= 500 && attempt === 0) continue;
            return unavailable(httpStatus === 429 ? "rate_limited" : "http_error", httpStatus);
          }
          const data = await response.json();
          if (!Array.isArray(data?.messages) || !Number.isSafeInteger(data.total_results) || data.total_results < 0) {
            return unavailable(invalidResponse, httpStatus);
          }
          return { status: "ok", httpStatus, totalHits: data.total_results, groups: data.messages.length,
            records: readHits(data.messages, sourceChannelId, includeAttachments) };
        } catch (error) {
          return unavailable(signal.aborted || error.name === "TimeoutError" ? "timeout" :
            error instanceof SyntaxError ? invalidResponse : "request_failed", httpStatus);
        }
      }
    }

    return async (terms, onHit = () => {}) => {
      const signal = AbortSignal.timeout(20_000);
      const posts = new Map();
      const searches = [];
      let failure;
      let partial = false;
      for (const term of terms) {
        const search = { term, pages: 0, totalHits: null, httpStatus: null };
        searches.push(search);
        for (let page = 0; page < maxPages; page++) {
          const offset = page * pageSize;
          const result = await readPage(term, offset, signal);
          search.httpStatus = result.httpStatus;
          if (result.status !== "ok") {
            if (!failure || [401, 403, 429].includes(result.httpStatus)) failure = result;
            partial = true;
            break;
          }
          search.pages++;
          search.totalHits = result.totalHits;
          for (const post of result.records) {
            if (!posts.has(post.postId)) posts.set(post.postId, post);
            onHit(post);
          }
          if (!result.groups || offset + pageSize >= result.totalHits) break;
          if (page === maxPages - 1) partial = true;
        }
        if (failure?.httpStatus === 429 || failure?.httpStatus === 401 || failure?.httpStatus === 403 || signal.aborted) break;
      }
      const records = [...posts.values()];
      const successful = searches.some(({ pages }) => pages > 0);
      return {
        source, status: successful ? "ok" : "unavailable", checkedAt: new Date().toISOString(),
        records, searches, partial,
        ...(failure && { reason: failure.reason, httpStatus: failure.httpStatus }),
      };
    };
  }

  const normalized = (text) => String(text ?? "").normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  const clean = (text) => typeof text === "string" ? text.trim().replace(/\s+/g, " ").slice(0, 160) : "";

  function searchTerms(name, acronym, ...aliases) {
    return [...new Map([acronym, name, ...aliases].map(clean).filter((term) => normalized(term) && !/^(?:op|vs?)$/i.test(term))
      .map((term) => [normalized(term), term])).values()];
  }

  function matchingPosts(records, terms) {
    const needles = terms.map((term) => ` ${normalized(term)} `);
    return records.filter((post) => {
      const caption = ` ${normalized(post.content)} `;
      return needles.some((term) => caption.includes(term));
    });
  }

  return { channel, discordAttachmentKey, createDiscordSearch, searchTerms, matchingPosts };
})();

if (typeof module !== "undefined" && module.exports) module.exports = RoxolDiscordProofSearch;
