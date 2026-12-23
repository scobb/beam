# Beam — Agent Guide

Instructions for coding agents working in this repo. `CLAUDE.md` only imports this file, so edit this one.

Keep it to things that are specific to Beam and not obvious from the code. When something here stops being true, fix it in the same PR.

## Before You Call It Done

```bash
npm run typecheck     # must be zero errors
npm run test          # unit tests
npm run test:smoke    # Playwright against a local server, desktop and mobile
```

- PR checks run all three, with desktop and mobile smoke as separate jobs. A failed smoke job attaches its screenshots, traces and report to the run. Run the suite locally before you push anyway; it is quicker to debug there.
- Match the testing to the code you touch, not to the size of the change. A one-line "diagnostic" edit to a hot path needs the same checks as a feature.
- See a new test fail before you trust it. Page-load guards here once passed on their first run and proved nothing until the code was broken on purpose.
- A page that returns 200 with the right button on it can still do nothing when clicked. Exercise the behavior.
- Several sessions may share this checkout. Do branch work in its own git worktree, and leave other sessions' branches and uncommitted files alone.

## Deploying

**Merging to `main` deploys production.** CI (`.github/workflows/ci.yml`) runs typecheck and unit tests, checks that production has every migration, deploys to Cloudflare Workers, uploads source maps to Sentry, then runs the read-only production smoke tests. `main` has no branch protection, so GitHub will not stop a merge with failing checks: look before you merge.

- **Do not merge a PR or change production without the owner's go-ahead.** That covers `npm run deploy`, `deploy:raw`, `deploy:ping` and any wrangler command that writes to production: deploys, secrets, and remote D1 or KV writes.
- **CI does not apply D1 migrations, and will not deploy without them.** `scripts/check-migrations.ts` stops the deploy if production has not recorded a file in `migrations/`, or if it cannot find out (it needs Account > D1 > Read on `CLOUDFLARE_API_TOKEN`). It compares whole filenames, because numbers are not unique; never rename a migration. A PR that adds one gets a warning. Make the migration work with the code already in production, try it on staging, and with the owner's go-ahead apply it before merging: `npx wrangler d1 migrations apply DB --remote`.
- Never rename `0017_add_activation_email_sent_at.sql` or `0018_add_hide_beam_badge.sql`, despite the duplicate numbers: production recorded them under those names in April 2026, and wrangler tracks migrations by filename. No code uses their columns.
- **A green PR does not mean it shipped.** The deploy job can fail after the PR checks pass; four merges once went undeployed this way. A failed run on `main` now opens or updates one issue, "CI is failing on main", which closes itself after the next run that passes. After merging, confirm that both `Deploy to Cloudflare Workers` and `Production smoke (read-only)` passed on `main`. If the deploy job is red, check which step failed. If only `Upload source maps to Sentry` failed, the new code is live but the smoke job was skipped, so run `npm run smoke:prod`. If `Deploy` failed, a passing `smoke:prod` proves nothing: it may be testing the old version.
- CI does not notify search engines. Run `npm run ping` after a production deploy (see Sitemap Ping).
- `npm run deploy` is the manual route, for when CI cannot deploy. It only typechecks, applies **all** pending migrations to production and deploys your current checkout. Use a clean, up-to-date `main`, run the checks under Before You Call It Done first, and `npm run smoke:prod` and `npm run ping` after.

**If the migration check blocks a deploy** (every step here needs the owner's go-ahead):

- **It cannot check** (expired token, missing permission, D1 outage): fix the token or wait, then re-run the failed job. If it cannot wait, confirm that production has every file in `migrations/` with `npx wrangler d1 migrations list DB --remote`, using your own Cloudflare login, or in the dashboard's D1 console. If D1 itself is down, find the last commit on `main` whose check passed in CI: if `git diff --stat <commit> HEAD -- migrations` prints nothing, production already has everything. Then deploy from a clean, up-to-date `main`, which skips the check and applies nothing: `npx wrangler deploy --config wrangler-noroutesdeploy.toml --outdir dist --upload-source-maps --var "SENTRY_RELEASE:$(git rev-parse HEAD)"`. If you cannot confirm the schema, do not deploy. Run `npm run smoke:prod` after. Do not use `npm run deploy` here: it applies every pending migration.
- **The pending migration is unwanted:** revert it on `main`, together with the code that needs it. If production already has it, reverting the file does not undo the schema change; write a new migration for that.

**If a bad release is live:** `npx wrangler rollback --config wrangler-noroutesdeploy.toml` puts back the previous version without waiting for CI. It does not undo migrations, so check that the older code works with the current schema. Then revert the change on `main`, or the next merge deploys it again.

## Staging

`npm run deploy:staging` deploys your checkout to the `beam-staging` Worker, which has its own D1 (`beam-db-staging`) and KV. `npm run smoke:staging` then runs the full smoke suite against it, desktop and mobile. Try risky changes and new migrations there before merging, because merging to `main` deploys production.

- First-time setup: put `BEAM_STAGING_URL=https://beam-staging.<account subdomain>.workers.dev` in `.env`. The address is not in this public repo on purpose, so keep it out of commits and PRs.
- Config is `wrangler.staging.toml`. `scripts/staging-target.ts` refuses to deploy or test if it names production's D1 or KV, another Worker, routes or cron triggers. Always pass `--config wrangler.staging.toml` to any manual wrangler command for staging; without it wrangler targets production.
- Secrets, set with `npx wrangler secret put <NAME> --config wrangler.staging.toml`:
  - `BEAM_JWT_SECRET`: required, random, different from production's.
  - `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`: optional, for testing checkout. **TEST mode only** (`sk_test_` / `rk_test_`, and the signing secret of a test-mode webhook). Never put a live key on staging.
  - Never set `RESEND_API_KEY` (it would email real people) or `SENTRY_DSN` (it would raise production alerts). The deploy refuses any other secret or var except `COLLECT_BOT_FILTER`, `STRIPE_LAUNCH_PROMOTION_CODE_ID` and the test-mode price ids `STRIPE_PRO_MONTHLY_PRICE_ID` / `STRIPE_PRO_ANNUAL_PRICE_ID`, which go under `[vars]`.
- Test data only. Signup is open, and the owner pages are visible to the smoke tests' owner account, whose password is in this repo.
- Every response carries `X-Robots-Tag: noindex, nofollow` when `ENVIRONMENT` is `staging`. Signups are limited to 200 per IP per hour (`SIGNUP_LIMIT_PER_HOUR`) instead of production's 10, because one smoke run creates about 40 accounts.
- There is one staging environment and it holds whatever was deployed last. If a branch's migration was applied there but never merged, rebuild the database from `main`'s migrations.

## Production Smoke Tests (post-deploy)

- `test/smoke/prod.spec.ts` runs against https://beam-privacy.com after every deploy (CI job `smoke-prod`), or by hand with `npm run smoke:prod`. Use it instead of clicking through production in a browser.
- Everything in it must be read-only: no signup, login or form submits, and nothing that writes to D1. Its `beforeEach` blocks `/js/beam.js` and collect POSTs so runs add nothing to Beam's own analytics; keep that in place.
- Use browser requests (`page.goto`, in-page `fetch`) only: the WAF challenges HTTP/1.x clients, so Playwright's Node-side `request` fixture fails against production.
- Keep `/public/` loads to one unfiltered view: headless browsers are refused filtered public dashboards, and `/public/` is rate-limited per IP.
- Local `npm run test:smoke` skips this file (`testIgnore` in `playwright.config.ts`).

## Analytics Dashboards

`/public/:siteId` (`src/routes/public.ts`) and `/dashboard/sites/:id/analytics` (`src/routes/dashboard.ts`) each run one large `DB.batch([...])`. They are the most expensive and most fragile code in the repo.

- **Batch results are read by position** (`batchRes[11]`). Adding or removing a statement shifts every later index and nothing throws: country names just appear under "Browsers". `src/routes/api.ts` does the same.
- Test index changes with uneven data. Give each country, browser and device its own visitor count; if every seeded row looks alike a shift is invisible, and ties sort arbitrarily.
- `src/routes/public.ts` renders two pages from separate templates: the public dashboard and the `/embed/:siteId` widget. A script added to the wrong one fails silently.
- Wrap new dashboard SQL in `taggedSql(sql, 'public' | 'app')`. Without the tag, D1 Insights merges identical statements from both dashboards.
- Count visitors with the shared SQL in `src/lib/visitorKey.ts`; do not write another visitor expression.
- Crawlers and bursts on `/public/` have used up D1 capacity before. Keep `src/lib/publicDashboardGuard.ts` and `src/lib/d1Overload.ts` in the path of any new public analytics view.

## Bot Filter on /api/collect

`src/lib/collectBotFilter.ts` records hits from known crawlers and headless browsers in the Analytics Engine dataset `beam_collect_bots` (staging: `beam_collect_bots_staging`). It is report-only until `COLLECT_BOT_FILTER = "enforce"` is set under `[vars]`.

- Drop only named crawlers, never a general pattern like `bot`: phones are sold as "M BOT" and "Spider 8". Check any new name against a large list of real device User-Agents, such as the fixtures in matomo-org/device-detector.
- `/privacy` lists what each record holds. Change both together.
- With `enforce` on, Playwright's default headless browser is not counted, so any check that posts a real hit needs an ordinary User-Agent.

## Self-Monitoring

- The daily cron (`src/scheduled.ts`) reports to one Sentry cron monitor, `beam-daily-jobs`, which the code creates and keeps up to date (`src/lib/jobMonitor.ts`). Add a job to the `jobs` list in `handleScheduled` as `[name, run]` and let it throw on failure; the alert follows. A job is given up on after 2 minutes, or the number of minutes in an optional third element. All limits together must stay under 14 minutes, because Cloudflare ends the run at 15. Give every `fetch` a timeout. A second cron trigger would need its own monitor, and Cloudflare fires only one of two triggers that share a minute.
- `src/lib/collectionHealth.ts` alerts when recorded visits fall far below normal. After changing a threshold, run `PRINT_RATES=1 npx tsx --test test/collection-health.test.ts` and weigh false alarms against detection. `scripts/test-visits-alert.sh` sends a real alert to Sentry from a throwaway local database.
- Never log customer names, addresses or domains in a scheduled job: console output is attached to Sentry events.
- The last job, `src/lib/backup.ts`, saves the database to the R2 bucket `beam-backups`: on Mondays, or daily after a failed Monday until it works. Its 5-minute limit and the other jobs' 2 minutes each must total under 14. D1 refuses statements over 100,000 bytes, so give every text a user can store a length limit. It shares 128 MB with live requests, so keep it streaming. New tables are included automatically. Only production has the bucket; never bind it on staging. Setup and restore: `docs/runbook.md`.
- Weekly digests are switched off (`DIGEST_MODE` and `DIGEST_PREVIEW_TO` unset). To bring them back, change the public copy, `/privacy` and `test/trust-copy.test.ts` in the same PR.

## D1 and KV Cost

D1 bills **rows read**, not queries. `COGS-REPORT.md`, `cost-ceiling.md` and `docs/cogs-analysis.md` estimate from query counts and are wrong by orders of magnitude; use D1 Insights for real figures.

- `WHERE site_id = ?` with no time bound reads a site's whole history on every call. Use `LIMIT 1` to test existence, and `MIN(col)` for extremes: `MIN(fn(col))` cannot use the index.
- D1 has a hard cap of 10 GB per database, and Beam has no retention policy, so rows only leave when a site is deleted.
- By list price one KV write costs about as much as 5,000 D1 row reads. Add a KV write to cut D1 reads only when it clearly saves more than that; otherwise defer the work or skip it.

## Local Development

- Use `npm run dev`, not plain `npx wrangler dev`. Pages load `beam.js` from `PUBLIC_BASE_URL`, which defaults to production, so a server started without it sends your page views to Beam's real analytics. `npm run dev` and the smoke suite both set it to localhost.
- The smoke suite reuses whatever is listening on port 8787 and otherwise starts its own server there. With several worktrees, that may be another session's code: check the server is yours, or wait for the port.
- The `routes` block in `wrangler.toml` makes `wrangler dev` rewrite request URLs to `beam.keylightdigital.dev`. The legacy-domain redirect in `src/index.ts` therefore skips `http://` requests; keep that check.
- Local KV persists in `.wrangler/state/v3/kv/`, and expired entries come back as active after a restart. If rate-limit behavior looks wrong locally, stop the server and delete the expired blobs there. (Signup allows 10 per IP per hour and skips localhost.)
- A new worktree has no `.env`. For staging, set `BEAM_STAGING_URL` in the shell; do not copy the file.
- UX audit tests: `npx playwright test test/smoke/ux-audit.spec.ts --project=desktop`.

## Key Files

| File | Purpose |
|------|---------|
| `src/index.ts` | Main router: sitemap, robots.txt, IndexNow key route |
| `src/types.ts` | `Env` interface (add new wrangler secrets here) |
| `src/routes/` | Pages and API, one module per area |
| `src/lib/` | Shared logic; look here before writing a helper |
| `src/middleware/attribution.ts` | First-touch attribution capture (`beam_first_touch` cookie) |
| `src/lib/pricing.ts` | Pro prices |
| `wrangler.toml` | Names the **production** Worker, D1 and KV. Used by `npm run dev`, and by any wrangler command without `--config` |
| `wrangler-noroutesdeploy.toml` | Production deploys (CI and `deploy.sh`) |
| `wrangler.staging.toml` | Staging config |
| `docs/runbook.md` | For the owner: alerts, rollback, restore, what expires. Keep it to one page |
| `migrations/` | D1 SQL migrations |
| `ping-sitemap.sh` | Post-deploy search engine ping |

## Adding Public Pages

Every new indexable page needs all of these in the same PR:

1. The route, with canonical and OG metadata.
2. `src/index.ts`: the `/sitemap.xml` paths and meta.
3. `ping-sitemap.sh`: the `URLS_JSON` list.
4. Links from existing crawlable pages (minimums below), so it is not reachable only through the sitemap.
5. `test/smoke/smoke.spec.ts`: a desktop check of availability and key content, and a 375px check for horizontal overflow.

| Pages | Also update |
|-------|-------------|
| `/for/*` guides | `src/routes/for.ts` (`GUIDES` and hub sections) and the guide links in `src/landing.ts`. Add the route to the smoke tests `integration hub and selected guide pages load` and `integration guides are mobile-safe at 375px`. |
| `/vs/*` comparisons | `src/routes/vs.ts` (alternatives card list and shared comparison footer links), plus at least one link from outside that file, such as `src/landing.ts` or `src/routes/blog.ts`. |
| `/migrate/*` guides | Content and structured data in `src/routes/migrate.ts`, plus links from at least two other modules. Vendor guides need a link from a related `/vs/*` or `/blog/*` page and an explicit "what Beam does not replace" section. |
| Technical trust pages (like `/how-it-works`) | A slug in `src/routes/og.ts`, plus links from `src/landing.ts` and `src/routes/about.ts`. |

**Launch campaign pages** (Product Hunt, Show HN) are for distribution, not search. They live in `src/routes/launch.ts`, stay out of the sitemap and are noindex/nofollow, but still get social metadata and both smoke checks. Build CTA URLs (`ref` + `utm_*`) with the shared helper and mark major links with `data-launch-cta`. If `og:image` points at an `/og/*` slug, add the slug to `src/routes/og.ts` and to `ogPages` in the smoke tests.

## Public Copy

- Plan limits are `Free: 1 site / 50,000 pageviews` and `Pro: unlimited sites / 500,000 pageviews`. Take prices from `src/lib/pricing.ts`. `test/public-pricing-copy.test.ts` crawls the sitemap for stale limits and prices; `/changelog` is exempt because it is historical.
- After a pricing or trust copy fix, also check the live sitemap pages, not just the local test.
- Privacy claims must match what the code does, including what reaches Sentry, Stripe and Resend. "We never store IPs" is true of Beam's analytics only: Sentry receives visitor IPs (the privacy policy says so), and the signup and login rate limits keep them in KV for up to an hour.
- Check claims about competitors against their current site before publishing. We have shipped wrong ones about free plans.

## Structured Data Guardrail

- For JSON-LD blocks, build URLs in variables first (for example with `publicUrl(baseUrl, '/...')`) and then pass those variables into `JSON.stringify(...)`.
- Do not write placeholder-like values such as `"url": "${publicBaseUrl}/"` inside object literals; that ships literal `${...}` text to production and breaks structured data parsing.

## Scanner Coverage Guardrail

- When adding or removing supported analytics vendors, update the full scanner chain in one pass: `src/lib/stackScanner.ts` (`VENDOR_LABELS` + detection markers), `src/lib/migrationAssistant.ts` (`MIGRATION_STEPS`), scanner empty-state copy in `src/routes/tools.ts` and `src/routes/dashboard.ts`, plus `test/tools.test.ts` and `test/migration-assistant.test.ts`.
- Keep snippet-verification fetch/parsing logic in `src/lib/stackScanner.ts` and reuse it from all scanner surfaces (`/tools/stack-scanner`, `/dashboard/sites/:id/migrate`, and `/dashboard/sites/:id/installation-status/snippet-check`) so SSRF guardrails and detection behavior do not drift.

## Acquisition Attribution Guardrail

- Keep first-touch capture in `src/middleware/attribution.ts` as no-overwrite behavior: once `beam_first_touch` is set, later visits should not replace the original source/campaign/landing context.
- `firstTouchAttributionMiddleware` captures only on `GET` requests that advertise `Accept: text/html`; include that header in curl-based production verification or `beam_first_touch` will not be set.
- Signup persistence should flow through `src/lib/attribution.ts` (`buildSignupAttributionColumns`) so internal/test traffic classification logic stays centralized.
- Keep verification-account classification centralized in `src/lib/internalTraffic.ts`; use `isInternalOrTestEmail()` for write-time signup tagging and `buildInternalOrTestEmailSql()` for external-only acquisition queries so filtering stays consistent for historical and new rows.
- Keep activation milestone notifications centralized in `src/lib/activationAlerts.ts`; both first-site-created and first-site-first-activity alerts should reuse `isInternalOrTestEmail()` plus `users.first_touch_is_internal`, and dedupe with write-once `users.first_site_alert_sent_at` / `users.first_activity_alert_sent_at`.
- Keep test-traffic filtering stricter than just `@example.com`: verification inboxes like `@testmail.dev` and explicit alias patterns such as `ralph+...` or `phase...` should not be counted as real external traction in launch reporting unless intentionally overridden.
- Keep launch-offer definitions in `src/lib/launchOffers.ts`; campaign links should pass `offer=<code>`, signup should persist `users.first_touch_offer_code`, and billing checkout should write `users.checkout_offer_code/status/applied_at` for source-vs-offer conversion analysis.
- Preserve the activation linkage in `users.first_site_id` + `users.first_site_created_at` by setting them only when null (first site creation), not on every new site.
- For `/dashboard/acquisition`, treat `users.created_at` as the cohort window, group funnel rows by first-touch source/campaign (`users.first_touch_*`), default to external-only filtering, and expose `include_internal=1` as an explicit debug mode.
- `/dashboard/acquisition` and `/dashboard/launch` cover every Beam user, so they are owner-only: `isOwner()` in `src/lib/owner.ts` checks the `OWNER_EMAILS` secret, and anyone else gets a 404. Put any new cross-user page behind the same check, and render signed-in pages with `dashboardPage()` so the owner links stay hidden from customers.
- For `/dashboard/launch`, build stage metrics from one SQL stage-event CTE (signup, first-site, first pageview/event, checkout started/completed) and apply `buildAcquisitionUserScopeClause(...)` inside each stage branch so external-only behavior matches acquisition views.
- For campaign CTAs that carry paid intent, pass `intent=pro` (and optional `offer=`) through `/signup` or `/login`; successful signup now lands on `/dashboard/setup` while preserving those params, and login keeps direct billing routing (`/dashboard/billing`) for returning users.

## Historical Import Guardrail

- Keep import-source/status enums plus CSV-row parsing, coverage-window logic, and native-vs-imported merge behavior in `src/lib/historicalImports.ts`; downstream importers and analytics surfaces should reuse those helpers instead of re-implementing overlap rules.
- Historical import D1 storage is split between `import_jobs` (status, row counts, coverage, errors) and `imported_daily_traffic` (daily visitors/pageviews keyed by `site_id + source + date`); preserve this split so imports remain diagnosable without raw-event backfills.
- Implement vendor CSV upload handlers as site-scoped dashboard routes (`/dashboard/sites/:id/imports/<vendor>`), validate/parse before writing daily rows, and always persist failed attempts in `import_jobs` so migration UI can show actionable error history.
- For multi-vendor import cards on `/dashboard/sites/:id/migrate`, include an explicit `import_source` query param in redirect flash state so success/failure banners render only on the relevant vendor section.

## Sitemap Ping

`npm run ping` submits every URL in `URLS_JSON` to IndexNow (Bing, Yandex). Expect HTTP 202. Google has no ping endpoint any more: submit the sitemap in [Search Console](https://search.google.com/search-console/sitemaps) when you add pages.

- The IndexNow key is `dde8c8bf4f6edbc168c2e6bab077f439`. It is public by design: the Worker serves it at `https://beam-privacy.com/dde8c8bf4f6edbc168c2e6bab077f439.txt`. It is set as the wrangler secret `INDEXNOW_KEY`, and `ping-sitemap.sh` falls back to the same value when `.env` does not set it.
- The host submitted must be the one serving the key file, or IndexNow answers 403 `UserForbiddedToAccessSite`. The script derives host and sitemap from `PUBLIC_BASE_URL`, with `HOST` and `SITEMAP_URL` as overrides; keep it that way.

## Repo History

Beam was split out of `ralph-bootstrap/beam/` into this repo. The remote branch `ralph/beam` still holds over 100 commits that are not on `main`, some of them wanted, and production's database already has two of its migrations. Do not delete it.
