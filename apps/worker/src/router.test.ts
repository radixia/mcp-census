import { describe, expect, it } from "vitest";

import { cacheKeyFor } from "./edge.js";
import type { Env } from "./env.js";
import { handle } from "./index.js";
import { MAX_RESULTS_OFFSET, resultsParams } from "./router.js";

/**
 * `/census/results?offset=9223372036854775807` answered 1101 in production: the
 * router accepted any finite positive number and D1 threw binding it. The fake
 * below is no more permissive than D1 — a bound number that is not a safe integer
 * throws — so a value that would break the real database breaks this one too.
 */
const TOTAL = 7422;

function fakeEnv() {
  const offsets: unknown[] = [];
  const statement = (sql: string) => {
    let args: unknown[] = [];
    const s = {
      bind: (...bound: unknown[]) => {
        for (const value of bound) {
          if (typeof value === "number" && !Number.isSafeInteger(value)) {
            throw new Error(`D1_TYPE_ERROR: cannot bind ${value}`);
          }
        }
        args = bound;
        return s;
      },
      first: async () => {
        if (sql.includes("FROM runs")) {
          return {
            id: 9,
            finished_at: "2026-11-29T05:00:00Z",
            methodology_version: "0.5.0",
            candidates_version: "2026-08-07",
            domains_completed: TOTAL,
          };
        }
        return { n: TOTAL };
      },
      all: async () => {
        if (sql.includes("LIMIT ? OFFSET ?")) offsets.push(args.at(-1));
        return { results: [] };
      },
    };
    return s;
  };
  const env = { CENSUS_THEME: "neutral", DB: { prepare: statement } } as unknown as Env;
  return { env, offsets };
}

async function results(query: string) {
  const { env, offsets } = fakeEnv();
  const response = await handle(new Request(`https://www.radixia.ai/census/results${query}`), env);
  return { response, offsets };
}

describe("/census/results offset", () => {
  it.each(["9223372036854775807", "99999999999999999999", "1e400"])(
    "answers offset=%s with a page, never letting it reach D1 unbounded",
    async (offset) => {
      const { response, offsets } = await results(`?offset=${offset}`);
      expect(response.status).toBe(200);
      expect(offsets).toHaveLength(1);
      expect(Number.isSafeInteger(offsets[0])).toBe(true);
      expect(offsets[0]).toBeLessThanOrEqual(MAX_RESULTS_OFFSET);
    },
  );

  it.each(["-5", "abc", "1e3", "12abc", "0x10", "1.5", " 7"])(
    "ignores the malformed offset=%s rather than erroring",
    async (offset) => {
      const { response, offsets } = await results(`?offset=${encodeURIComponent(offset)}`);
      expect(response.status).toBe(200);
      expect(offsets).toEqual([0]);
    },
  );

  it("passes an ordinary offset through unchanged", async () => {
    const { response, offsets } = await results("?offset=200");
    expect(response.status).toBe(200);
    expect(offsets).toEqual([200]);
  });

  it("answers an offset past the last row with an empty page, not an error", async () => {
    const { response, offsets } = await results("?offset=999999");
    expect(response.status).toBe(200);
    expect(offsets).toEqual([999999]);
    const html = await response.text();
    expect(html).not.toContain("Showing 1000000");
    expect(html).toContain(`past the end of the ${TOTAL} domains`);
  });
});

describe("/census/results filters are a closed set", () => {
  it("ignores a band or universe the census does not have", () => {
    const params = resultsParams(new URLSearchParams("band=zzz&universe=xx"));
    expect(params.band).toBeUndefined();
    expect(params.universe).toBeUndefined();
  });

  it("keeps the bands and universes the page links to", () => {
    const params = resultsParams(new URLSearchParams("band=Agent-ready&universe=D"));
    expect(params.band).toBe("Agent-ready");
    expect(params.universe).toBe("D");
  });

  it("gives an unknown filter the same cache key as no filter", () => {
    const base = "https://www.radixia.ai/census/results";
    expect(cacheKeyFor(new URL(`${base}?band=${crypto.randomUUID()}&universe=q`))).toBe(
      cacheKeyFor(new URL(base)),
    );
  });
});

describe("a path that is not valid percent-encoding", () => {
  it("is a 404 on a domain page, not an overload", async () => {
    const { env } = fakeEnv();
    const response = await handle(new Request("https://www.radixia.ai/census/d/%E0%A4%A"), env);
    expect(response.status).toBe(404);
  });

  it("is an invalid badge, not an overload", async () => {
    const { env } = fakeEnv();
    const response = await handle(
      new Request("https://www.radixia.ai/census/badge/%E0%A4%A.svg"),
      env,
    );
    expect(response.status).toBe(400);
    expect(response.headers.get("content-type")).toContain("image/svg+xml");
  });
});

describe("an error with no caching rule of its own", () => {
  it.each([
    ["GET", "/census/d/%E0%A4%A", 404],
    ["GET", "/census/no-such-page", 404],
    ["POST", "/census/results", 405],
  ])("%s %s is %i and says no-store", async (method, path, status) => {
    const { env } = fakeEnv();
    const response = await handle(new Request(`https://www.radixia.ai${path}`, { method }), env);
    expect(response.status).toBe(status);
    expect(response.headers.get("cache-control")).toBe("no-store");
  });
});
