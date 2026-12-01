/**
 * Load test for the census's public read routes. NOT part of CI, NOT for production.
 *
 * Run it only against a preview or staging deployment whose URL you pass in, and
 * only in a window agreed with the owner beforehand. Two reasons:
 *
 *  - The Worker's wrangler.jsonc binds the PRODUCTION D1 database and R2 bucket
 *    with `"remote": true`. A preview deployed from that config reads production
 *    data, so a load test against it is a load test against production D1 (see
 *    src/edge.ts for what overloading that database looked like on 2026-11-30).
 *  - The zone's rate limiting rule blocks the test machine's IP part-way through,
 *    and a blocked run looks like a failing Worker unless everyone knows.
 *
 * What it proves: every request carries a random query string, which before the
 * fix in src/edge.ts forced a D1 read per request. With the canonical cache key
 * it must not matter, so errors (503 overloaded, 1101) must stay near zero and
 * latency must stay flat as the rate ramps. A rising error rate here means the
 * cache key is leaking a parameter again.
 *
 * The ceiling is hard-coded (MAX_RPS) and deliberately low. Raising it is a code
 * change someone has to review, not an environment variable.
 *
 *   k6 run -e BASE_URL=https://<preview>.workers.dev apps/worker/scripts/load.k6.js
 *   # optional: -e DOMAINS=cloudflare.com,github.com  (domains present in the census)
 *
 * BASE_URL is the origin only; the script adds the /census/... paths itself.
 */
import { check } from "k6";
import http from "k6/http";

const MAX_RPS = 20;

const BASE_URL = (__ENV.BASE_URL || "").replace(/\/+$/, "");
const DOMAINS = (__ENV.DOMAINS || "cloudflare.com,github.com")
  .split(",")
  .map((d) => d.trim())
  .filter(Boolean);

// Refuse to start rather than rely on whoever runs it reading the header.
const PRODUCTION_HOSTS = ["radixia.ai", "www.radixia.ai"];
// k6 has no URL global, hence the regex.
const origin = /^https?:\/\/([^/:]+)(?::\d+)?$/.exec(BASE_URL);
if (!origin) {
  throw new Error(
    "Set BASE_URL to the origin of a preview/staging deployment, e.g. https://x.workers.dev",
  );
}
if (PRODUCTION_HOSTS.includes(origin[1].toLowerCase())) {
  throw new Error(`Refusing to load test production (${BASE_URL}). Use a preview or staging URL.`);
}

export const options = {
  scenarios: {
    reads: {
      executor: "ramping-arrival-rate",
      startRate: 1,
      timeUnit: "1s",
      preAllocatedVUs: 10,
      maxVUs: 2 * MAX_RPS,
      stages: [
        { target: Math.round(MAX_RPS / 4), duration: "1m" },
        { target: MAX_RPS, duration: "2m" },
        { target: MAX_RPS, duration: "1m" },
        { target: 0, duration: "30s" },
      ],
    },
  },
  thresholds: {
    // The run fails, and k6 exits non-zero, if the cache stops absorbing reads.
    http_req_failed: ["rate<0.01"],
    "http_req_duration{expected_response:true}": ["p(95)<1500"],
  },
};

function bust() {
  return `lt=${Math.random().toString(36).slice(2)}`;
}

function pick(list) {
  return list[Math.floor(Math.random() * list.length)];
}

const ROUTES = [
  { name: "landing", path: () => "/census/" },
  { name: "results", path: () => "/census/results" },
  { name: "domain", path: () => `/census/d/${pick(DOMAINS)}` },
  { name: "badge", path: () => `/census/badge/${pick(DOMAINS)}.svg` },
];

export default function () {
  const route = pick(ROUTES);
  const res = http.get(`${BASE_URL}${route.path()}?${bust()}`, { tags: { route: route.name } });
  check(res, {
    "status 200": (r) => r.status === 200,
    "not overloaded": (r) => r.status !== 503,
  });
}
