import { METHODOLOGY_VERSION } from "@mcp-census/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runCheck } from "./check.js";
import { scheduled } from "./crawl.js";
import type { Env } from "./env.js";
import { headline, leaderboardCount } from "./queries.js";
import { route } from "./router.js";

/**
 * An opted-out domain is not shown and not planned. Run against real SQLite with
 * the repository's own schema, because the property under test is what the SQL
 * matches: a fake that returned canned rows would agree with any condition.
 *
 * The Worker has no Node types, so the two built-ins are reached through
 * `process` with only the members used here declared.
 */
interface Statement {
  all(...args: unknown[]): unknown[];
  get(...args: unknown[]): unknown;
  run(...args: unknown[]): unknown;
}
interface Database {
  exec(sql: string): void;
  prepare(sql: string): Statement;
}
const { process: node } = globalThis as unknown as {
  process: { getBuiltinModule(id: string): unknown };
};
const { DatabaseSync } = node.getBuiltinModule("node:sqlite") as {
  DatabaseSync: new (path: string) => Database;
};
const { readFileSync } = node.getBuiltinModule("node:fs") as {
  readFileSync(path: URL, encoding: "utf8"): string;
};
const { url: here } = import.meta as unknown as { url: string };
const SCHEMA = readFileSync(new URL("../schema/0001_init.sql", here), "utf8");

/** Hidden: a stamped row, the entry itself (stored in another case), a subdomain. */
const HIDDEN = ["stamped.com", "out.com", "a.out.com"];
/** Visible: a suffix without the dot, and a name `_` would match under LIKE. */
const VISIBLE = ["notout.com", "myxsite.com", "plain.com"];
const ALL = [...HIDDEN, ...VISIBLE];

function setup() {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  db.exec(SCHEMA);
  db.exec(`INSERT INTO runs (id, started_at, finished_at, methodology_version, candidates_version,
                             domains_planned, domains_completed, status)
           VALUES (1, '2026-01-04', '2026-01-04', '0.5.0', 'c', 6, 6, 'complete')`);
  ALL.forEach((apex, i) => {
    const optedOutAt = apex === "stamped.com" ? "2026-01-05" : null;
    db.prepare(
      `INSERT INTO domains (apex, universe, first_seen, opted_out_at) VALUES (?, 'R', 'x', ?)`,
    ).run(apex, optedOutAt);
    db.prepare(
      `INSERT INTO scans (id, run_id, apex, started_at, assessed, score, band)
       VALUES (?, 1, ?, 'x', 1, 85, 'Discoverable')`,
    ).run(i + 1, apex);
    db.prepare(
      `INSERT INTO check_results (scan_id, check_id, status) VALUES (?, 'D1', 'pass')`,
    ).run(i + 1);
    db.prepare(
      `INSERT INTO status_changes (apex, check_id, from_status, to_status, first_seen_run,
                                   confirmed_run, confirmed_at, category)
       VALUES (?, 'D1', 'fail', 'pass', 1, 1, '2026-01-04', 'discovery')`,
    ).run(apex);
  });
  for (const entry of ["Out.com", "my_site.com"]) {
    db.prepare(`INSERT INTO optouts (apex, requested_at) VALUES (?, 'x')`).run(entry);
  }

  const statement = (sql: string, args: unknown[] = []) => ({
    bind: (...next: unknown[]) => statement(sql, next),
    first: async () => db.prepare(sql).get(...args) ?? null,
    all: async () => ({ results: db.prepare(sql).all(...args) }),
    run: async () => {
      const r = db.prepare(sql).run(...args) as { lastInsertRowid: number; changes: number };
      return { meta: { last_row_id: Number(r.lastInsertRowid), changes: Number(r.changes) } };
    },
  });
  const kv = new Map<string, string>();
  const queued: string[] = [];
  const env = {
    DB: {
      prepare: (sql: string) => statement(sql),
      batch: async (list: Array<{ all(): Promise<unknown> }>) =>
        Promise.all(list.map((s) => s.all())),
    },
    SCAN_CACHE: {
      get: async (key: string, type?: string) => {
        const raw = kv.get(key);
        return raw === undefined ? null : type === "json" ? JSON.parse(raw) : raw;
      },
      put: async (key: string, value: string) => void kv.set(key, value),
    },
    CRAWL_QUEUE: {
      sendBatch: async (messages: Array<{ body: { apex: string } }>) =>
        void queued.push(...messages.map((m) => m.body.apex)),
    },
  } as unknown as Env;
  return { env, db, kv, queued };
}

const get = (env: Env, path: string) =>
  route(new Request(`https://www.radixia.ai/census${path}`), env);

describe("opted-out domains", () => {
  const fetched: string[] = [];
  beforeEach(() => {
    fetched.length = 0;
    vi.stubGlobal("fetch", async (input: unknown) => {
      fetched.push(String(input));
      return new Response("", { status: 404 });
    });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each(HIDDEN)("%s has no page and its badge says not measured", async (apex) => {
    const { env } = setup();
    expect((await get(env, `/d/${apex}`)).status).toBe(404);
    const badge = await (await get(env, `/badge/${apex}.svg`)).text();
    expect(badge).toContain("not measured");
    expect(badge).not.toContain("85/100");
  });

  it.each(VISIBLE)("%s is not caught by somebody else's opt-out", async (apex) => {
    const { env } = setup();
    expect((await get(env, `/d/${apex}`)).status).toBe(200);
    expect(await (await get(env, `/badge/${apex}.svg`)).text()).toContain("85/100");
    expect((await runCheck(env, apex)).score).toBe(85);
  });

  it.each(["/results", "/changes"])("are absent from %s", async (path) => {
    const { env } = setup();
    const html = await (await get(env, path)).text();
    for (const apex of HIDDEN) expect(html).not.toContain(`/d/${apex}"`);
    for (const apex of VISIBLE) expect(html).toContain(`/d/${apex}"`);
  });

  it("leave the results count, and leave the headline alone", async () => {
    const { env, db } = setup();
    expect(await leaderboardCount(env, 1, {})).toBe(VISIBLE.length);
    expect((await headline(env, 1)).assessed).toBe(ALL.length);
    expect(db.prepare("SELECT COUNT(*) AS n FROM scans").get()).toEqual({ n: ALL.length });
  });

  // `new.out.com` was never measured: only the opt-out entry knows about it.
  it.each([...HIDDEN, "new.out.com"])(
    "/check gives %s no score and sends it no request",
    async (apex) => {
      const { env, kv } = setup();
      // A quick check cached before the opt-out arrived must not outlive it.
      kv.set(
        `check:${METHODOLOGY_VERSION}:${apex}`,
        JSON.stringify({ apex, score: 85, band: "Discoverable", assessed: true, checks: [] }),
      );
      const outcome = await runCheck(env, apex);
      expect(outcome.score).toBeNull();
      expect(outcome.checks).toEqual([]);
      expect(outcome.unassessedReason).toBe("opted_out");

      kv.clear();
      const html = await (await get(env, `/check?domain=${apex}`)).text();
      expect(html).toContain("not assessable");
      expect(fetched).toEqual([]);
    },
  );

  it.each([
    ["full", "2026-01-11T03:00:00Z"],
    ["watchlist", "2026-01-12T03:00:00Z"],
  ])("are not in the %s crawl plan", async (_name, when) => {
    const { env, db, queued } = setup();
    await scheduled({ scheduledTime: Date.parse(when) } as ScheduledController, env);
    expect([...queued].sort()).toEqual([...VISIBLE].sort());
    expect(db.prepare("SELECT domains_planned AS n FROM runs WHERE id = 2").get()).toEqual({
      n: VISIBLE.length,
    });
  });
});
