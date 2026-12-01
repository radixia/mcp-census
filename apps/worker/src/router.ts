/**
 * Routing for everything under `/census/`.
 *
 * Server-rendered with the Cache API and `stale-while-revalidate`, because
 * thousands of per-domain permalinks need to be crawlable and fast. No SPA, no
 * client JS, and every response carries the full security header set.
 */

import {
  CENSUS_BASE_PATH,
  censusUrl,
  METHODOLOGY_VERSION,
  resolveTheme,
  themeScript,
} from "@mcp-census/core";
import { normaliseDomain, runCheck, withinRateLimit } from "./check.js";
import type { Env } from "./env.js";
import {
  adoptionSeries,
  bandCounts,
  candidateDistribution,
  domainDetail,
  domainSummary,
  headline,
  latestFullRun,
  leaderboard,
  leaderboardCount,
  letterCounts,
  recentChanges,
  registryGrowth,
} from "./queries.js";
import { esc, type PageChrome } from "./web/layout.js";
import {
  BANDS,
  badgeSvg,
  changesPage,
  checkPage,
  domainPage,
  landingPage,
  RESULT_UNIVERSES,
  RESULTS_PAGE_SIZE,
  resultsPage,
  staticPage,
} from "./web/pages.js";
import { censusStylesheet } from "./web/styles.js";

const HTML = "text/html; charset=utf-8";

/** Cached at the edge, revalidated in the background, so a warm hit is fast. */
function cacheable(body: string, contentType: string, maxAge: number): Response {
  return new Response(body, {
    status: 200,
    headers: {
      "content-type": contentType,
      "cache-control": `public, max-age=${maxAge}, stale-while-revalidate=86400`,
    },
  });
}

function notFound(message: string, chrome: PageChrome): Response {
  return new Response(
    staticPage({
      chrome,
      title: "Not found",
      description: "Not found.",
      path: "/",
      body: `<h1>Not found</h1><p>${esc(message)}</p><p><a href="${esc(censusUrl("/"))}">Back to the census</a></p>`,
    }),
    { status: 404, headers: { "content-type": HTML } },
  );
}

/**
 * The furthest `/census/results` will page. Two orders of magnitude past any
 * population the census measures, and far inside the range D1 can bind.
 */
export const MAX_RESULTS_OFFSET = 1_000_000;

/**
 * The results offset, from a query-string value.
 *
 * `offset=9223372036854775807` used to reach D1 as 9.2e18 and come back as a
 * 1101: `parseInt` accepted it and so did the `isFinite` check after it. Only
 * plain decimal digits count now; anything else is ignored, like a bad `letter`.
 * A value past the bound is clamped rather than ignored, because it still means
 * "after the last row", and the honest answer to that is an empty page.
 */
function parseOffset(raw: string | null): number {
  if (raw === null || !/^\d+$/.test(raw)) return 0;
  return Math.min(Number(raw), MAX_RESULTS_OFFSET);
}

export interface ResultsParams {
  readonly universe?: string;
  readonly band?: string;
  readonly letter?: string;
  readonly offset: number;
}

/**
 * The `/census/results` query string as the route uses it. Exported because the
 * edge cache key must be built from these values, not the raw ones: a letter or
 * offset the route ignores must not be a way to miss the cache.
 */
export function resultsParams(params: URLSearchParams): ResultsParams {
  const param = (k: string) => {
    const v = params.get(k);
    return v === null || v === "" ? undefined : v;
  };
  // Closed sets, like the letter below. A value the census does not have would
  // match no row, and each distinct one used to cost an uncached D1 read.
  const known = (k: string, allowed: readonly string[]) => {
    const v = param(k);
    return v !== undefined && allowed.includes(v) ? v : undefined;
  };
  const universe = known("universe", RESULT_UNIVERSES);
  const band = known("band", BANDS);
  // Lower-cased and length-checked so an arbitrary query string cannot widen
  // the filter; anything else is simply ignored rather than erroring.
  const rawLetter = param("letter")?.toLowerCase();
  const letter =
    rawLetter !== undefined && (rawLetter === "#" || /^[a-z]$/.test(rawLetter))
      ? rawLetter
      : undefined;
  return {
    ...(universe === undefined ? {} : { universe }),
    ...(band === undefined ? {} : { band }),
    ...(letter === undefined ? {} : { letter }),
    offset: parseOffset(params.get("offset")),
  };
}

/**
 * A path segment, percent-decoded, or `undefined` when it is not valid
 * percent-encoding. `decodeURIComponent` throws on `%E0%A4%A`, and an uncaught
 * throw here is answered as an overload: the wrong thing to tell a client whose
 * request can never succeed.
 */
function decodeSegment(segment: string): string | undefined {
  try {
    return decodeURIComponent(segment);
  } catch {
    return undefined;
  }
}

function relative(pathname: string): string {
  const rest = pathname.slice(CENSUS_BASE_PATH.length);
  return rest === "" ? "/" : rest;
}

export async function route(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const path = relative(url.pathname);

  const theme = resolveTheme(env.CENSUS_THEME);
  const hasThemeKey = env.THEME_STORAGE_KEY !== undefined && env.THEME_STORAGE_KEY !== "";
  const chrome = { theme, themeScript: theme.honourDataTheme && hasThemeKey };

  if (path === "/assets/census.css") {
    return cacheable(censusStylesheet(theme), "text/css; charset=utf-8", 86400);
  }

  // Only served when a surrounding site actually has an override to mirror.
  // Without the key there is nothing to read, so we 404 rather than ship a
  // script that provably does nothing.
  if (path === "/assets/theme.js") {
    const key = env.THEME_STORAGE_KEY;
    if (key === undefined || key === "") return new Response("Not found", { status: 404 });
    return cacheable(themeScript(key), "text/javascript; charset=utf-8", 86400);
  }

  // Release downloads, streamed from R2.
  //
  // An allowlist of filenames rather than a pass-through: the bucket also holds
  // per-scan evidence blobs, and a route that forwarded any key would publish
  // them. Releases are immutable once cut, so they are cached hard.
  const release = /^\/data\/(\d{4}-\d{2}-\d{2})\/([\w.-]+)$/.exec(path);
  if (release !== null) {
    const [, date, file] = release;
    const ALLOWED = new Set([
      "summary.json",
      "census.csv",
      "census.jsonl.gz",
      "universe.csv",
      "to-parquet.sql",
      "README.md",
      "zenodo.json",
    ]);
    if (file === undefined || !ALLOWED.has(file)) {
      return notFound("That is not a file in a census release.", chrome);
    }
    const object = await env.ARTIFACTS.get(`releases/${date}/${file}`);
    if (object === null)
      return notFound(`There is no ${esc(file)} in the ${esc(date)} release.`, chrome);

    const TYPES: Record<string, string> = {
      ".json": "application/json; charset=utf-8",
      ".csv": "text/csv; charset=utf-8",
      ".gz": "application/gzip",
      ".sql": "text/plain; charset=utf-8",
      ".md": "text/markdown; charset=utf-8",
    };
    const ext = file.slice(file.lastIndexOf("."));
    return new Response(object.body, {
      status: 200,
      headers: {
        "content-type": TYPES[ext] ?? "application/octet-stream",
        // Immutable by policy: a correction ships as a new dated release.
        "cache-control": "public, max-age=31536000, immutable",
        "content-disposition": `attachment; filename="mcp-census-${date}-${file}"`,
      },
    });
  }

  if (path === "/health") {
    const runs = await env.DB.prepare(`SELECT COUNT(*) AS n FROM runs`).first<{ n: number }>();
    const scans = await env.DB.prepare(`SELECT COUNT(*) AS n FROM scans`).first<{ n: number }>();
    return new Response(
      JSON.stringify(
        { status: "ok", methodologyVersion: METHODOLOGY_VERSION, runs: runs?.n, scans: scans?.n },
        null,
        2,
      ),
      {
        status: 200,
        headers: {
          "content-type": "application/json; charset=utf-8",
          // Two full-table COUNTs, unauthenticated. Thirty seconds at the edge
          // keeps it a health check rather than a way to load the database.
          "cache-control": "public, max-age=30",
        },
      },
    );
  }

  if (path === "/") {
    const run = await latestFullRun(env);
    if (run === null) {
      return cacheable(
        landingPage({
          chrome,
          headline: {
            assessed: 0,
            unassessed: 0,
            anyDiscovery: 0,
            card: 0,
            confirmed: 0,
            nothing: 0,
          },
          candidates: [],
          runFinishedAt: null,
          runMethodologyVersion: null,
        }),
        HTML,
        60,
      );
    }
    const [h, candidates, growth] = await Promise.all([
      headline(env, run.id),
      candidateDistribution(env, run.id),
      registryGrowth(env),
    ]);
    return cacheable(
      landingPage({
        chrome,
        headline: h,
        candidates,
        runFinishedAt: run.finished_at,
        runMethodologyVersion: run.methodology_version,
        registryGrowth: growth,
      }),
      HTML,
      600,
    );
  }

  if (path === "/changes") {
    const [changes, adoption] = await Promise.all([recentChanges(env, 100), adoptionSeries(env)]);
    return cacheable(changesPage({ chrome, changes, adoption }), HTML, 600);
  }

  if (path === "/results") {
    const { universe, band, letter, offset } = resultsParams(url.searchParams);

    const filter = {
      ...(universe === undefined ? {} : { universe }),
      ...(band === undefined ? {} : { band }),
      ...(letter === undefined ? {} : { letter }),
    };

    const run = await latestFullRun(env);
    if (run === null) {
      return cacheable(
        resultsPage({ chrome, rows: [], total: 0, offset: 0, bandCounts: [], letterCounts: {} }),
        HTML,
        60,
      );
    }

    const [rows, total, bands, letters] = await Promise.all([
      leaderboard(env, run.id, { ...filter, limit: RESULTS_PAGE_SIZE, offset }),
      leaderboardCount(env, run.id, filter),
      bandCounts(env, run.id, universe === undefined ? {} : { universe }),
      // Letter tallies ignore the letter filter itself, so the index keeps
      // showing every reachable letter rather than only the selected one.
      letterCounts(env, run.id, {
        ...(universe === undefined ? {} : { universe }),
        ...(band === undefined ? {} : { band }),
      }),
    ]);

    return cacheable(
      resultsPage({
        chrome,
        rows,
        total,
        offset,
        bandCounts: bands,
        letterCounts: letters,
        ...filter,
      }),
      HTML,
      600,
    );
  }

  if (path === "/check") {
    const raw = url.searchParams.get("domain");
    if (raw === null || raw.trim() === "") {
      return cacheable(checkPage({ chrome }), HTML, 3600);
    }

    const apex = normaliseDomain(raw);
    if (apex === undefined) {
      return new Response(
        checkPage({
          chrome,
          domain: raw,
          error: "That does not look like a domain name. Try example.com.",
        }),
        { status: 400, headers: { "content-type": HTML } },
      );
    }

    // Keyed on the connecting IP so the magnet cannot be used to make us crawl
    // the web on somebody else's behalf.
    const clientKey = request.headers.get("cf-connecting-ip") ?? "unknown";
    if (!(await withinRateLimit(env, clientKey))) {
      return new Response(
        checkPage({
          chrome,
          domain: apex,
          error: "That is a lot of checks in a short time. Try again in a few minutes.",
        }),
        { status: 429, headers: { "content-type": HTML } },
      );
    }

    const result = await runCheck(env, apex);
    // Not cached at the edge: it is per-visitor and already cached in KV.
    return new Response(checkPage({ chrome, domain: apex, result }), {
      status: 200,
      headers: { "content-type": HTML, "cache-control": "private, no-store" },
    });
  }

  if (path.startsWith("/d/")) {
    const apex = normaliseDomain(decodeSegment(path.slice(3)) ?? "");
    if (apex === undefined) return notFound("That is not a domain name we could parse.", chrome);

    const detail = await domainDetail(env, apex);
    if (detail === null) {
      const missing = notFound(
        `${apex} is not in the census yet. You can check it on the check page instead.`,
        chrome,
      );
      // Cached briefly, so hammering one absent domain costs one read, not one per
      // request. Short because a domain can enter the census at the next run.
      missing.headers.set("cache-control", "public, max-age=300");
      return missing;
    }

    return cacheable(
      domainPage({
        chrome,
        apex: detail.apex,
        score: detail.score,
        band: detail.band,
        assessed: detail.assessed,
        unassessedReason: detail.unassessed_reason,
        universe: detail.universe,
        methodologyVersion: detail.methodology_version,
        finishedAt: detail.finished_at,
        checks: detail.checks,
        history: detail.history,
      }),
      HTML,
      600,
    );
  }

  if (path.startsWith("/badge/") && path.endsWith(".svg")) {
    const apex = normaliseDomain(decodeSegment(path.slice(7, -4)) ?? "");
    if (apex === undefined) {
      return new Response(badgeSvg("mcp census", "invalid", "#9c2b2b"), {
        status: 400,
        headers: { "content-type": "image/svg+xml; charset=utf-8" },
      });
    }

    // One indexed read. The page needs checks and history; a badge needs neither.
    const detail = await domainSummary(env, apex);
    const value =
      detail === null
        ? "not measured"
        : detail.assessed === 1
          ? `${detail.score}/100`
          : "not assessed";
    const colour =
      detail === null || detail.assessed !== 1
        ? "#7d7188"
        : (detail.score ?? 0) >= 70
          ? "#1b7f4b"
          : (detail.score ?? 0) >= 31
            ? "#a86b00"
            : "#9c2b2b";

    return cacheable(badgeSvg("mcp census", value, colour), "image/svg+xml; charset=utf-8", 3600);
  }

  const staticRoute = STATIC_PAGES[path];
  if (staticRoute !== undefined) return cacheable(staticRoute(chrome), HTML, 3600);

  return notFound("There is no page at that address.", chrome);
}

const REPO = "https://github.com/radixia/mcp-census";

/**
 * The newest cut release.
 *
 * Hard-coded rather than derived from R2, because a release is a deliberate
 * editorial act: files land in the bucket first and are announced here second,
 * so an interrupted upload cannot publish a half-release. Sizes are stated so a
 * reader can tell a truncated download from a complete one.
 */
const LATEST_RELEASE = {
  date: "2026-09-13",
  domains: 7422,
  assessed: 7421,
  // Pinned, not read from the running code. `METHODOLOGY_VERSION` here meant the
  // page relabelled a frozen release every time the methodology moved: on the
  // day 0.4.0 shipped it described the August 5th release, built under 0.2.0, as
  // 0.4.0. A release states the version it was measured under or it states
  // nothing.
  methodology: "0.5.0",
  candidates: "2026-08-07",
  // Zenodo mints a DOI per deposit and a concept DOI that always resolves to the
  // newest. Cite the version when you cite a number: the number belongs to a
  // release, not to the project. Earlier releases predate the deposit and have
  // none, which is why this lives here and not in EARLIER_RELEASES.
  doi: "10.5281/zenodo.22830292",
  conceptDoi: "10.5281/zenodo.22830291",
  files: [
    { name: "summary.json", what: "The headline numbers and per-check pass rates", size: "1.8 KB" },
    { name: "census.csv", what: "One row per domain: score, band, every check", size: "835 KB" },
    {
      name: "census.jsonl.gz",
      what: "Per-domain rows with full evidence, one JSON object per line",
      size: "1.9 MB",
    },
    { name: "universe.csv", what: "The frozen population, with provenance", size: "437 KB" },
    { name: "to-parquet.sql", what: "DuckDB script: any of the above to Parquet", size: "621 B" },
    { name: "README.md", what: "What is in the release and how to cite it", size: "1.7 KB" },
    { name: "zenodo.json", what: "Deposition metadata for archiving", size: "1.1 KB" },
  ],
} as const;

/**
 * Releases already published. Never rewritten, never removed: a citable
 * artifact that changes is not one.
 */
const EARLIER_RELEASES = [
  {
    date: "2026-08-09",
    methodology: "0.4.0",
    what: "Eleven checks, unchanged from 2026-08-07, and the first to carry a timestamp per domain. The last cut from the local runner.",
  },
  {
    date: "2026-08-07",
    methodology: "0.4.0",
    what: "Eleven checks. The first with D7, C1 and cacheability, and the last with one shared timestamp for every row.",
  },
  {
    date: "2026-08-05",
    methodology: "0.2.0",
    what: "The first full census. Nine checks; no D7, no C1, no cacheability.",
  },
] as const;

const STATIC_PAGES: Record<string, (chrome: PageChrome) => string> = {
  "/methodology": (chrome) =>
    staticPage({
      chrome,
      title: "Methodology",
      description: "How the MCP Census measures, scores, and what weakens its own findings.",
      path: "/methodology",
      body: `
<h1>Methodology</h1>
<p class="lede">Versioned, published before any score, and argued with in public. Currently
<code>${esc(METHODOLOGY_VERSION)}</code>.</p>

<h2>Conflict of interest, first</h2>
<p>This census is run by <a href="https://www.radixia.ai">Radixia</a>, a commercial AI and cloud
consultancy, and <code>radixia.ai</code> is <strong>included in the measured population</strong>
rather than excluded from it. We sell services related to the thing being measured and have an
obvious interest in the subject appearing important. Prior work in this space tends to exclude the
authors' own properties; excluding ourselves precisely where we happen to score well would read as
less honest, not more. Discount our own row accordingly. Everything needed to check it is public.</p>
<p>Our own row has been wrong twice, and both are recorded in the repository. A catch-all made a
correct absence look like a broken document; our two server cards sat on paths that no current
specification names. Both are fixed, and fixing them is the only reason we now publish
<code>/.well-known/ai-catalog.json</code>, which the census had been measuring other people
against while not publishing it ourselves.</p>

<h2>What is measured</h2>
<p>For each domain in a frozen population: could an agent, starting from nothing but the domain
name, discover and connect to an MCP server for that brand? It is a census, not a site audit, and
emphatically <strong>not</strong> a security assessment.</p>

<h2>Where the check identifiers come from</h2>
<p><code>D1</code>, <code>F1</code>, <code>Q1</code> are ours. No specification assigns them and
nobody outside this project uses them. They exist because the identifiers ship as columns in the
published dataset and have to survive revisions of this document, so they are deliberately dull
and deliberately stable.</p>
<p>The authority, where there is any, belongs to the thing measured and never to the label. The
table below gives it per check, and it ranges from a MUST in RFC 9728 to nothing at all. Citing
"a D4 failure" as though it were a standard designation would be citing us.</p>
<ul>
<li><strong>D, discovery.</strong> <code>D1</code> to <code>D6</code>, in dependency order: find a
document, find an endpoint, connect, list what is there. Each depends on the one before it, which
is why a later check so often reports a skip.</li>
<li><strong>Q, quality</strong> of the tool surface once an agent is connected. One check today.</li>
<li><strong>F, fallbacks and posture.</strong> The two things that help an agent that never speaks
MCP at all: text an agent can read, and whether a crawler is welcome.</li>
</ul>
<p class="note">The original brief also specified an <code>S1</code> for shadow servers. It is not
in this list because it turned out not to be a check: it measures the registry against a domain
rather than measuring the domain, so it lives in a separate pipeline. The gap in the sequence is
deliberate and recorded here so nobody looks for a missing column.</p>

<h2>What a negative result means</h2>
<p>A check reports pass, fail, skip or error. Fail is the one that can be misread, so from
methodology 0.3.0 every failed candidate check also records why, from a closed vocabulary,
worked out from responses we had already received.</p>
<table>
<thead><tr><th>Outcome</th><th>Meaning</th><th>What you may conclude</th></tr></thead>
<tbody>
<tr><td class="mono">absent_at_every_candidate</td><td>Every candidate answered 404 or 410.</td>
<td>The document is not at any path we publish. Still not proof of absence.</td></tr>
<tr><td class="mono">inconclusive_blocked</td><td>A candidate answered 401, 402, 403, 407, 429,
451 or 5xx, or failed at the transport.</td><td><strong>Nothing about the domain.</strong> We were
refused, or the server broke.</td></tr>
<tr><td class="mono">invalid_document</td><td>Something was served and did not parse.</td>
<td>A publisher meant to do this. A conforming client cannot read it.</td></tr>
<tr><td class="mono">mixed_negative</td><td>Negative, but not uniformly, and nothing was
blocked.</td><td>Read the per-candidate evidence.</td></tr>
</tbody></table>
<p>Until 0.3.0 the code recorded every non-2xx as <code>not_found</code>. That was a measurement
error rather than a wording one: a 403 and a 404 support opposite conclusions, and collapsing them
allowed "we were refused" to be published as "they have nothing". Re-reading the frozen evidence
from the first full census under the new taxonomy moves 328 of 5,283 D1 failures out of absence,
145 of them in the Absent band, and finds 630 domains that served something which did not parse.</p>
<p>The published bands are not restated. Scoring reads the four statuses and never these labels, so
no score moves; the reclassification is published beside the run it describes and the release
stands as issued.</p>
<p class="note">402 counts as a refusal because it is common here: hosting that has been suspended
answers every path with it, and reading that as absence blames the brand for a billing dispute.</p>

<h2>Scoring, in one sentence</h2>
<p>A domain earns 70 of 100 points for being connectable at all, and the remaining 30 for the
quality of what an agent finds once connected. Discovery is weighted far above everything else
because that is the census question.</p>
<p>Discovery tiers are exclusive: a confirmed handshake is 70, a published discovery document 35,
and an endpoint-shaped 405 only 20. A 405 is consistent with any POST-only endpoint, so on its own
it is a hint rather than a finding.</p>

<h2>When we refuse to score</h2>
<p>A domain gets <strong>no score at all</strong>, and specifically not a zero, when we were not permitted or not
able to look. Recording our own exclusion as a negative would publish a finding about our crawl
dressed up as a finding about somebody's site. Unassessed domains are their own category and are
excluded from every denominator.</p>

<h2>Limitations that weaken our own findings</h2>
<p>The full list lives with the methodology in the repository and is not a formality. The ones that
matter most: a negative is not proof of absence, because a brand may be reachable through a
marketplace or private agreement; we see one vantage point, so bot mitigation makes some rows
time-dependent; a <code>D4</code> failure is inconclusive, since RFC 9728 binds only servers that
implement authorization and authorization is itself optional; and the population is
registry-derived, so it measures organisations that both run <em>and</em> registered a server.</p>

<p><a href="${REPO}/blob/main/METHODOLOGY.md">The full methodology</a> ·
<a href="${REPO}/blob/main/docs/SPEC-NOTES.md">what the specification actually says today</a> ·
<a href="${REPO}/tree/main/docs/DECISIONS">the decisions and why</a></p>`,
    }),

  "/data": (chrome) =>
    staticPage({
      chrome,
      title: "Data",
      description: "The raw per-domain dataset, openly licensed and reproducible.",
      path: "/data",
      body: `
<h1>Data</h1>
<p class="lede">The whole point is that you can check our work. Code is Apache-2.0, data is
CC-BY-4.0, and a stranger should be able to reproduce the headline number.</p>

<h2>Reproducing it</h2>
<p>The population is derived from the official MCP Registry's own public API. Unlike anything built on a
ranked domain list, the frozen universe can be republished in full and you do not need
to source a licensed input to repeat the work.</p>
<pre class="mono">git clone ${REPO}
pnpm install &amp;&amp; pnpm test</pre>

<h2>What is published</h2>
<p>Per-domain rows with every check result, the frozen input universes with their provenance and
download dates, and the methodology version that produced each row. Releases are immutable
snapshots; corrections appear in the next release rather than rewriting a citable one.</p>

<h2>Download the ${LATEST_RELEASE.date} release</h2>
<p>${esc(LATEST_RELEASE.domains.toLocaleString("en"))} domains, ${esc(
        LATEST_RELEASE.assessed.toLocaleString("en"),
      )} assessed. Methodology ${esc(LATEST_RELEASE.methodology)}, candidate set ${esc(
        LATEST_RELEASE.candidates,
      )}.
Immutable: a correction ships as a new dated release rather than rewriting this one.</p>

<div class="scroll"><table>
<thead><tr><th>File</th><th>What it is</th><th class="num">Size</th></tr></thead>
<tbody>
${LATEST_RELEASE.files
  .map(
    (f) => `<tr>
<td><a href="${esc(censusUrl(`/data/${LATEST_RELEASE.date}/${f.name}`))}"><code>${esc(f.name)}</code></a></td>
<td>${esc(f.what)}</td>
<td class="num">${esc(f.size)}</td>
</tr>`,
  )
  .join("\n")}
</tbody></table></div>

<p class="note">The per-domain rows are gzipped JSONL rather than JSON: same data, one object per
line, and 38&nbsp;MB becomes 2&nbsp;MB. <code>to-parquet.sql</code> turns any of it into Parquet
with DuckDB, so nobody has to trust a query service of ours to re-derive a statistic.</p>

<h2>How to cite</h2>
<p>The release is deposited at Zenodo, so it has a DOI and outlives this site.</p>
<pre class="mono">D&#39;Angelo, M. (2026). MCP Census: can an agent find your MCP server?
(Version ${esc(LATEST_RELEASE.date)}) [Data set]. Zenodo.
https://doi.org/${esc(LATEST_RELEASE.doi)}</pre>
<p class="note">That DOI names <strong>this</strong> release and never moves, which is what you
want beside a number you quote. <a href="https://doi.org/${esc(LATEST_RELEASE.conceptDoi)}"><code>${esc(
        LATEST_RELEASE.conceptDoi,
      )}</code></a> is the concept DOI and always resolves to the newest release instead.</p>

<h2>Earlier releases</h2>
<p>Kept exactly as issued. A citable artifact that changes is not one, so a correction ships as a
new dated release and this list only grows.</p>
<div class="scroll"><table>
<thead><tr><th>Release</th><th>Methodology</th><th>What it is</th></tr></thead>
<tbody>${EARLIER_RELEASES.map(
        (r) => `<tr>
<td><a href="${esc(censusUrl(`/data/${r.date}/summary.json`))}"><code>${esc(r.date)}</code></a></td>
<td class="mono">${esc(r.methodology)}</td>
<td>${esc(r.what)}</td>
</tr>`,
      ).join("")}</tbody></table></div>

<p><a href="${REPO}/tree/main/data/universe">Frozen universes</a> ·
<a href="${REPO}/tree/main/data/releases">Releases in git</a> ·
<a href="${REPO}">The code</a></p>`,
    }),

  "/crawler": (chrome) =>
    staticPage({
      chrome,
      title: "Crawler",
      description: "What the MCP Census crawler does, and how to be excluded from it.",
      path: "/crawler",
      body: `
<h1>Crawler ethics</h1>
<p class="lede">This page is linked from every request we send. If you found us in an access log,
you are in the right place.</p>
<p><strong>Contact:</strong> <code>census@radixia.ai</code></p>

<h2>This is not a security scanner</h2>
<p>We never call an MCP tool, never send an <code>Authorization</code> header or any credential,
never attempt authentication, never fuzz or brute-force anything, and never probe a path that is not
on our published candidate list. Every request is a plain unauthenticated read of a document you
published on purpose, at a location a specification or a public proposal told you to publish it.</p>

<h2>How politely</h2>
<ul>
<li><strong>One request per second</strong>, maximum, per domain.</li>
<li><strong>At most 64 domains</strong> in flight crawl-wide, which bounds how many
<em>different</em> sites we visit at once; yours never sees more than the rate above.</li>
<li>5s connect, 10s total timeout. Exponential backoff on 429 and 5xx, then we give up.</li>
<li>One redirect hop, and only if it stays on your domain.</li>
<li><code>robots.txt</code> respected for <strong>every</strong> path, including
<code>.well-known</code>. <code>Crawl-delay</code> honoured when stricter than our own limit.</li>
</ul>

<h2>How to opt out</h2>
<p>Any one of these works, and we honour it within 24 hours for your domain and all subdomains:</p>
<ul>
<li>Email <code>census@radixia.ai</code>. One line is enough.</li>
<li>Disallow us: <code>User-agent: MCPCensus</code> then <code>Disallow: /</code></li>
<li>Open a pull request against <a href="${REPO}/blob/main/data/optouts.txt">data/optouts.txt</a>.</li>
</ul>
<p>If you are already in a published dataset when you opt out, we remove your rows from the live
site and from later releases. We will not rewrite an already-citable frozen snapshot, because that
would break the reproducibility the project rests on. We note the removal instead.</p>

<h2>Corrections</h2>
<p>If we got something wrong about your domain we would rather hear it than not. Being publicly
wrong about a named domain is the failure mode we care most about avoiding.</p>

<p><a href="${REPO}/blob/main/docs/CRAWLER-ETHICS.md">The full ethics document</a></p>`,
    }),

  "/agntcon-2026": (chrome) =>
    staticPage({
      chrome,
      title: "AGNTCon + MCPCon Europe 2026",
      description: "How the AGNTCon + MCPCon Europe sponsors and speakers score.",
      path: "/agntcon-2026",
      body: `
<h1>AGNTCon + MCPCon Europe 2026</h1>
<p class="lede">17–18 September 2026, RAI Amsterdam. The sponsors and speaking organisations are
their own frozen universe, compiled from the public programme.</p>
<p>This is the one cohort that cannot argue MCP is irrelevant to them. Against the open web it
looks like a different planet: server cards are roughly ten times more common here than in the
501-domain open-web pilot.</p>
<p>Against the population that actually runs servers, it looks worse. A smaller share of this
cohort publishes a server card than of the registry organisations in the main census, and only two
of them publish <code>/.well-known/ai-catalog.json</code>, the location the current proposal defers
to. The people on stage are not ahead of the people they are talking to.</p>
<p><a href="${esc(censusUrl("/results?universe=D"))}">See the cohort's results</a></p>
<p class="note">Compiled from the published programme on 2026-08-05. Several domain mappings are
inferred rather than confirmed and are flagged as such in the frozen universe; they are safe for
aggregate statistics and are hand-checked before any row names a company.</p>
<p><a href="${REPO}/blob/main/data/universe/D-agntcon-mcpcon-europe-2026.provenance.md">Provenance</a></p>`,
    }),
};
