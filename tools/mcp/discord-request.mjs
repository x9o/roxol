const discordHost = "discord.com";

export function discordTokens(env = process.env) {
  return [...new Set([env.ROXOL_DISCORD_TOKEN, env.ROXOL_DISCORD_TOKEN_2]
    .map((token) => token?.trim())
    .filter(Boolean))];
}

function retryAfterMs(response, body) {
  const header = response.headers.get("Retry-After");
  const numericHeader = /^\d+(?:\.\d+)?$/.test(header ?? "");
  const headerDate = numericHeader ? NaN : Date.parse(header);
  const seconds = numericHeader ? Number(header) : body?.retry_after;
  if (Number.isFinite(seconds)) return Math.ceil(Math.max(0, seconds) * 1000);
  if (Number.isFinite(headerDate)) return Math.max(0, headerDate - Date.now());
  return 60_000;
}

async function readRetry(response) {
  const header = response.headers.get("Retry-After");
  const numericHeader = /^\d+(?:\.\d+)?$/.test(header ?? "");
  const headerDate = numericHeader ? NaN : Date.parse(header);
  const body = numericHeader || Number.isFinite(headerDate) ? null : await response.json().catch(() => null);
  if (!response.bodyUsed) void response.body?.cancel().catch(() => {});
  return { waitMs: retryAfterMs(response, body), global: body?.global === true ||
    response.headers.get("X-RateLimit-Global") === "true" || response.headers.get("X-RateLimit-Scope") === "global" };
}

function pauseHeaders(response) {
  const headers = new Headers(response.headers);
  headers.delete("X-RateLimit-Remaining");
  headers.delete("X-RateLimit-Reset-After");
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

function limitedResponse(waitMs, global) {
  return new Response(null, {
    status: 429,
    headers: {
      "Retry-After": String(Math.max(0, waitMs) / 1000),
      ...(global && { "X-RateLimit-Global": "true" }),
    },
  });
}

export function createRotatingDiscordRequest(tokens, request = fetch) {
  const accounts = [...new Set(tokens.map((token) => token?.trim()).filter(Boolean))]
    .map((token) => ({ token, retryAt: 0 }));
  if (accounts.length < 2) return request;
  let nextIndex = 0;

  function readyAccount(now, tried) {
    for (let offset = 0; offset < accounts.length; offset++) {
      const index = (nextIndex + offset) % accounts.length;
      const account = accounts[index];
      if (account.retryAt <= now && !tried.has(account.token)) {
        nextIndex = (index + 1) % accounts.length;
        return account;
      }
    }
    return null;
  }

  return async function rotatingRequest(url, options = {}) {
    if (new URL(url).hostname !== discordHost) return request(url, options);
    const tried = new Set();
    let soonest = Infinity;
    let global = false;
    while (tried.size < accounts.length) {
      options.signal?.throwIfAborted();
      const now = Date.now();
      const account = readyAccount(now, tried);
      if (!account) break;
      tried.add(account.token);
      const response = await request(url, {
        ...options,
        headers: { ...options.headers, Authorization: account.token },
      });
      if (response.status !== 429) {
        const remaining = response.headers.get("X-RateLimit-Remaining");
        const resetAfter = response.headers.get("X-RateLimit-Reset-After");
        if (remaining === "0" && /^\d+(?:\.\d+)?$/.test(resetAfter ?? "")) {
          account.retryAt = Date.now() + Math.ceil(Number(resetAfter) * 1000);
          if (accounts.some((other) => other !== account && other.retryAt <= Date.now())) {
            return pauseHeaders(response);
          }
        }
        return response;
      }
      const retry = await readRetry(response);
      account.retryAt = Date.now() + retry.waitMs;
      soonest = Math.min(soonest, account.retryAt);
      global = global || retry.global;
    }
    const waitMs = Number.isFinite(soonest) ? soonest - Date.now() :
      Math.max(0, Math.min(...accounts.map(({ retryAt }) => retryAt)) - Date.now());
    return limitedResponse(waitMs, global && accounts.every(({ retryAt }) => retryAt > Date.now()));
  };
}
