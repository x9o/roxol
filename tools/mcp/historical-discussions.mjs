import { randomUUID } from "node:crypto";
import discordSearch from "../../extension/shared/discord-proof-search.js";
import { rankConversations, readConversations } from "./discussion-conversations.mjs";

const { pageSize } = discordSearch;
const maxOffset = 9975;
const cursorLifetimeMs = 30 * 60_000;
const maxCursors = 80;
const iso = (time) => new Date(time).toISOString();
const dateRange = ({ from, before }) => ({ from: iso(from), before: iso(before) });

export function createHistoricalDiscussionSearch(request, token, {
  pagesPerBatch = 6, scanTimeoutMs = 7000, contextTimeoutMs = 4000,
} = {}) {
  const cursors = new Map();

  function saveCursor(state) {
    const cursor = randomUUID();
    for (const [id, entry] of cursors) {
      if (entry.expiresAt <= Date.now()) cursors.delete(id);
    }
    if (cursors.size >= maxCursors) cursors.delete(cursors.keys().next().value);
    cursors.set(cursor, { state, expiresAt: Date.now() + cursorLifetimeMs });
    return cursor;
  }

  async function scan(state) {
    const signal = AbortSignal.timeout(scanTimeoutMs);
    const matches = [];
    const completedWindows = [];
    const gaps = [];
    let pages = 0;
    let reason;
    state.retryAt = null;
    for (let attempt = 0; state.jobs.length && attempt < pagesPerBatch && !signal.aborted; attempt++) {
      const job = state.jobs[0];
      const { historicalPage } = state.selected[job.source];
      const result = await historicalPage(job.term, job.offset, signal, job);
      const window = { source: job.source, term: job.term, ...dateRange(job) };
      if (result.status !== "ok") {
        reason = result.reason;
        if (["rate_limited", "timeout", "index_pending"].includes(reason)) {
          state.retryAt = result.retryAt ?? null;
          break;
        }
        state.jobs.shift();
        gaps.push({ ...window, offset: job.offset, reason, httpStatus: result.httpStatus });
        continue;
      }
      pages++;
      state.jobs.shift();
      if (!job.offset && result.totalHits > maxOffset + pageSize && job.before - job.from > 1) {
        const middle = job.from + Math.floor((job.before - job.from) / 2);
        state.jobs.push({ ...job, from: middle }, { ...job, before: middle });
        continue;
      }
      state.successful = true;
      for (const post of state.filterMatches(result.records)) {
        const timestamp = Date.parse(post.postedAt);
        if (timestamp < job.from || timestamp >= job.before || state.seen.has(post.postId)) continue;
        state.seen.add(post.postId);
        matches.push({ ...post, source: job.source });
      }
      const offset = job.offset + pageSize;
      // Discord can return short pages for old messages, so follow total_results.
      if (offset >= result.totalHits) completedWindows.push(window);
      else if (offset <= maxOffset) state.jobs.push({ ...job, offset });
      else gaps.push({ ...window, offset, reason: "discord_offset_limit" });
    }
    state.pages += pages;
    state.gapCount += gaps.length;
    const ordered = matches.sort((a, b) => b.postedAt.localeCompare(a.postedAt) || b.postId.localeCompare(a.postId));
    state.pending.push(...rankConversations(ordered));
    return { pages, completedWindows, gaps, ...(reason && { reason }) };
  }

  function progress(state, nextCursor) {
    return {
      ...dateRange(state.bounds), pagesScanned: state.pages, pendingWindows: state.jobs.length,
      pendingConversations: state.pending.length, gapCount: state.gapCount,
      ...(nextCursor && { nextCursor }),
      ...(state.retryAt > Date.now() && { retryAt: iso(state.retryAt) }),
    };
  }

  async function advance(state) {
    const batch = state.pending.length < state.limit && state.jobs.length ? await scan(state) :
      { pages: 0, completedWindows: [], gaps: [] };
    const selected = state.pending.splice(0, state.limit);
    const { conversations, posts, coverage } =
      await readConversations(selected, state.limit, state.sources, request, token, contextTimeoutMs);
    const hasMore = Boolean(state.pending.length || state.jobs.length);
    const nextCursor = hasMore ? saveCursor(state) : null;
    return {
      ...state.summary, status: state.successful ? "ok" : hasMore ? "pending" : "unavailable",
      partial: hasMore || Boolean(state.gapCount) || conversations.some(({ contextStatus }) => contextStatus !== "ok"),
      items: [{ name: state.name, postIds: conversations.map(({ matchId }) => matchId), hasMore }],
      posts, sources: state.sources, conversations, coverage,
      historical: { ...progress(state, nextCursor), ...batch },
    };
  }

  return {
    start({ terms, selected, bounds, unavailable, ...options }) {
      const sources = selected.map(({ channelInfo }) => channelInfo);
      if (unavailable) return { ...options.summary, sources, status: "unavailable", reason: unavailable, partial: true };
      const jobs = terms.flatMap((term) => selected.map((_, source) => ({ ...bounds, source, term, offset: 0 })));
      return advance({ ...options, selected, sources, bounds, jobs, pending: [], seen: new Set(), pages: 0, gapCount: 0 });
    },
    resume(cursor) {
      const entry = cursors.get(cursor);
      if (!entry || entry.expiresAt <= Date.now()) {
        cursors.delete(cursor);
        return { status: "unavailable", reason: "expired_historical_cursor" };
      }
      if (entry.result) return entry.result;
      const { state } = entry;
      if (state.retryAt > Date.now() && state.pending.length < state.limit) {
        return { ...state.summary, status: "pending", partial: true, historical: progress(state, cursor) };
      }
      entry.result = advance(state);
      delete entry.state;
      return entry.result;
    },
  };
}
