/**
 * The census pages.
 *
 * Each is a pure function from data to HTML. No framework, no client JS, no
 * inline style — the Worker's CSP forbids all three, and every page must render
 * with JavaScript disabled.
 */

import {
  CENSUS_VERSION,
  censusUrl,
  DISCOVERY_CANDIDATES,
  METHODOLOGY_VERSION,
  type Normativity,
} from "@mcp-census/core";
import { discoveryGraph } from "./graph.js";

import {
  areaChart,
  barChart,
  ctaCard,
  esc,
  type PageChrome,
  page,
  seriesTable,
  statGrid,
  statusPill,
} from "./layout.js";

/** Provenance of each candidate path, so the fragmentation chart is legible. */
const CANDIDATE_LABELS: Record<string, string> = {
  "mcp-json": "/.well-known/mcp.json",
  "mcp-server-card-json": "/.well-known/mcp/server-card.json",
  "ai-catalog": "/.well-known/ai-catalog.json",
  "mcp-bare": "/.well-known/mcp",
  "mcp-server-serra": "/.well-known/mcp-server",
  "server-card-endpoint-relative": "<endpoint>/server-card",
  "dns-txt-serra": "_mcp TXT record",
};

const CANDIDATE_NOTES: Record<string, string> = {
  "mcp-json": "superseded",
  "mcp-server-card-json": "in no specification",
  "ai-catalog": "current direction, optional path",
  "mcp-bare": "never adopted",
  "mcp-server-serra": "draft",
  "server-card-endpoint-relative": "draft",
  "dns-txt-serra": "draft",
};

export interface HeadlineData {
  readonly assessed: number;
  readonly unassessed: number;
  readonly anyDiscovery: number;
  readonly card: number;
  readonly confirmed: number;
  readonly nothing: number;
}

/**
 * A date a reader can hold in their head.
 *
 * The page used to print the stored value verbatim, milliseconds and all:
 * "Last complete run: 2026-08-05T10:41:42.223Z". That is a log line, not a
 * sentence. Falls back to the raw string if it will not parse, because a wrong
 * date is worse than an ugly one.
 */
function humanDate(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleDateString("en-GB", {
    day: "numeric",
    month: "long",
    year: "numeric",
    timeZone: "UTC",
  });
}

const pct = (n: number, d: number): string => (d === 0 ? "—" : `${Math.round((n / d) * 100)}%`);

/**
 * Describe the ranking of discovery paths from the data, rather than asserting it.
 *
 * This paragraph used to be prose, and the prose was wrong: it said the most
 * deployed path "was superseded in flight" and the runner-up "appears in no
 * specification document at all". It is the other way round —
 * `/.well-known/mcp/server-card.json` leads with 866 and is the unattested one,
 * `/.well-known/mcp.json` follows with 839 and is the superseded one. A sentence
 * that states an ordering the data decides will invert itself the first time the
 * data moves, so it is now derived and cannot.
 *
 * Normativity comes from the versioned candidate inventory, the same source the
 * probe uses, so the page and the crawler can never disagree about what a path is.
 */
function pathsParagraph(rows: ReadonlyArray<{ candidate_id: string; n: number }>): string {
  const ranked = [...rows].sort((a, b) => b.n - a.n);
  const top = ranked[0];
  if (top === undefined) return "";

  const normativityOf = (id: string) => DISCOVERY_CANDIDATES.find((c) => c.id === id)?.normativity;
  const WORDS: Partial<Record<Normativity, string>> = {
    unattested: "appears in no specification document",
    historical: "was superseded while the ecosystem was still adopting it",
    draft: "is still a draft",
    must: "is normative",
  };

  const label = CANDIDATE_LABELS[top.candidate_id] ?? top.candidate_id;
  const verdict = WORDS[normativityOf(top.candidate_id) ?? "draft"];
  const forward = ranked.find((r) => r.candidate_id === "ai-catalog");

  const parts = [
    `The path most organisations use is <code>${esc(label)}</code>, on ${esc(top.n)} domains, and it ${verdict}.`,
    "It spread through blog posts instead.",
  ];
  if (forward !== undefined) {
    parts.push(
      `The AI Catalog, where domain-level discovery is actually heading, answered at its
       well-known path on ${esc(forward.n)}. That is a floor, not its adoption: its own
       specification makes that path optional and lets a catalog live at any URL.`,
    );
  }
  return `<p>${parts.join(" ")}</p>`;
}

/**
 * What each check asks, in the words a visitor needs.
 *
 * The table used to print the bare id: "D2 fail" tells a reader nothing unless
 * they already know the methodology, and the people most likely to open a domain
 * page are the ones who were sent the link and have never read it. Kept short
 * enough to sit in a table cell; the methodology page carries the full definition
 * and every row links to it.
 */
const CHECK_NAMES: Record<string, string> = {
  D1: "Server card",
  D2: "DNS record",
  D3: "Conventional endpoint",
  D4: "Authorization metadata",
  D5: "Handshake",
  D6: "Tool listing",
  D7: "Catalog advertised by the root document",
  // After the discovery chain: it compares two of its results rather than
  // extending it. Key order is the table's sort order, so an entry in the wrong
  // place here silently reorders a public page.
  C1: "Card against runtime",
  Q1: "Tool surface",
  F1: "Text fallbacks",
  F2: "Crawler posture",
};

/**
 * Detail strings are identifiers written for a database column, so they are
 * translated here rather than shown raw. Anything unmapped falls through
 * unchanged: an unfamiliar identifier is better than an empty cell that hides
 * the fact that something was recorded.
 */
const DETAIL_WORDS: Record<string, string> = {
  skipped_by_robots: "robots.txt asked us not to look",
  opted_out: "the owner opted out",
  no_endpoint_discovered: "nothing to connect to was found",
  handshake_did_not_succeed: "the handshake did not succeed, so this was not attempted",
  not_implemented: "not implemented",
  requires_authorization: "the server requires authorization",
  endpoint_found: "an endpoint answered",
  modern: "modern protocol (2026-07-28 or later)",
  legacy: "legacy protocol (2025-11-25 or earlier)",
  unreachable: "we could not reach it",
  absent_at_every_candidate: "nothing at any published candidate path",
  inconclusive_blocked: "a candidate refused us, so absence is not established",
  invalid_document: "something was served, and it did not parse as a document",
  mixed_negative: "no document; some candidates answered in other ways",
  redirected_off_apex: "the root redirected off this domain",
  no_card_found: "no card was found, so there was nothing to compare",
  card_declares_no_identity: "the card names neither itself nor a version",
  nothing_comparable: "no field appears on both sides",
  version_contradicts: "the card states a different version from the server",
  protocol_version_contradicts: "the card does not list the revision the server negotiated",
  version_and_protocol_contradict: "the card disagrees on both version and protocol revision",
  no_advertisement: "the home page answered, and advertises no catalog",
  budget_exhausted: "we ran out of the time we allow ourselves per domain",
  absent: "the home page was not there",
  blocked: "the home page refused us, so this is inconclusive",
  unexpected_status: "the home page answered with something we did not expect",
};

/** One check table, shared by the domain page and the on-demand check. */
function checkTable(
  rows: ReadonlyArray<{ check_id: string; status: string; detail: string | null }>,
): string {
  // Methodology order, not whatever order the rows arrived in. Discovery runs D1
  // to D6 and each depends on the one before, so a table listing F2 first and D5
  // fourth hides the causal chain that explains every skip below it. Unknown ids
  // sort to the end rather than to the front, which is what indexOf's -1 would do.
  const order = Object.keys(CHECK_NAMES);
  const rank = (id: string) => {
    const i = order.indexOf(id);
    return i === -1 ? order.length : i;
  };
  const sorted = [...rows].sort((a, b) => rank(a.check_id) - rank(b.check_id));

  return `<div class="scroll"><table>
<thead><tr><th>Check</th><th>What it asks</th><th>Result</th><th>Detail</th></tr></thead>
<tbody>${sorted
    .map((c) => {
      const detail =
        c.detail === null || c.detail === "" ? "" : (DETAIL_WORDS[c.detail] ?? c.detail);
      return `<tr><td class="mono">${esc(c.check_id)}</td><td>${esc(
        CHECK_NAMES[c.check_id] ?? "",
      )}</td><td>${statusPill(c.status)}</td><td class="note">${esc(detail)}</td></tr>`;
    })
    .join("")}</tbody>
</table></div>
<p class="note">A <em>skip</em> is not a failure: it means the check could not run, usually because
an earlier one found nothing to work with. <a href="${esc(censusUrl("/methodology"))}">What each
check does, and on what authority</a>.</p>`;
}

export function landingPage(data: {
  chrome?: PageChrome;
  headline: HeadlineData;
  candidates: Array<{ candidate_id: string; n: number }>;
  runFinishedAt: string | null;
  /** The version the run was measured under, which is not necessarily the
   *  version this code is. Printing the constant here would have relabelled a
   *  frozen run every time the methodology moved. */
  runMethodologyVersion?: string | null;
  registryGrowth?: Array<{
    month: string;
    added: number;
    cumulative: number;
    partial: number;
    snapshot_date: string;
  }>;
}): string {
  const h = data.headline;
  const cardTotal = data.candidates.reduce((n, c) => n + c.n, 0);

  const body = `
<p class="eyebrow">A census of the agent-reachable web</p>
<h1>The ecosystem built the servers and forgot the front door.</h1>

<div class="headline">
  <span class="big">${pct(h.nothing, h.assessed)}</span>
  <p class="said">of the organisations that <strong>provably run an MCP server</strong> publish
  nothing an agent could use to find it. ${h.nothing} of ${h.assessed} measured.</p>
</div>

<p class="lede">How many big websites run an MCP server is a settled question: almost none, and
Cloudflare measured it at 200,000 domains. This asks the other one. Of the organisations that
demonstrably run a server, how many can an agent actually reach?</p>

${statGrid([
  { n: String(h.assessed), k: "organisations assessed" },
  { n: pct(h.card, h.assessed), k: "publish a server card" },
  { n: pct(h.confirmed, h.assessed), k: "answer a handshake" },
  { n: String(h.unassessed), k: "not assessable" },
])}

<p><a class="btn" href="${esc(censusUrl("/check"))}">Check your own domain</a></p>

<h2>Why this is hard</h2>
<p>The organisations above are not being careless. There is no ratified way to do
this. <a href="https://github.com/modelcontextprotocol/modelcontextprotocol/pull/2127"
rel="noopener">SEP-2127</a>, the proposal for server discovery over HTTP, has been open since
21 January 2026, is still labelled a draft, and missed its own target date of 3 April 2026. In
July it was moved off the standards track altogether and
<a href="https://github.com/modelcontextprotocol/experimental-ext-server-card/issues/15" rel="noopener">refactored onto the extensions track</a>, where
Server Cards are being incubated rather than standardised.</p>
<p>The design also moved while people were adopting it. The card left the domain root for a path
relative to the MCP endpoint, and even that is only a recommended location: cards may live at any
unreserved URI. Discovery at the level of a domain was handed to a separate cross-ecosystem effort,
the Linux Foundation <a href="https://ai-catalog.io/" rel="noopener">AI Catalog</a>, which needs a
vote from both the A2A and MCP steering committees before it means anything. The experimental
extension repository still says in as many words that it is
<a href="https://github.com/modelcontextprotocol/experimental-ext-server-card" rel="noopener">not
an accepted or official MCP extension</a>.</p>
<p>The extension repository tracks what SEP-2127 is waiting on. Twelve items are labelled as
blockers; ten are closed and
<a href="https://github.com/modelcontextprotocol/experimental-ext-server-card/labels/sep-2127-blockers" rel="noopener">two are still open</a>: best
practices for client implementors, and reference implementations in Python and Go. Both leads of
the working group that owns the proposal reach the end of their terms on 14 August 2026.</p>
<p class="note">Checked against the pull request, its labels, the working group charter and the
extension repository's issue tracker on 7 August 2026. Every claim here is one click from its
source.</p>

<h2>The most-used path is in no specification</h2>
${pathsParagraph(data.candidates)}
${
  cardTotal === 0
    ? '<p class="note">No cards found in this run yet.</p>'
    : `<figure>${barChart(
        data.candidates.map((c) => ({
          label: CANDIDATE_LABELS[c.candidate_id] ?? c.candidate_id,
          value: c.n,
          note:
            CANDIDATE_NOTES[c.candidate_id] === undefined
              ? ""
              : `· ${CANDIDATE_NOTES[c.candidate_id]}`,
        })),
      )}<figcaption>Discovery documents found, by path. ${cardTotal} documents across ${h.card} domains,
      because ${cardTotal - h.card} organisations publish on more than one.</figcaption></figure>`
}

<h2>How to read this</h2>
<p>Domains we were not permitted or not able to measure are excluded from every number above. A
domain that blocked our crawler is reported as its own category and never counted as a zero.</p>
<p>The population is organisations the official MCP Registry proves run a server. They have already
done the harder part, so if reachability is low here it is lower everywhere else.</p>
<p><a href="${esc(censusUrl("/methodology"))}">Read the methodology</a> ·
<a href="${esc(censusUrl("/data"))}">Get the data</a> ·
<a href="${esc(censusUrl("/results"))}">See every domain</a></p>
${
  data.runFinishedAt === null
    ? ""
    : `<p class="note">Last complete run ${esc(humanDate(data.runFinishedAt))}. Methodology ${esc(
        data.runMethodologyVersion ?? METHODOLOGY_VERSION,
      )}.</p>`
}

${(() => {
  const g = data.registryGrowth ?? [];
  if (g.length < 2) return "";
  const points = g.map((r) => ({
    label: r.month.slice(2),
    value: r.cumulative,
    added: r.added,
    partial: r.partial === 1,
  }));
  const first = g[0];
  const last = g[g.length - 1];
  if (first === undefined || last === undefined) return "";
  const partialNote =
    last.partial === 1
      ? ` ${last.month} was still in progress at the snapshot date, so its point is short by construction and is drawn hollow for that reason.`
      : "";
  return `
<h2>The ecosystem keeps growing. Reachability has not followed.</h2>
<p>Servers in the official MCP Registry, cumulative. This is the registry's own count,
not ours, and a different question from whether an agent can find any of them.</p>
${areaChart(points, {
  caption: `Cumulative registry entries, ${first.month} to ${last.month}. Snapshot ${last.snapshot_date}.${partialNote}`,
})}
<p>${esc(first.cumulative.toLocaleString("en"))} servers in ${esc(first.month)}, ${esc(last.cumulative.toLocaleString("en"))} by ${esc(last.month)}.
Monthly additions went from ${esc((first.added ?? 0).toLocaleString("en"))} to ${esc(
    (g[g.length - 2]?.added ?? 0).toLocaleString("en"),
  )} in the last full month.
Against that, <strong>${esc(pct(h.confirmed, h.assessed))}</strong> of the organisations the
registry proves run a server answer a handshake from their own domain.</p>
${seriesTable(points, { label: "Month", added: "New servers", value: "Cumulative" })}
`;
})()}
${ctaCard(data.chrome)}
`;

  return page({
    title: "The agent-reachable web, measured",
    description:
      "Of the organisations that provably run an MCP server, how many can an agent actually find? An open, reproducible census.",
    path: "/",
    ...(data.chrome === undefined ? {} : { chrome: data.chrome }),
    body,
  });
}

export function checkPage(options: {
  chrome?: PageChrome;
  domain?: string;
  result?: {
    apex: string;
    score: number | null;
    band: string | null;
    assessed: boolean;
    unassessedReason: string | null;
    checks: Array<{ check_id: string; status: string; detail: string | null }>;
    fixes: Array<{ title: string; detail: string }>;
    known: boolean;
  };
  error?: string;
}): string {
  const form = `
<form class="check" method="get" action="${esc(censusUrl("/check"))}">
  <label class="note" for="domain" hidden>Domain</label>
  <input id="domain" name="domain" type="text" inputmode="url" autocapitalize="off" spellcheck="false"
    placeholder="example.com" value="${esc(options.domain ?? "")}" required>
  <button class="btn" type="submit">Check it</button>
</form>`;

  let result = "";

  if (options.error !== undefined) {
    result = `<div class="card"><p>${esc(options.error)}</p></div>`;
  } else if (options.result !== undefined) {
    const r = options.result;
    const score = r.assessed ? `${r.score} / 100` : "not assessable";

    result = `
<div class="card">
  <p class="eyebrow">${esc(r.apex)}</p>
  <h2>${esc(score)}${r.band === null ? "" : `, <span class="pill band">${esc(r.band)}</span>`}</h2>
  ${
    r.assessed
      ? ""
      : `<p>We could not assess this domain: <code>${esc(r.unassessedReason ?? "unknown")}</code>.
         That is a fact about our crawl, not a finding about the site.</p>`
  }
  ${
    // Known domains are served their stored census rows; only an unknown domain
    // gets the four-check quick probe. Hard-coding "on_demand" told a visitor
    // looking at a full census measurement that it came from four checks.
    discoveryGraph(r.checks, r.known ? "census" : "on_demand")
  }
  ${checkTable(r.checks)}
  ${
    r.known
      ? `<p class="note">From the census. <a href="${esc(censusUrl(`/d/${r.apex}`))}">Permalink and history</a>.</p>`
      : `<p class="note">This domain is not in a frozen universe, so it is recorded as
         self-submitted and is excluded from every published statistic.</p>`
  }
</div>

${
  r.fixes.length === 0
    ? ""
    : `<h2>The highest-value things to fix</h2>${r.fixes
        .map((f) => `<div class="fix"><h3>${esc(f.title)}</h3><p>${esc(f.detail)}</p></div>`)
        .join("")}`
}`;
  }

  const body = `
${
  /* Was "The lead magnet", lifted straight from the GTM notes and rendered to
     every visitor. It told people they were being farmed, on the one page whose
     whole job is to be useful before it is anything else. */ ""
}
<p class="eyebrow">Check any domain</p>
<h1>Can an agent find you?</h1>
<p class="lede">Enter a domain and watch an agent try. You get the same probe that produced every
published number, and the evidence behind each step. No sign-up, nothing stored against you.</p>
${form}
${result}
<p class="note">We read what you published on purpose, at the locations a specification or a public
proposal told you to publish it. We never call a tool, never authenticate, and never test for
weaknesses. <a href="${esc(censusUrl("/crawler"))}">Exactly what we do</a> ·
<a href="${esc(censusUrl("/methodology"))}">how every step is defined</a>.</p>

${
  // Only after a real measurement. On the empty form there is nothing to
  // react to yet, and leading with a pitch would read as the point of the page.
  options.result === undefined ? "" : ctaCard(options.chrome)
}
`;

  return page({
    title: options.domain ?? "Check a domain",
    description:
      "Check whether an AI agent could discover and connect to an MCP server for a domain.",
    path: "/check",
    ...(options.chrome === undefined ? {} : { chrome: options.chrome }),
    body,
  });
}

export const RESULTS_PAGE_SIZE = 100;

const LETTERS = [..."abcdefghijklmnopqrstuvwxyz", "#"];

/** Bands in narrative order, worst to best, with the unassessed bucket last. */
export const BANDS = [
  "Absent",
  "Text-only",
  "Discoverable",
  "Connectable",
  "Agent-ready",
  "unassessed",
];

/** The universes the results page can filter on. */
export const RESULT_UNIVERSES = ["R", "D"];

export function resultsPage(data: {
  chrome?: PageChrome;
  rows: Array<{
    apex: string;
    score: number | null;
    band: string | null;
    unassessed_reason: string | null;
    universe: string;
  }>;
  total: number;
  offset: number;
  bandCounts: Array<{ band: string; n: number }>;
  letterCounts: Record<string, number>;
  universe?: string;
  band?: string;
  letter?: string;
}): string {
  const { total, offset } = data;
  const size = RESULTS_PAGE_SIZE;

  /** Build a results URL preserving the other filters. Omitted keys are cleared. */
  const url = (over: { universe?: string; band?: string; letter?: string; offset?: number }) => {
    const q = new URLSearchParams();
    const universe = "universe" in over ? over.universe : data.universe;
    const band = "band" in over ? over.band : data.band;
    const letter = "letter" in over ? over.letter : data.letter;
    if (universe !== undefined && universe !== "") q.set("universe", universe);
    if (band !== undefined && band !== "") q.set("band", band);
    if (letter !== undefined && letter !== "") q.set("letter", letter);
    if (over.offset !== undefined && over.offset > 0) q.set("offset", String(over.offset));
    const qs = q.toString();
    return censusUrl(qs === "" ? "/results" : `/results?${qs}`);
  };

  const chip = (label: string, href: string, active: boolean, n?: number) =>
    active
      ? `<span class="pill band">${esc(label)}${n === undefined ? "" : ` ${esc(n)}`}</span> `
      : `<a class="pill" href="${esc(href)}">${esc(label)}${n === undefined ? "" : ` ${esc(n)}`}</a> `;

  const byBand = new Map(data.bandCounts.map((b) => [b.band, b.n]));
  const universes: ReadonlyArray<readonly [string, string]> = [
    ["", "All"],
    ["R", "Registry organisations"],
    ["D", "AGNTCon cohort"],
  ];

  const from = total === 0 ? 0 : offset + 1;
  const to = Math.min(offset + size, total);
  const prev = offset - size;
  const next = offset + size;

  const body = `
<h1>Results</h1>
<p class="lede">Every domain in the newest complete run. We name domains, because a census that
does not is a survey.</p>

<h3>Population</h3>
<p>${universes.map(([v, l]) => chip(l, url({ universe: v, offset: 0 }), v === (data.universe ?? ""))).join("")}</p>

<h3>Band</h3>
<p>${chip("All bands", url({ band: "", offset: 0 }), data.band === undefined)}${BANDS.filter(
    (b) => (byBand.get(b) ?? 0) > 0,
  )
    .map((b) => chip(b, url({ band: b, offset: 0 }), data.band === b, byBand.get(b)))
    .join("")}</p>

<h3>Starts with</h3>
<p>${chip("Any", url({ letter: "", offset: 0 }), data.letter === undefined)}${LETTERS.map((l) => {
    const n = data.letterCounts[l] ?? 0;
    // Dimmed and unlinked when nothing matches, rather than offering a dead end.
    if (n === 0) return `<span class="pill skip">${esc(l)}</span> `;
    return chip(l, url({ letter: l, offset: 0 }), data.letter === l);
  }).join("")}</p>

<p class="note">${
    total === 0
      ? "Nothing matches this combination."
      : offset >= total
        ? // A hand-edited offset, not a link we drew: say so rather than print a
          // range that runs backwards.
          `Nothing on this page: it is past the end of the ${esc(total)} domains.`
        : `Showing ${esc(from)}\u2013${esc(to)} of ${esc(total)} domains.`
  }</p>

<div class="scroll"><table>
<thead><tr><th>Domain</th><th class="num">Score</th><th>Band</th><th>Universe</th></tr></thead>
<tbody>
${data.rows
  .map(
    (r) => `<tr>
<td><a href="${esc(censusUrl(`/d/${r.apex}`))}">${esc(r.apex)}</a></td>
<td class="num">${r.score === null ? "\u2014" : esc(r.score)}</td>
<td>${r.band === null ? `<span class="pill skip">${esc(r.unassessed_reason ?? "not assessed")}</span>` : `<span class="pill band">${esc(r.band)}</span>`}</td>
<td class="note">${esc(r.universe)}</td>
</tr>`,
  )
  .join("\n")}
</tbody></table></div>

<nav class="pager">
${prev >= 0 ? `<a class="pill" href="${esc(url({ offset: prev }))}">\u2190 Previous</a>` : `<span class="pill skip">\u2190 Previous</span>`}
${next < total ? `<a class="pill" href="${esc(url({ offset: next }))}">Next \u2192</a>` : `<span class="pill skip">Next \u2192</span>`}
</nav>

<p class="note">Every row is reachable: filter by band or first letter, or page through.
The full dataset is also a <a href="${esc(censusUrl("/data"))}">single download</a>, which is
usually the faster way to answer a question about thousands of domains.</p>
<p class="note">Think a row is wrong? It probably is. <a href="${esc(censusUrl("/crawler"))}">Tell us</a>,
or open an issue. Being publicly wrong about a named domain is the failure we care most about.</p>
${ctaCard(data.chrome)}
`;

  return page({
    title: "Results",
    description: "Every domain measured by the MCP Census, with its score and band.",
    path: "/results",
    ...(data.chrome === undefined ? {} : { chrome: data.chrome }),
    body,
  });
}

export function domainPage(data: {
  chrome?: PageChrome;
  apex: string;
  score: number | null;
  band: string | null;
  assessed: number;
  unassessedReason: string | null;
  universe: string;
  methodologyVersion: string;
  finishedAt: string | null;
  checks: Array<{ check_id: string; status: string; detail: string | null }>;
  history: Array<{ run_id: number; score: number | null }>;
}): string {
  const body = `
<p class="eyebrow">${esc(data.universe === "D" ? "AGNTCon cohort" : "Registry organisation")}</p>
<h1>${esc(data.apex)}</h1>

<div class="headline">
  <span class="big">${data.assessed === 1 ? esc(data.score) : "—"}</span>
  <p class="said">${
    data.assessed === 1
      ? `out of 100, <span class="pill band">${esc(data.band ?? "")}</span>`
      : `not assessable: <code>${esc(data.unassessedReason ?? "unknown")}</code>`
  }</p>
</div>

${discoveryGraph(data.checks)}
${checkTable(data.checks)}

${
  data.history.length > 1
    ? `<h2>History</h2><figure>${barChart(
        data.history
          .slice()
          .reverse()
          .map((h) => ({ label: `run ${h.run_id}`, value: h.score ?? 0 })),
        { max: 100 },
      )}<figcaption>Score by run. A change is only published once it persists across two consecutive runs.</figcaption></figure>`
    : ""
}

<h2>Badge</h2>
<p><img src="${esc(censusUrl(`/badge/${data.apex}.svg`))}" alt="MCP Census score for ${esc(data.apex)}" width="176" height="20"></p>
<p class="note mono">${esc(censusUrl(`/badge/${data.apex}.svg`))}</p>

<p class="note">Measured with methodology ${esc(data.methodologyVersion)}${
    data.finishedAt === null ? "" : ` on ${esc(data.finishedAt)}`
  }. Wrong? <a href="${esc(censusUrl("/crawler"))}">Tell us</a>. We would rather hear it from you.</p>

${ctaCard(data.chrome)}
`;

  return page({
    title: data.apex,
    description: `Whether an AI agent could discover and connect to an MCP server for ${data.apex}.`,
    path: `/d/${data.apex}`,
    ...(data.chrome === undefined ? {} : { chrome: data.chrome }),
    body,
  });
}

/** An SVG badge. Fixed geometry so it needs no text measurement. */
export function badgeSvg(label: string, value: string, colour: string): string {
  const labelW = 92;
  const valueW = Math.max(34, value.length * 8 + 16);
  const total = labelW + valueW;

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${total}" height="20" role="img" aria-label="${esc(label)}: ${esc(value)}">
<title>${esc(label)}: ${esc(value)}</title>
<rect width="${total}" height="20" rx="3" fill="#3a3040"/>
<rect x="${labelW}" width="${valueW}" height="20" rx="3" fill="${esc(colour)}"/>
<rect x="${labelW}" width="4" height="20" fill="${esc(colour)}"/>
<g font-family="Verdana,DejaVu Sans,sans-serif" font-size="11" fill="#fff">
<text x="6" y="14">${esc(label)}</text>
<text x="${labelW + 8}" y="14">${esc(value)}</text>
</g>
</svg>`;
}

export function staticPage(options: {
  title: string;
  path: string;
  description: string;
  body: string;
  chrome?: PageChrome;
}): string {
  return page(options);
}

export const CENSUS_BUILD = { CENSUS_VERSION, METHODOLOGY_VERSION };

export function changesPage(data: {
  chrome?: PageChrome;
  changes: Array<{
    apex: string;
    check_id: string;
    from_status: string;
    to_status: string;
    confirmed_at: string;
    category: string;
  }>;
  adoption: Array<{ run_id: number; metric: string; value: number; denominator: number }>;
}): string {
  const CHECK_WORDS: Record<string, string> = {
    D1: "server card",
    D2: "DNS discovery",
    D3: "conventional endpoint",
    D4: "RFC 9728 metadata",
    D5: "handshake",
    D6: "tool listing",
    Q1: "tool surface quality",
    F1: "text fallbacks",
    F2: "declared crawler posture",
  };

  const body = `
<h1>What changed</h1>
<p class="lede">A change appears here only after it has persisted across two consecutive complete
runs. During the pilot a domain answered us and then refused an hour later, purely from bot
mitigation. At these base rates that kind of flapping produces more apparent change than real
adoption does, so a raw feed would be mostly false. The cost is that we are about a day behind
reality, which is the better trade.</p>

${
  data.changes.length === 0
    ? `<div class="card"><p>Nothing confirmed yet. The first run is a baseline, not a set of
       changes, and publishing it as changes would announce the entire census as news.</p></div>`
    : `<div class="scroll"><table>
<thead><tr><th>Domain</th><th>What</th><th>Change</th><th>Confirmed</th></tr></thead>
<tbody>${data.changes
        .map(
          (c) => `<tr>
<td><a href="${esc(censusUrl(`/d/${c.apex}`))}">${esc(c.apex)}</a></td>
<td>${esc(CHECK_WORDS[c.check_id] ?? c.check_id)}</td>
<td>${
            c.to_status === "pass"
              ? '<span class="pill pass">started</span>'
              : '<span class="pill fail">stopped</span>'
          }</td>
<td class="note">${esc(c.confirmed_at.slice(0, 10))}</td>
</tr>`,
        )
        .join("")}</tbody></table></div>`
}

<h2>Adoption over time</h2>
${
  data.adoption.length === 0
    ? '<p class="note">Needs at least two runs over the whole population.</p>'
    : `<figure>${barChart(
        data.adoption.map((a) => ({
          label: `run ${a.run_id} ${a.metric.replace("candidate:", "").replace("_pass", "")}`,
          value: a.denominator === 0 ? 0 : Math.round((a.value / a.denominator) * 1000) / 10,
        })),
        { unit: "%" },
      )}<figcaption>Share of assessed Universe&nbsp;R domains, full-population runs only. The
nightly watchlist is excluded: it is every domain that has ever shown a signal, so its share of
anything is close to meaningless. <code>D1</code> is publishing a server card, <code>D5</code> a
confirmed handshake. A check appears only from the run that first measured it.</figcaption></figure>`
}
`;

  return page({
    title: "What changed",
    description: "Confirmed changes in MCP adoption, debounced across two consecutive runs.",
    path: "/changes",
    ...(data.chrome === undefined ? {} : { chrome: data.chrome }),
    body,
  });
}
