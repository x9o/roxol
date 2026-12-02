import { readFile } from "node:fs/promises";
import { ProxyAgent } from "undici";

const providers = new Map([
  ["api.rolimons.com", "rolimons"],
  ["www.rolimons.com", "rolimons"],
  ["routility.io", "routility"],
]);

function retryAt(response, now) {
  const header = response.headers.get("retry-after");
  if (header !== null) {
    const seconds = Number(header);
    if (Number.isFinite(seconds) && seconds >= 0) return now + Math.max(1000, seconds * 1000);
    const date = Date.parse(header);
    if (Number.isFinite(date)) return Math.max(now + 1000, date);
  }
  return now + 60_000;
}

export function createMarketProxyFetch(dispatchers, request = (...args) => fetch(...args), now = Date.now) {
  const states = new Map([...new Set(providers.values())].map((provider) => [
    provider, { preferred: 0, routes: dispatchers.map(() => ({ until: 0, rateLimited: false })) },
  ]));
  return async (url, init = {}) => {
    const target = new URL(url);
    const state = target.protocol === "https:" && states.get(providers.get(target.hostname));
    if (!state || !dispatchers.length || !["GET", "HEAD"].includes(init.method?.toUpperCase() ?? "GET")) {
      return request(url, init);
    }
    const attempted = new Set();
    let lastError;
    while (attempted.size < Math.min(dispatchers.length, 4)) {
      init.signal?.throwIfAborted();
      const time = now();
      const index = state.routes.findIndex((_, offset) => {
        const candidate = (state.preferred + offset) % dispatchers.length;
        return !attempted.has(candidate) && state.routes[candidate].until <= time;
      });
      if (index === -1) break;
      const selected = (state.preferred + index) % dispatchers.length;
      attempted.add(selected);
      const route = state.routes[selected];
      try {
        const response = await request(url, { ...init, redirect: "error", dispatcher: dispatchers[selected] });
        if (response.status !== 429) return response;
        route.until = Math.max(route.until, retryAt(response, now()));
        route.rateLimited = true;
        void response.body?.cancel().catch(() => {});
      } catch {
        init.signal?.throwIfAborted();
        if (route.until <= now()) route.rateLimited = false;
        route.until = Math.max(route.until, now() + 15_000);
        lastError = new Error("Market proxy connection failed");
      }
      if (state.preferred === selected) state.preferred = (selected + 1) % dispatchers.length;
    }
    const time = now();
    const cooling = state.routes.filter(({ until }) => until > time);
    if (cooling.some(({ rateLimited }) => rateLimited)) {
      const next = Math.min(...cooling.map(({ until }) => until));
      return new Response(null, { status: 429, headers: { "Retry-After": String(Math.ceil((next - time) / 1000)) } });
    }
    throw lastError ?? new Error("Market proxies are cooling down");
  };
}

export async function loadMarketProxies(file) {
  let contents;
  try {
    contents = await readFile(file, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
  const routes = new Map();
  for (const [index, line] of contents.replace(/^\uFEFF/, "").split(/\r?\n/).entries()) {
    const entry = line.trim();
    if (!entry || entry.startsWith("#")) continue;
    const match = /^([a-z0-9.-]+):(\d+):([^:]+):(.+)$/i.exec(entry);
    if (!match || Number(match[2]) < 1 || Number(match[2]) > 65535) {
      throw new Error(`Invalid market proxy on line ${index + 1}; expected host:port:username:password`);
    }
    const [, host, port, username, password] = match;
    const uri = new URL(`http://${host}:${port}`).origin;
    const token = `Basic ${Buffer.from(`${username}:${password}`).toString("base64")}`;
    const key = `${uri} ${token}`;
    if (!routes.has(key)) routes.set(key, { uri, token });
  }
  return [...routes.values()].map((route) => new ProxyAgent({ ...route, connectTimeout: 2500 }));
}
