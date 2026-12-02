import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { normaliseDomain } from "./check.js";
import { cacheKeyFor, RETRY_AFTER_SECONDS, STORED_CACHE_CONTROL } from "./edge.js";
import type { Env } from "./env.js";
import { handle } from "./index.js";
import { SECURITY_HEADERS } from "./security.js";

/**
 * The failure these tests pin down, from an authorised load test on 2026-11-30:
 * ~3.9k uncaught exceptions in under a minute, all
 * `D1_ERROR: D1 DB is overloaded`, on badge and domain-page GETs carrying a
 * cache-busting `?s=`.
 */
const OVERLOAD =
  "D1_ERROR: D1 DB is overloaded. Too many resources consumed within a 10 second window.";

const SCAN = {
  apex: "example.com",
  universe: "R",
  score: 72,
  band: "Reachable",
  assessed: 1,
  unassessed_reason: null,
  run_id: 9,
  scan_id: 123,
  evidence_key: null,
  finished_at: "2026-11-29T05:00:00Z",
  methodology_version: "0.5.0",
};

/** A D1 that counts statements. `overloaded` makes every call throw as D1 does. */
function fakeEnv(opts: { overloaded?: boolean; kvRefuses?: boolean; scan?: object | null } = {}) {
  const calls = { statements: 0, batches: 0, kvPuts: 0 };
  const fail = () => {
    if (opts.overloaded) throw new Error(OVERLOAD);
  };
  const statement = () => {
    const s = {
      bind: () => s,
      first: async () => {
        calls.statements += 1;
        fail();
        return opts.scan === undefined ? SCAN : opts.scan;
      },
      all: async () => {
        calls.statements += 1;
        fail();
        return { results: [] };
      },
      run: async () => {
        calls.statements += 1;
        fail();
        return {};
      },
    };
    return s;
  };
  const env = {
    CENSUS_THEME: "neutral",
    DB: {
      prepare: statement,
      batch: async (stmts: unknown[]) => {
        calls.batches += 1;
        calls.statements += stmts.length;
        fail();
        return stmts.map(() => ({ results: [] }));
      },
    },
    SCAN_CACHE: {
      get: async () => null,
      put: async () => {
        calls.kvPuts += 1;
        // What KV says when one key is written more than once a second.
        if (opts.kvRefuses) throw new Error("KV PUT failed: 429 Too Many Requests");
      },
    },
  } as unknown as Env;
  return { env, calls };
}

/**
 * A Cache API stand-in, no more permissive than the real one: it refuses to
 * store under anything but a GET, as `cache.put` does.
 *
 * And no more faithful to our headers than the real one. On 2026-12-02 every hit
 * in production came back with `max-age=14400` where 30, 300, 600 or 3600 had
 * been stored: the zone's Browser Cache TTL (four hours) replaces a shorter
 * max-age on what the cache hands back. The first version of this fake returned
 * the stored headers untouched, so 229 tests passed over it.
 */
const ZONE_BROWSER_TTL = 14_400;

class FakeCache {
  readonly store = new Map<string, Response>();
  async match(request: Request): Promise<Response | undefined> {
    const stored = this.store.get(request.url)?.clone();
    if (stored === undefined) return undefined;
    const headers = new Headers(stored.headers);
    const cc = headers.get("cache-control") ?? "";
    const maxAge = Number(/\bmax-age=(\d+)/.exec(cc)?.[1] ?? 0);
    if (maxAge < ZONE_BROWSER_TTL) {
      headers.set("cache-control", cc.replace(/\bmax-age=\d+/, `max-age=${ZONE_BROWSER_TTL}`));
    }
    headers.set("cf-cache-status", "HIT");
    return new Response(stored.body, { status: stored.status, headers });
  }
  async put(request: Request, response: Response): Promise<void> {
    if (request.method !== "GET") throw new TypeError("Cannot cache response to non-GET request.");
    if (response.status === 206) throw new TypeError("Cannot cache a partial response.");
    this.store.set(request.url, response.clone());
  }
}

let cache: FakeCache;
let pending: Promise<unknown>[];
const ctx = { waitUntil: (p: Promise<unknown>) => void pending.push(p) };

async function get(path: string, env: Env, method = "GET"): Promise<Response> {
  const response = await handle(new Request(`https://www.radixia.ai${path}`, { method }), env, ctx);
  await Promise.all(pending);
  pending = [];
  return response;
}

beforeEach(() => {
  cache = new FakeCache();
  pending = [];
  (globalThis as { caches?: unknown }).caches = { default: cache };
});

afterEach(() => {
  delete (globalThis as { caches?: unknown }).caches;
});

describe("an overloaded database", () => {
  it.each([
    "/census/badge/example.com.svg",
    "/census/d/example.com?s=1",
    "/census/",
    "/census/results",
    "/census/health",
  ])("answers %s with 503 and Retry-After, not an exception", async (path) => {
    const { env } = fakeEnv({ overloaded: true });
    const response = await get(path, env);
    expect(response.status).toBe(503);
    expect(response.headers.get("retry-after")).toBe(String(RETRY_AFTER_SECONDS));
    expect(response.headers.get("cache-control")).toBe("no-store");
  });

  it("keeps the full security header set on the 503", async () => {
    const { env } = fakeEnv({ overloaded: true });
    const response = await get("/census/badge/example.com.svg", env);
    for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
      expect(response.headers.get(name)).toBe(value);
    }
  });

  it("never stores the 503", async () => {
    const { env } = fakeEnv({ overloaded: true });
    await get("/census/badge/example.com.svg", env);
    expect(cache.store.size).toBe(0);
  });

  it("answers /census/check with 503 when KV refuses a write", async () => {
    const { env } = fakeEnv({ kvRefuses: true });
    const response = await get("/census/check?domain=unknown-site.example.com", env);
    expect(response.status).toBe(503);
  });
});

describe("edge caching", () => {
  it("serves a repeat badge from the cache whatever the query string", async () => {
    const { env, calls } = fakeEnv();
    const first = await get("/census/badge/example.com.svg?s=1", env);
    const second = await get("/census/badge/example.com.svg?s=2", env);
    expect(first.status).toBe(200);
    expect(await second.text()).toBe(await first.text());
    expect(calls.statements).toBe(1);
  });

  it("serves a repeat domain page from the cache, ignoring ?s=", async () => {
    const { env, calls } = fakeEnv();
    await get("/census/d/example.com?s=a", env);
    const after = calls.statements;
    const again = await get("/census/d/example.com?s=b", env);
    expect(again.status).toBe(200);
    expect(calls.statements).toBe(after);
  });

  it("caches an absent domain's 404 too", async () => {
    const { env, calls } = fakeEnv({ scan: null });
    expect((await get("/census/d/absent.example.org", env)).status).toBe(404);
    expect((await get("/census/d/absent.example.org?x=1", env)).status).toBe(404);
    expect(calls.statements).toBe(1);
  });

  it("answers HEAD from the GET entry, without a body", async () => {
    const { env, calls } = fakeEnv();
    await get("/census/badge/example.com.svg", env);
    const head = await get("/census/badge/example.com.svg", env, "HEAD");
    expect(head.status).toBe(200);
    expect(head.body).toBeNull();
    expect(calls.statements).toBe(1);
  });

  it("re-applies security headers to a cached response", async () => {
    const { env } = fakeEnv();
    await get("/census/badge/example.com.svg", env);
    const hit = await get("/census/badge/example.com.svg", env);
    expect(hit.headers.get("content-security-policy")).toBe(
      SECURITY_HEADERS["content-security-policy"],
    );
  });

  it.each([
    ["/census/health", {}],
    ["/census/badge/example.com.svg", {}],
    ["/census/d/example.com", {}],
    ["/census/results", {}],
    ["/census/d/absent.example.org", { scan: null }],
  ])("tells the client the same lifetime on a hit as on a miss: %s", async (path, opts) => {
    const { env } = fakeEnv(opts);
    const miss = await get(path, env);
    const hit = await get(path, env);
    expect(miss.headers.get("cache-control")).toMatch(/\bmax-age=\d+/);
    expect(hit.headers.get("cf-cache-status")).toBe("HIT");
    expect(hit.headers.get("cache-control")).toBe(miss.headers.get("cache-control"));
  });

  it("keeps its bookkeeping header out of what the client sees", async () => {
    const { env } = fakeEnv();
    const miss = await get("/census/badge/example.com.svg", env);
    const hit = await get("/census/badge/example.com.svg", env);
    expect(miss.headers.has(STORED_CACHE_CONTROL)).toBe(false);
    expect(hit.headers.has(STORED_CACHE_CONTROL)).toBe(false);
  });

  it("never caches an on-demand check", async () => {
    const { env, calls } = fakeEnv();
    await get("/census/check?domain=example.com", env);
    await get("/census/check?domain=example.com", env);
    expect(cache.store.size).toBe(0);
    expect(calls.statements).toBeGreaterThanOrEqual(2);
  });
});

describe("per-request database work is bounded", () => {
  it("a badge costs one statement", async () => {
    const { env, calls } = fakeEnv();
    await get("/census/badge/example.com.svg", env);
    expect(calls.statements).toBe(1);
  });

  it("a domain page costs three statements in two round trips", async () => {
    const { env, calls } = fakeEnv();
    await get("/census/d/example.com", env);
    expect(calls.statements).toBe(3);
    expect(calls.batches).toBe(1);
  });
});

describe("cacheKeyFor", () => {
  const key = (path: string) => cacheKeyFor(new URL(`https://www.radixia.ai${path}`));

  it("drops query strings a route does not read", () => {
    expect(key("/census/d/example.com?s=123")).toBe("https://www.radixia.ai/census/d/example.com");
    expect(key("/census/?cb=1")).toBe("https://www.radixia.ai/census/");
  });

  it("keeps only the results filters, in a fixed order", () => {
    expect(key("/census/results?offset=100&cb=9&universe=D&band=Absent")).toBe(
      key("/census/results?band=Absent&universe=D&offset=100"),
    );
    expect(key("/census/results?cb=9")).toBe("https://www.radixia.ai/census/results");
  });

  it("keys a results filter by the value the route uses, not the raw string", () => {
    // The router ignores a letter it does not recognise and an offset that is
    // not plain digits. Keyed raw, `?letter=<random>` was `?s=<random>` again:
    // a fresh D1 read per request for the unfiltered page.
    const bare = key("/census/results");
    expect(key("/census/results?letter=x7f3")).toBe(bare);
    expect(key("/census/results?letter=%23%23")).toBe(bare);
    expect(key("/census/results?offset=abc")).toBe(bare);
    expect(key("/census/results?offset=0")).toBe(bare);
    expect(key("/census/results?offset=1e3")).toBe(bare);
    expect(key("/census/results?letter=A")).toBe(key("/census/results?letter=a"));
    expect(key("/census/results?offset=0100")).toBe(key("/census/results?offset=100"));
    expect(key("/census/results?offset=9223372036854775807")).toBe(
      key("/census/results?offset=99999999999999999999"),
    );
  });

  it("refuses to share an on-demand check, but shares the empty form", () => {
    expect(key("/census/check?domain=example.com")).toBeUndefined();
    expect(key("/census/check")).toBe("https://www.radixia.ai/census/check");
  });
});

describe("normaliseDomain refuses IP literals", () => {
  it.each([
    "169.254.169.254",
    "127.0.0.1",
    "10.0.0.1",
    "127.1",
    "0x7f.1",
    "http://192.168.1.1/x",
    // Octal, decimal and hex spellings. A URL parser reads every one of these as
    // an IPv4 address, including when only the last part is hex.
    "0177.0.0.01",
    "2130706433",
    "0x7f000001",
    "0x7f.0x0.0x0.0x1",
    "127.0.0.0x1",
    "10.0x1",
    "1.0X1",
    "a.0x",
    // Bracketed and bare IPv6.
    "[::1]",
    "http://[::1]:8080/",
    "[::ffff:169.254.169.254]",
    "https://[fe80::1%25eth0]/",
    "::1",
  ])("rejects %s", (input) => {
    expect(normaliseDomain(input)).toBeUndefined();
  });

  it("refuses a hex last label, but not one that merely starts with 0x", () => {
    // A URL parser refuses to treat `example.0xa1b` as a hostname at all.
    expect(normaliseDomain("example.0xa1b")).toBeUndefined();
    expect(normaliseDomain("example.0xg")).toBe("example.0xg");
  });

  it("still accepts ordinary and digit-bearing domains", () => {
    expect(normaliseDomain("example.com")).toBe("example.com");
    expect(normaliseDomain("1password.com")).toBe("1password.com");
    expect(normaliseDomain("https://www.123.co.uk/path")).toBe("123.co.uk");
  });
});

describe("normaliseDomain refuses names that are not on the public internet", () => {
  it.each([
    "foo.internal",
    "metadata.google.internal",
    "printer.local",
    "app.localhost",
    "service.test",
    "nothing.invalid",
    "www.example",
    "hidden.onion",
    "router.home.arpa",
    "10.in-addr.arpa",
    "nas.lan",
    "intranet.corp",
    "box.home",
  ])("refuses %s", (name) => {
    expect(normaliseDomain(name)).toBeUndefined();
  });

  it("still accepts a real domain that merely contains such a word", () => {
    expect(normaliseDomain("local.example.com")).toBe("local.example.com");
    expect(normaliseDomain("internal.io")).toBe("internal.io");
    expect(normaliseDomain("test.dev")).toBe("test.dev");
    expect(normaliseDomain("arpa.org")).toBe("arpa.org");
  });
});
