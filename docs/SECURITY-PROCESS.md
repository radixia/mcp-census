# Security process

The checks that keep the Worker's fixes from regressing, and the habits that
cover what a check cannot. Written after the 2026-11 pentest and the D1
overload it found (see `apps/worker/src/edge.ts`). The site's equivalent, with
the Cloudflare-side checklist, is `docs/security.md` in `radixia/website`.

## What runs automatically

| Check | Where | Catches |
|---|---|---|
| Lint, build, typecheck, tests, theme check | `ci.yml` | Probe logic that no longer compiles, a cache-key or route regression the Worker tests cover |
| `pnpm audit --prod --audit-level high` | `ci.yml`, blocking | A high or critical advisory in what ships (Worker and CLI runtime dependencies) |
| `pnpm audit --audit-level high` | `ci.yml`, report only | The same for dev tooling. Non-blocking because it failed when added: 13 high advisories, all under wrangler/miniflare (undici, sharp) and vitest/vite (vite, nanoid, source-map-js). Make it blocking once Dependabot has moved those forward |
| Dependabot, weekly, minor+patch grouped, 7-day cooldown | `.github/dependabot.yml` | The update that clears an advisory, for npm (pnpm) and for the actions |
| gitleaks over the full history | `security.yml` | A credential committed, even one deleted later. Clean when added |
| Semgrep (`p/typescript`, `p/javascript`, `p/owasp-top-ten`) | `security.yml` | Injection, unsafe sinks and similar in the Worker, core and scripts |
| zizmor | `security.yml` | A workflow with broad permissions, a persisted token, template injection, an unpinned third-party action (policy in `.github/zizmor.yml`) |

Open owner decision: Semgrep's pnpm rules recommend `blockExoticSubdeps`,
`minimumReleaseAge` and `trustPolicy: no-downgrade` in `pnpm-workspace.yaml`.
They are excluded from the scan, not dismissed: each changes how dependencies
resolve for everyone, so turning them on is a deliberate change with its own
pull request.

## CI can switch itself off

GitHub disables a workflow with a `schedule:` trigger after 60 days without
repository activity, and the whole workflow stops, pull request runs included.
`ci.yml` has a weekly cron, and that is how it ended up `disabled_inactivity`:
pull requests then show no checks at all, which reads like nothing to report.

- Notice it: `gh workflow list --all` shows the state, the Actions tab shows a
  banner, and if CI is a **required** check on `main` a pull request cannot
  merge without it instead of passing by absence.
- Fix it (owner): the workflow page's *Enable workflow*, or
  `gh workflow enable CI`. That only resets the clock. The durable fix is to
  drop the cron: Dependabot now covers the "a dependency broke us" case it was
  there for. `security.yml` has no schedule.

## Before releasing a dynamic route

Any new route that reads D1, KV or R2 on a GET gets a cache key in
`apps/worker/src/edge.ts`, a test that a random query string maps to the same
key, and a capped load test before it is announced:

```bash
k6 run -e BASE_URL=https://<preview>.workers.dev apps/worker/scripts/load.k6.js
```

Only against a preview or staging URL, only in a window agreed with the owner.
Read the header of `load.k6.js` first: a preview deployed from this
`wrangler.jsonc` reads the **production** D1 and R2 (`"remote": true`), so the
test loads production data stores whatever URL it hits. The script refuses
`radixia.ai`, and its rate ceiling is hard-coded. It fails (non-zero exit) if
more than 1% of requests error or p95 latency passes 1.5 s. Never in CI.

To check the script without sending traffic:
`docker run --rm --network none -v "$PWD/apps/worker/scripts:/s" grafana/k6:1.4.2 inspect -e BASE_URL=https://example.invalid /s/load.k6.js`.

## Owner actions that are not code

- **Alerting:** a Workers error-rate notification for the census Worker, and
  D1 usage alerts. The overload was found by a load test, not by an alert.
- **Spend caps:** a usage alert on the account, so a cache regression shows up
  as a bill before it shows up as an outage.
