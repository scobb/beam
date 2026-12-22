# Beam runbook

For the owner. Beam is in maintenance mode: it stays online, signups and billing stay open, faults get fixed, and nothing new is built. Aim for about 30 minutes a month.

You can hand any step here to Claude Code. Run commands from an up-to-date `main` with your own Cloudflare login (`npx wrangler login`). This repo is public, so never write secrets, private addresses or customer details here.

## Act at once
Only these can't wait for the monthly check:
- **Lost visits:** dashboards stop filling, or customers' sites get errors from Beam.
- **Billing faults:** someone is charged wrongly, or pays and doesn't get Pro.
- **Security:** a leaked key, or someone seeing another customer's data.
- **Outage:** https://beam-privacy.com/health doesn't answer `{"status":"ok"}`.

First check https://www.cloudflarestatus.com. If Cloudflare is down, wait. If it began just after a deploy, roll back.

## What each alert means

| Alert | What it means | What to do |
|---|---|---|
| Sentry: a new error | Something failed for a visitor or customer | One event, never repeated: leave it for the monthly check. Many events, or any from `/api/collect`, billing or login: act now |
| Sentry: database overloaded | Too many heavy page views at once, usually crawlers on public dashboards | A short burst clears itself. If it lasts an hour, look for a traffic spike in Cloudflare |
| Sentry: cron monitor `beam-daily-jobs` missed, late or timed out | The 09:00 UTC daily job didn't start or finish, so that day's traffic alerts, visit check and any backup didn't happen | Within a day or two. Check that the last deploy shipped and that Cloudflare is up. If tomorrow's run is fine, that's the end of it |
| Sentry: `beam-daily-jobs` failed, with an error that starts with a job's name | That one job failed; the others still ran. The names are `expired-salts`, `traffic-alerts`, `collection-health` and `backup` | One failure: wait for tomorrow's run. Twice in a row: ask Claude to fix it. `expired-salts` matters most, because the privacy policy promises that deletion |
| Sentry: an error starting `backup:` | The weekly backup wasn't saved. It tries again every day and alerts until one works. Older copies are still there | Within the week. "Old backups are not being deleted" is a privacy promise at risk: put the expiry rule back (see Backups) |
| Sentry: "Beam is recording **far fewer visits** than normal" | Visits may be getting lost. It can name one browser. A new alert comes for each further week it lasts | **Act now.** Open the details. If `activeSitesLastWeek` also fell, a customer may simply have left. If not, look at what was deployed around the start date and roll back. A slow loss of about half can take two weeks to show. Expect up to one false alarm a year |
| GitHub issue: "CI is failing on main" | A merge didn't pass, so it may not be live. The issue says whether it was deployed, and closes itself once `main` passes | See "Did a deploy ship?" |
| GitHub: security alert on a package | A part Beam uses has a known flaw | Monthly. At once if it is "critical" and in `dependencies` (not `devDependencies`) in `package.json` |
| Stripe: webhook failing | Beam isn't hearing about payments | Act now: plans won't update. Fix the cause, then resend the missed events from the Stripe dashboard |
| Cloudflare: usage or billing notice | Costs or limits are moving | Check D1 "rows read" first; it has been the main cost |

The daily monitor appears in Sentry at the first 09:00 UTC run after it ships; until then, a missed run raises no alert. Emails about a new signup or first site are information, not alerts.

## Did a deploy ship?
Every merge to `main` deploys. A green pull request doesn't prove it went live.
1. On GitHub, open Actions and the latest **CI** run on `main`. **Deploy to Cloudflare Workers** and **Production smoke (read-only)** must both be green.
2. If only "Upload source maps to Sentry" failed, the new code is live but untested: run `npm run smoke:prod`.
3. If "Check that production has every migration" failed, nothing was deployed. `AGENTS.md` (Deploying) says what to do; hand it to Claude.
4. If the "Deploy" step failed, the old version is usually still running. Fix the cause and re-run the job.
5. To see what is live: `npx wrangler deployments list --name beam`.

## Roll back a bad release
1. `npx wrangler rollback --config wrangler-noroutesdeploy.toml` puts back the previous version within moments.
2. Check with `npm run smoke:prod`.
3. Revert the change on GitHub too, or the next merge brings it back.

This doesn't undo database changes. If the release had a migration, ask Claude to check that the old code works with the new database first.

## Restore data
Restoring replaces data, so first write down what is wrong and when it began. If you can, try the steps on staging.

**A. Data was damaged or deleted in the last 30 days.** Use Cloudflare's own history. It can go back to any minute, but **everything recorded after that minute is lost**.
1. `npx wrangler d1 time-travel info beam-db --timestamp=2027-01-31T09:00:00Z` (your time, in UTC)
2. `npx wrangler d1 time-travel restore beam-db --timestamp=2027-01-31T09:00:00Z`
3. Keep the "bookmark" it prints. It undoes the restore.

**B. The database is gone, or A doesn't work.** Use a weekly backup. You lose what came after it.
1. In Cloudflare, open R2, then `beam-backups`, and note the newest file name.
2. `npx wrangler r2 object get beam-backups/FILE.sql.gz --file restore.sql.gz`, then `gunzip restore.sql.gz`
3. `npx wrangler d1 create beam-db-restored`, and note the new ID.
4. `npx wrangler d1 execute beam-db-restored --remote --file restore.sql`
5. Check it: `npx wrangler d1 execute beam-db-restored --remote --command "SELECT (SELECT COUNT(*) FROM users) AS users, (SELECT COUNT(*) FROM sites) AS sites, (SELECT MAX(timestamp) FROM pageviews) AS newest"`
6. Replace the old database ID everywhere `git grep -l OLD_ID` finds it, and `beam-db` with `beam-db-restored` on the `database_name` lines beside it. Merge, and check that the deploy shipped.
7. Delete `restore.sql` from your computer. It holds personal data.

**After either one:** repeat any account or site deletions made since that point, because the restore brings them back. Then compare paying customers with Stripe.

## Backups
Every Monday, as the last part of the 09:00 UTC daily job, Beam copies the database to the private Cloudflare bucket `beam-backups`. If that fails, it tries again each day. The bucket deletes copies after 28 days. **Don't raise that:** the privacy policy says deleted data leaves backups within 30 days. Don't keep copies elsewhere.

**Run a backup now:** in the Cloudflare dashboard, open the `beam` Worker, Settings, Triggers, and add the cron trigger `7-59/10 * * * *`, exactly. A new file should appear in the bucket within about 25 minutes. Then delete that trigger and leave `0 9 * * *` alone. (It makes at most one backup an hour, and the next deploy removes it anyway.)

**First-time setup, before the backup code is merged.** Deploys fail while the bucket doesn't exist; the old version stays live.
1. `npx wrangler r2 bucket create beam-backups`
2. `npx wrangler r2 bucket lifecycle add beam-backups expire-backups --expire-days 28 --force`
3. `npx wrangler r2 bucket lifecycle list beam-backups` must show the 28-day rule, and `npx wrangler r2 bucket dev-url get beam-backups` must say public access is disabled.
4. After the merge, check that it shipped, then run a backup now.

## Where things live

| What | Where |
|---|---|
| Website, database, backups, domains | Cloudflare. Workers `beam`, `beam-staging`; backup bucket `beam-backups`; databases `beam-db`, `beam-db-staging` |
| Code and deploys | GitHub, `scobb/beam` |
| Payments | Stripe |
| Errors | Sentry |
| Outgoing email | Resend, sent from `keylightdigital.dev` |
| Support inbox | support@beam-privacy.com, read by the owner |
| WordPress plugin, npm package `@keylightdigital/beam` | Outside this repo. The npm package doesn't work; don't recommend it |

**Domains:** `beam-privacy.com` is the product. `keylightdigital.dev` sends Beam's email and forwards the old address, so Beam needs both.

**Keys, by name only.** Cloudflare Worker secrets: `BEAM_JWT_SECRET` (changing it signs everyone out), `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, `RESEND_API_KEY`, `SENTRY_DSN`, `OWNER_EMAILS`, `INDEXNOW_KEY`. GitHub Actions secrets: `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`, `SENTRY_AUTH_TOKEN`. If one leaks, make a new one at the service, replace it here, then revoke the old one.

## What expires

| When | What | What to do |
|---|---|---|
| 2027-02-11 | `keylightdigital.dev` | Should renew by itself at Cloudflare. Check the payment card in January |
| End of March 2027 | Support for wrangler 3, the deploy tool | **To do in March 2027:** move to wrangler 4. After that, add `--remote` to `r2 object get` in restore B |
| 2027-04-04 | `beam-privacy.com` | Should renew by itself. Check in March |
| End of April 2027 | Security fixes for hono 4, the web framework | **To do in March 2027:** move to hono 5 |
| Check in the dashboard | The Cloudflare token stored in GitHub | Cloudflare: My Profile, API Tokens. An expired one stops deploys |
| Check in the dashboard | The Sentry token stored in GitHub | Sentry: Settings, Auth Tokens. An expired one turns deploys red after the new code is live |

## Monthly, about 30 minutes
1. Read open Sentry issues and GitHub issues.
2. Answer support email. Account deletion is done by hand, and the policy allows 30 days.
3. Apply security updates: ask Claude for one pull request, merge it, and check that it shipped.
4. In R2, `beam-backups` should hold four or five files, the newest under 8 days old and none older than 29 days.
5. Glance at Stripe (failed payments, disputes) and at Cloudflare costs.
6. Look at "What expires" for the next 60 days.

Twice a year, practise restore B up to step 5, then delete the practice database and the file.

## Shelved, and where to find it
- **Older unfinished features** (account data export, over-limit notices, activation emails and more): branch `ralph/beam`. Don't delete it.
- **Signup reminder email:** in the early commits of pull request #48. Only its clearer screens were merged.
- **Counting page changes without a reload:** unfinished; look for an open draft pull request.
- **Weekly summary emails:** built, but switched off and no longer offered. `AGENTS.md` (Self-Monitoring) says what to change to bring them back.
- **Blocking bots:** they are counted, not blocked, until `COLLECT_BOT_FILTER` is `enforce`.
- **Not started:** an AI setup button, AI connection and better API keys, a launch, directory listings.
