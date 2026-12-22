# Plan: salted-hash unique visitors

Status: hashes written since 2026-12-05; phase 4 (the read-side switch) takes effect on `VISITOR_ID_FROM`
in `src/lib/visitorKey.ts`. That constant is the only place the date is set. It
must be a UTC day that hasn't started when it deploys. The rest of this document
is the original plan from 2026-12-04.
Blocks: the saasbrowser.com reply on unique-visitor accuracy (held until phase 4 ships).

## Goal

Count a unique visitor as one person per site per UTC day, using a hash of
`daily_salt + site_id + IP + User-Agent`. Never store the IP, User-Agent, or the
salt beyond its day. This is the method Plausible and Pirsch use.

## Why

The current key is `date | country | browser | screen_width`
(`src/lib/visitorKey.ts`, after PR #11). It never looks at the IP, so different
people with the same country, browser family and screen width on the same day
merge into one visitor. On beam-privacy.com's own site (7 days to 2026-12-04):
6,746 pageviews but 77 unique visitors. Popular combinations (US / Chrome /
1920) absorb most real people, so the count is a large undercount on any busy
site.

## Current state (verified 2026-12-04)

- Visitor key SQL lives in one place: `src/lib/visitorKey.ts`
  (`PAGEVIEW_VISITOR_KEY_SQL`, `EVENT_VISITOR_KEY_SQL`). Users: `src/lib/goals.ts`,
  `src/lib/insights.ts` (`UV_EXPR` alias), `src/routes/api.ts`,
  `src/routes/dashboard.ts`, `src/routes/public.ts`.
- Not on the shared key yet:
  - `src/scheduled.ts` weekly digest (inline copy, lines ~416-433). The unmerged
    `fix/weekly-digest-cron` branch also touches this file. Check its state
    first.
  - `src/routes/demo.ts` `demoVisitorKey()` (in-memory demo data, no IPs; leave
    as is or simulate a visitor id).
  - `src/routes/collect.ts` "active now" KV key (`active:${site_id}:${visitorHash}`
    built from country/browser/screen/language, ~line 476).
- `collect.ts` already reads `cf-connecting-ip` for the in-memory rate limiter
  (~line 183) and the User-Agent for `parseUserAgent()`.
- `custom_events` gained `browser` and `screen_width` in migration 0017 (PR #15).
  `EVENT_VISITOR_KEY_SQL` uses the pageview key for rows with `browser`, and a
  legacy `date|country|referrer` key for older rows.
- CI deploys on merge to main and does NOT apply D1 migrations. Every migration
  must be applied with `npx wrangler d1 migrations apply beam-db --remote`
  before merging the code that uses it.
- The daily cron (`0 9 * * *`) runs `src/scheduled.ts`. Two crons in the same
  minute have collided before; don't add a new cron entry, reuse the daily one.

## Design

### Visitor id

```
visitor_id = hex(SHA-256(salt_for_utc_day || site_id || ip || user_agent))[0:16]
```

- `ip` = `cf-connecting-ip`. If missing, `visitor_id` = NULL and the row falls
  back to the legacy key.
- `site_id` in the input stops the same person being linked across sites.
- 16 hex chars (64 bits) is plenty per site per day and adds about 17 bytes a row.
- Use `crypto.subtle.digest` (Workers built-in). Compute it once per request,
  after validation, before the insert.

### Daily salt

- Table `daily_salts(day TEXT PRIMARY KEY, salt TEXT NOT NULL, created_at TEXT NOT NULL)`.
- `getDailySalt(env, day)` in a new `src/lib/visitorHash.ts`:
  1. Use the isolate-memory cache `Map<day, salt>` if it holds `day`.
  2. Otherwise `INSERT OR IGNORE` a new 32-byte random salt for `day`, then
     `SELECT salt WHERE day = ?`. The insert is atomic, so every isolate ends up
     with the same salt.
  3. On a new day: `DELETE FROM daily_salts WHERE day < ?` (today).
- Backstop: the daily cron also deletes salts older than today.
- Cost: about 2-3 D1 queries per isolate per day. Collection volume doesn't
  change it.
- **Privacy caveat (owner decision, see below):** D1 Time Travel can restore
  the database to any point in the last 30 days. A deleted salt is therefore
  recoverable for 30 days by someone with account access. With a salt, an IP
  and a UA, you can check whether that IP visited that day. Options:
  - **A (recommended to start):** D1 as above. The privacy copy says salts are
    deleted daily and may persist in encrypted backups for up to 30 days.
  - **B:** keep the salt only in a Durable Object's memory (never persisted).
    It truly disappears, but every isolate's first request each day needs a DO
    round trip. A DO restart mid-day rotates the salt early, which splits that
    day's visitors at the restart.

### Storage

- Migration `0018_add_visitor_id.sql`:
  - `CREATE TABLE daily_salts (...)`
  - `ALTER TABLE pageviews ADD COLUMN visitor_id TEXT;`
  - `ALTER TABLE custom_events ADD COLUMN visitor_id TEXT;`
- No new index. Visitor queries already filter on `(site_id, timestamp)` and
  read `visitor_id` per row. Re-run the query-plan and timing check used for
  PR #15 (old key vs new key on about 300k seeded rows) to confirm.

### Read side (cutover by date, not by row)

Add a constant `VISITOR_ID_FROM = 'YYYY-MM-DD'` in `visitorKey.ts`: the first
full UTC day after dual-write is deployed. Keys become:

```
pageviews:     CASE WHEN visitor_id IS NOT NULL AND timestamp >= VISITOR_ID_FROM
                    THEN strftime('%Y-%m-%d', timestamp) || '|' || visitor_id
                    ELSE <current PAGEVIEW key> END
custom_events: CASE WHEN visitor_id IS NOT NULL AND timestamp >= VISITOR_ID_FROM
                    THEN strftime('%Y-%m-%d', timestamp) || '|' || visitor_id
                    ELSE <current EVENT key, including its legacy fallback> END
```

The cutover is by date because the deploy day has rows both with and without a
`visitor_id`. Switching per row would count one person twice that day.
Before `VISITOR_ID_FROM`, everything stays on today's key, so history doesn't
change.

### Other call sites

- Weekly digest (`src/scheduled.ts`): move to `PAGEVIEW_VISITOR_KEY_SQL`.
- "Active now" KV key: use `visitor_id` when present, otherwise the current key.
- `/demo`: no change needed; optionally give demo rows a synthetic `visitor_id`.

## Phases

Each phase is its own PR. Run the unit tests (`npm test`, which is `tsx --test`,
not vitest), typecheck, and the desktop smoke tests before each merge.

1. **Schema + dual-write (no visible change).** Migration 0018, then
   `visitorHash.ts`, the collect changes for both inserts, and salt cleanup in
   the daily cron. The read side is untouched. Tests:
   - same IP/UA/site/day gives the same id
   - a different site or day gives a different id
   - a missing IP gives NULL
   - concurrent `getDailySalt` calls return one salt
   - old salts are deleted

   Apply 0018 remotely first, then merge.
2. **Measure (about 7 days of dual-write).** A read-only script,
   `scripts/visitor-id-compare.mjs`, prints per site per day the old-key and
   new-key counts and their ratio. Run it against prod (a handful of
   site-scoped queries; check D1 rows read, given the 25B/month limit). This
   gives the real size of the jump for each customer.
3. **Copy + customer notice (owner sends).** Draft the new wording for
   `src/routes/legal.ts`, `/how-it-works`, the landing FAQ and the blog
   paragraph (see below). Draft the email to the paying customer
   (endorphin.tours) with their measured ratio. The owner reviews and sends.
4. **Flip the read side.** Set `VISITOR_ID_FROM`, switch the keys and the
   digest, and ship the copy in the same PR. Add a changelog entry. Verify
   with the prod-safe smoke subset (see `feedback_postdeploy-checks-programmatic`
   in memory) plus a spot check of the dashboard numbers against the phase-2
   ratios.
5. **Answer saasbrowser.** Rewrite the reply around the new method.

## Copy that must change (it is false once phase 1 ships)

`src/routes/legal.ts` currently says:
- "We **do not collect IP addresses** or store them." (line ~73)
- "We **do not fingerprint** your visitors." (line ~74)
- "IP addresses (we do not log or store them)" (line ~99)
- "store no persistent identifiers ... cannot track individual visitors across sessions" (line ~106)

Draft replacement (the owner decides; ideally a privacy reviewer checks it):

> To count unique visitors, Beam combines the visitor's IP address and browser
> User-Agent with the site's ID and a random value that changes every day, and
> hashes the result. The IP address and User-Agent are used only to compute
> this hash and are never stored. The daily random value is deleted after the
> day ends [and may persist in encrypted database backups for up to 30 days],
> so a visitor cannot be recognized from one day to the next or across
> different websites.

The "do not fingerprint" line also needs rewording. A daily-salted hash is
designed not to be a persistent fingerprint, but a careful reader will compare
the two, so describe the method instead of denying a label.

The dual-write phase starts processing IPs into stored hashes, so the policy
update must ship with phase 1, not phase 4. Either way, decide this with the
owner before phase 1 merges.

## Expected impact

- Visitor counts go up from `VISITOR_ID_FROM` onward, and history stays on the
  old key. That shows as a step up on charts on the cutover date. Annotate it
  in the changelog and the customer email.
- endorphin.tours: all pageviews are on `/`, so PR #11 didn't change their
  numbers. This change will. Phase 2 measures by how much.
- Known limits, to state honestly afterwards:
  - **Overcount:** people on mobile networks whose IP changes during the day,
    and anyone who switches devices or browsers.
  - **Undercount:** people behind one NAT with an identical UA (offices,
    schools).
  - **Not counted:** anyone using Do Not Track or an ad blocker.

## Decisions for the owner

1. ~~Salt storage: A (D1, 30-day backup caveat) or B (Durable Object memory only).~~
   **Decided 2026-12-04: A (D1 table).** The policy copy states the up-to-30-day backup window.
2. ~~Ship the policy update with phase 1, or hold?~~
   **Decided 2026-12-04: ship in the phase 1 PR.** The two-line policy edit plus
   the GDPR positioning sweep below go in the same PR as dual-write. No separate
   customer email for the policy; mention the method change in the phase 4
   numbers note.
3. ~~Length of the dual-write measurement window (default 7 days).~~
   **Decided 2026-12-04: 7 days.**
4. ~~Whether a privacy/legal reviewer looks at the new copy before it ships.~~
   **Decided 2026-12-04: light review** (check each claim against the code and against Plausible's/Pirsch's published policies; bring in a lawyer only if a customer's legal team asks). Include the marketing-claim sweep in "GDPR positioning" below.

**Policy notice obligation (found while implementing phase 1).** The privacy
policy itself says: "If we make material changes to this policy, we will update
the effective date ... and notify account holders by email" (`legal.ts`, ~line
160). The phase 1 rewrite is material, so when phase 1 deploys, update the
effective date to the deploy date and email account holders. The draft is in the
phase 1 PR description. This overrides decision 2's "no separate customer
email" for the policy itself; the numbers note still waits for phase 4.

## GDPR positioning (sweep with the policy edit)

Keep, still defensible: "cookieless", "GDPR compliant", "no consent banner
needed". There are no cookies and nothing is read from or written to the
visitor's device, which is what triggers ePrivacy consent. Peers make the
same claim with the same method.

Reword, contestable once a salted IP hash is stored (pseudonymous data while
the day's salt exists):
- "no personal data" (vs.ts FAQ answer) -> "no personal data stored" / "IP addresses never stored"
- "aggregate, anonymous pageview data" (legal.ts) -> "aggregate pageview data"
- "There's no PII involved, so no consent banner is required anywhere in the world"
  (already an overclaim) -> drop "anywhere in the world"; say no cookies or device storage

Grep before editing: `grep -rn -i "personal data\|anonymous\|PII\|consent banner" src`.

## Done when

- All visitor counts (dashboard, public, API, insights, goals, digest, "active
  now") use the hashed key from `VISITOR_ID_FROM`.
- No IP, UA or salt older than today exists in live tables; tests cover salt
  rotation and deletion.
- Public copy matches the implementation, the customer has been told, and the
  saasbrowser reply is posted.
