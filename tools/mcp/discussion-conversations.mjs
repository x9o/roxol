import discordSearch from "../../extension/shared/discord-proof-search.js";

const contextPerSide = 2;
const conversationWindowMs = 90_000;
const compareMessages = (a, b) => a.postedAt.localeCompare(b.postedAt) ||
  a.postId.length - b.postId.length || a.postId.localeCompare(b.postId);

function conversationGroups(matches) {
  const channels = new Map();
  for (const match of matches) {
    if (!channels.has(match.source)) channels.set(match.source, { messages: new Map(), parents: new Set() });
    const { messages, parents } = channels.get(match.source);
    for (const message of [match, ...match.nearby, match.reply].filter(Boolean)) {
      if (message.replyToId) parents.add(message.replyToId);
      if (!messages.has(message.postId) || message.replyToId) messages.set(message.postId, message);
    }
  }

  const groups = [];
  for (const match of matches) {
    const { messages, parents } = channels.get(match.source);
    let root = match.replyToId || (parents.has(match.postId) ? match.postId : null);
    const visited = new Set();
    while (root && messages.get(root)?.replyToId && !visited.has(root)) {
      visited.add(root);
      root = messages.get(root).replyToId;
    }
    const time = Date.parse(match.postedAt);
    const group = (root && groups.find((group) => group.source === match.source && group.root === root)) ||
      groups.find((group) => group.source === match.source && (!root || !group.root) &&
        group.newest - time <= conversationWindowMs);
    if (group) {
      group.root ??= root;
      group.matches.push(match);
    } else {
      groups.push({ source: match.source, root, newest: time, matches: [match] });
    }
  }
  return groups;
}

function relevance(match) {
  const text = [match.content, match.reply?.content].filter(Boolean).join(" ");
  if (/\b(?:declined|turned down|passed on|rejected|countered|got (?:an? |\d+ )?offers?|(?:sent|received|took|accepted) (?:an? |the )?offer|(?:for|over|been)\b.{0,30}\b\d+\s*(?:hours?|days?|weeks?|months?))\b/i.test(text)) return 2;
  if (/\b(?:offers?|trades?|traded|trading|downgrad\w*|upgrad\w*|overpay\w*|lowball\w*|trying to (?:sell|move|trade)|\d+(?:\.\d+)?\s*k\s*op)\b/i.test(text)) return 1;
  return 0;
}

async function readHistory(request, token, channelId, messageId, limit, signal) {
  try {
    const response = await request(`https://discord.com/api/v9/channels/${channelId}/messages?around=${messageId}&limit=${limit}`, {
      headers: { Authorization: token }, credentials: "omit", redirect: "error", signal,
    });
    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      return { messages: [], reason: response.status === 429 ? "rate_limited" : "http_error", httpStatus: response.status };
    }
    const rows = await response.json();
    const messages = Array.isArray(rows) ? rows.map((row) => discordSearch.discussionMessage(row, channelId)).filter(Boolean) : [];
    return messages.some(({ postId }) => postId === messageId) ? { messages } :
      { messages, reason: "message_missing", httpStatus: response.status };
  } catch (error) {
    return { messages: [], reason: signal.aborted || error.name === "TimeoutError" ? "timeout" :
      error instanceof SyntaxError ? "invalid_context_response" : "request_failed" };
  }
}

function excerpt(message, source, sourceIndex) {
  const content = message.content ?? "";
  return { postedAt: message.postedAt, authorId: message.authorId, source: sourceIndex,
    discordUrl: `${source}/${message.postId}`, content: content.slice(0, 480),
    ...(content.length > 480 && { contentTruncated: true }) };
}

export function rankConversations(matches) {
  return conversationGroups(matches).map(({ matches }) => ({
    match: matches.toSorted((a, b) => relevance(b) - relevance(a) || compareMessages(b, a))[0],
    matchedPosts: matches.length,
  })).sort((a, b) => relevance(b.match) - relevance(a.match) || compareMessages(b.match, a.match));
}

export async function readConversations(groups, limit, sources, request, token, timeoutMs = 25_000) {
  const signal = AbortSignal.timeout(timeoutMs);
  const conversations = await Promise.all(groups.slice(0, limit).map(async ({ match, matchedPosts }) => {
    const { source } = sources[match.source];
    const channelId = source.split("/").at(-1);
    const { messages, reason, httpStatus } = await readHistory(request, token, channelId, match.postId, 7, signal);
    const current = messages.find(({ postId }) => postId === match.postId) ?? match;
    const replyToId = current.replyToId ?? match.replyToId;
    const context = new Map([...match.nearby, ...messages].map((message) => [message.postId, message]));
    let reply = replyToId ? match.reply ?? context.get(replyToId) : null;
    let replyIssue;
    if (replyToId && !reply) {
      const result = await readHistory(request, token, channelId, replyToId, 1, signal);
      reply = result.messages.find(({ postId }) => postId === replyToId);
      if (!reply) replyIssue = { reason: result.reason, httpStatus: result.httpStatus };
    }
    context.delete(match.postId);
    context.delete(replyToId);
    const neighbors = [...context.values()].sort(compareMessages);
    const before = neighbors.filter((message) => compareMessages(message, match) < 0).slice(-contextPerSide);
    const after = neighbors.filter((message) => compareMessages(message, match) > 0).slice(0, contextPerSide);
    const format = (message) => excerpt(message, source, match.source);
    return { matchId: match.postId, matchedPosts, match: format({ ...match, authorId: current.authorId ?? match.authorId }),
      before: before.map(format), after: after.map(format),
      replyTo: reply ? format(reply) : null, ...(replyToId && { replyToUrl: `${source}/${replyToId}` }),
      contextStatus: reason || replyIssue ? (neighbors.length || reply ? "partial" : "unavailable") : "ok",
      ...(reason && { historyIssue: { reason, httpStatus } }), ...(replyIssue && { replyIssue }) };
  }));

  const dates = conversations.map(({ match }) => match.postedAt).sort();
  const messages = conversations.flatMap(({ match, before, after, replyTo }) => [match, ...before, ...after, replyTo].filter(Boolean));
  const knownAuthors = new Set(messages.map(({ authorId }) => authorId).filter(Boolean));
  return {
    conversations,
    posts: Object.fromEntries(conversations.map(({ matchId, match }) => [matchId, match])),
    hasMore: groups.length > limit,
    coverage: { conversationCount: conversations.length, distinctAuthors: knownAuthors.size,
      dateRange: dates.length ? { from: dates[0], to: dates.at(-1) } : null },
  };
}
