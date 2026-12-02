/**
 * Edge caching and overload handling for the public routes.
 *
 * Written after an authorised load test on 2026-11-30 produced ~3.9k uncaught
 * exceptions in under a minute, every one of them `D1_ERROR: D1 DB is overloaded`
 * on badge and domain-page GETs. Two things were wrong, and both are fixed here:
 *
 *  1. **Nothing was cached.** The routes set `Cache-Control: public, max-age=…`,
 *     but a response a Worker generates on a zone route does not pass through the
 *     zone's cache on its way out, so every hit read D1. The header described an
 *     intention, not the system. The Cache API is the only way to cache it.
 *  2. **A D1 error escaped as an uncaught exception** — a 1101 page, an error
 *     in the logs per request, and nothing telling a client to back off.
 *
 * The cache key is canonical rather than the raw URL. Badges and domain pages
 * read no query string, so `?s=<random>` used to be a free way to force a D1
 * read on every request; now it maps to the same cached object.
 */

import { resultsParams } from "./router.js";

/** Seconds a client is asked to wait after an overload. D1's window is 10s. */
export const RETRY_AFTER_SECONDS = 30;

/**
 * Where a stored response keeps the `Cache-Control` its route chose.
 *
 * What `cache.match` hands back does not carry it. On 2026-12-02, the day this
 * went live, every hit came out with `max-age=14400` where the route had said
 * 30, 300, 600 or 3600: the zone's Browser Cache TTL (four hours) replaces a
 * shorter max-age on anything read from the cache, while a response the Worker
 * renders passes through untouched. So a visitor's browser was told to keep a
 * page for four hours if it happened to be served a hit, and ten minutes if not.
 *
 * The edge lifetime was never wrong: the entry is stored under the route's own
 * header and expired on time. Only the copy sent to the client was. Hence a
 * second header the zone setting does not know about, put back on the way out.
 */
export const STORED_CACHE_CONTROL = "x-census-cache-control";

/** The copy that goes into the cache: the response plus a note of its own header. */
function forStorage(response: Response): Response {
  const copy = response.clone();
  const headers = new Headers(copy.headers);
  headers.set(STORED_CACHE_CONTROL, headers.get("cache-control") ?? "");
  return new Response(copy.body, { status: copy.status, headers });
}

/** A hit, with the route's `Cache-Control` restored and the note removed. */
function fromStorage(hit: Response): Response {
  const headers = new Headers(hit.headers);
  const chosen = headers.get(STORED_CACHE_CONTROL);
  // An entry written before this existed has no note. It is served as it comes
  // and is gone within the hour, which is the longest any route asks for.
  if (chosen !== null && chosen !== "") headers.set("cache-control", chosen);
  headers.delete(STORED_CACHE_CONTROL);
  return new Response(hit.body, { status: hit.status, headers });
}

/**
 * Query parameters each route actually reads, as the route reads them, in a
 * fixed order. Everything else is dropped from the cache key, so it cannot be
 * used to bust the cache, and so is a value the route would ignore (`letter=zz`,
 * `offset=abc`). A path not listed here reads no parameters at all.
 */
const ROUTE_PARAMS: Readonly<
  Record<string, (params: URLSearchParams) => ReadonlyArray<readonly [string, string | undefined]>>
> = {
  "/census/results": (params) => {
    const { band, letter, offset, universe } = resultsParams(params);
    return [
      ["band", band],
      ["letter", letter],
      ["offset", offset > 0 ? String(offset) : undefined],
      ["universe", universe],
    ];
  },
};

/**
 * The cache key for a request, or `undefined` when the response must never be
 * shared between visitors.
 *
 * `/census/check?domain=` is the one route excluded: it is rate limited per
 * client and its answer lives in KV, so sharing it at the edge would let one
 * visitor's request stand in for another's rate-limit decision.
 */
export function cacheKeyFor(url: URL): string | undefined {
  if (url.pathname === "/census/check" && url.searchParams.has("domain")) return undefined;

  const key = new URL(url.pathname, url.origin);
  for (const [name, value] of ROUTE_PARAMS[url.pathname]?.(url.searchParams) ?? []) {
    if (value !== undefined) key.searchParams.set(name, value);
  }
  return key.toString();
}

/** Only responses that declared themselves shareable are stored. */
function storable(response: Response): boolean {
  if (response.status !== 200 && response.status !== 404) return false;
  const cc = response.headers.get("cache-control") ?? "";
  return /\bpublic\b/.test(cc) && /\bmax-age=\d+/.test(cc) && !response.headers.has("set-cookie");
}

/** The default cache, when the runtime has one. Absent in unit tests and in Node. */
function edgeCache(): Cache | undefined {
  return (globalThis as { caches?: { default?: Cache } }).caches?.default;
}

/** Strip the body for HEAD, which shares the GET entry. */
function forMethod(response: Response, method: string): Response {
  return method === "HEAD"
    ? new Response(null, { status: response.status, headers: response.headers })
    : response;
}

/**
 * Serve from the edge cache, or render and store.
 *
 * A cache failure is never fatal: a broken cache degrades to rendering, which is
 * what happened before this existed.
 */
export async function cached(
  request: Request,
  render: () => Promise<Response>,
  waitUntil: (promise: Promise<unknown>) => void,
): Promise<Response> {
  const cache = edgeCache();
  const key = cacheKeyFor(new URL(request.url));
  if (cache === undefined || key === undefined) return render();

  // Always looked up and stored as a GET: the Cache API refuses anything else,
  // and a HEAD should be answered from the same entry.
  const keyRequest = new Request(key, { method: "GET" });

  const hit = await cache.match(keyRequest).catch(() => undefined);
  if (hit !== undefined) return forMethod(fromStorage(hit), request.method);

  const response = await render();
  if (storable(response)) {
    waitUntil(cache.put(keyRequest, forStorage(response)).catch(() => {}));
  }
  return forMethod(response, request.method);
}

/** The answer when a backing store is overloaded or failed: back off, retry. */
export function unavailable(): Response {
  return new Response("The census is busy. Please retry shortly.\n", {
    status: 503,
    headers: {
      "content-type": "text/plain; charset=utf-8",
      "retry-after": String(RETRY_AFTER_SECONDS),
      // Never stored: the next request should get the real page the moment the
      // database recovers.
      "cache-control": "no-store",
    },
  });
}
