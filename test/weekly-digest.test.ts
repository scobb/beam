import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { handleScheduled, isReservedEmail } from '../src/scheduled'
import { createSqliteD1 } from './helpers/sqliteD1'

/**
 * The weekly digest had its own trigger, '0 9 * * 1', on the same minute as the
 * daily one. Cloudflare fires only one trigger per minute, so on every Monday
 * checked only the daily one ran and no digest was ever sent. It now goes out
 * from the daily run on Mondays.
 */

const DAILY = '0 9 * * *'
const MONDAY = Date.parse('2026-10-19T09:00:00.000Z')
const TUESDAY = Date.parse('2026-10-20T09:00:00.000Z')
const DAY_MS = 86400_000

type Db = ReturnType<typeof createSqliteD1>['db']
type Sent = { to: string; subject: string; text: string; html: string }

function setup(t: TestContext, runAt = MONDAY, digestEnv: Record<string, string> = { DIGEST_MODE: 'live' }) {
  const { db, d1 } = createSqliteD1()
  const sent: Sent[] = []
  const realFetch = globalThis.fetch
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    if (String(url).includes('resend.com')) {
      const body = JSON.parse(String(init?.body))
      sent.push({ to: body.to, subject: body.subject, text: body.text, html: body.html })
    }
    return new Response('{}', { status: 200 })
  }) as typeof fetch
  t.after(() => { globalThis.fetch = realFetch })
  t.mock.timers.enable({ apis: ['Date'], now: runAt })

  const kv = { get: async () => null, put: async () => undefined, list: async () => ({ keys: [] }), delete: async () => undefined }
  const env = { DB: d1, KV: kv, RESEND_API_KEY: 're_test', PUBLIC_BASE_URL: 'https://beam-privacy.com', BEAM_JWT_SECRET: 'test', ...digestEnv }
  const digests = () => sent.filter(m => /Your weekly Beam digest/.test(m.subject))
  return { db, env, digests, runAt }
}

function addUser(db: Db, id: string, email: string, optOut = 0) {
  const now = new Date().toISOString()
  db.prepare("INSERT INTO users (id, email, password_hash, plan, digest_opt_out, created_at, updated_at) VALUES (?, ?, 'x', 'pro', ?, ?, ?)").run(id, email, optOut, now, now)
}

function addSite(db: Db, id: string, userId: string, name: string) {
  db.prepare('INSERT INTO sites (id, user_id, domain, name, created_at) VALUES (?, ?, ?, ?, ?)').run(id, userId, name, name, new Date().toISOString())
}

/** `n` pageviews spread over the six days before `runAt`. */
function addTraffic(db: Db, siteId: string, n: number, runAt: number) {
  const insert = db.prepare("INSERT INTO pageviews (site_id, path, referrer, timestamp) VALUES (?, '/', 'https://news.ycombinator.com/item?id=1', ?)")
  for (let i = 0; i < n; i++) insert.run(siteId, new Date(runAt - DAY_MS - (i % 6) * DAY_MS).toISOString())
}

test('the daily trigger sends digests on Mondays', async (t) => {
  const { db, env, digests, runAt } = setup(t)
  addUser(db, 'u1', 'owner@gmail.com')
  addSite(db, 's1', 'u1', 'Example')
  addTraffic(db, 's1', 12, runAt)

  await handleScheduled(env as never, DAILY)
  const sent = digests()
  assert.equal(sent.length, 1)
  assert.equal(sent[0].to, 'owner@gmail.com')
  assert.equal(sent[0].subject, 'Your weekly Beam digest — Example')
  assert.match(sent[0].text, /Pageviews: 12/)
})

test('the daily trigger sends no digest on other days', async (t) => {
  const { db, env, digests, runAt } = setup(t, TUESDAY)
  addUser(db, 'u1', 'owner@gmail.com')
  addSite(db, 's1', 'u1', 'Example')
  addTraffic(db, 's1', 12, runAt)

  await handleScheduled(env as never, DAILY)
  assert.deepEqual(digests(), [])
})

test('several sites make one email, leaving out sites with no traffic', async (t) => {
  const { db, env, digests, runAt } = setup(t)
  addUser(db, 'u1', 'owner@gmail.com')
  addSite(db, 's1', 'u1', 'Lisbon')
  addSite(db, 's2', 'u1', 'Berlin')
  addSite(db, 's3', 'u1', 'Never installed')
  addTraffic(db, 's1', 5, runAt)
  addTraffic(db, 's2', 40, runAt)

  await handleScheduled(env as never, DAILY)
  const sent = digests()
  assert.equal(sent.length, 1)
  assert.equal(sent[0].subject, 'Your weekly Beam digest — 2 sites')
  assert.match(sent[0].text, /45 pageviews in the last 7 days/)
  assert.match(sent[0].text, /Berlin: 40 pageviews[\s\S]*Lisbon: 5 pageviews/, 'busiest site first')
  assert.match(sent[0].text, /top source news\.ycombinator\.com/)
  assert.doesNotMatch(sent[0].text, /Never installed/)
  assert.match(sent[0].html, /\/dashboard\/sites\/s2"/)
})

test('a user whose sites had no traffic gets no digest', async (t) => {
  const { db, env, digests } = setup(t)
  addUser(db, 'u1', 'owner@gmail.com')
  addSite(db, 's1', 'u1', 'Example')

  await handleScheduled(env as never, DAILY)
  assert.deepEqual(digests(), [])
})

test('opted-out users and reserved test addresses get no digest', async (t) => {
  const { db, env, digests, runAt } = setup(t)
  addUser(db, 'u1', 'owner@gmail.com', 1)
  addUser(db, 'u2', 'smoke-123@example.com')
  addSite(db, 's1', 'u1', 'Opted out')
  addSite(db, 's2', 'u2', 'Smoke')
  addTraffic(db, 's1', 12, runAt)
  addTraffic(db, 's2', 12, runAt)

  await handleScheduled(env as never, DAILY)
  assert.deepEqual(digests(), [])
})

test('site names, paths and referrers are escaped in the HTML', async (t) => {
  const { db, env, digests, runAt } = setup(t)
  addUser(db, 'u1', 'owner@gmail.com')
  addSite(db, 's1', 'u1', '<img src=x onerror=alert(1)>')
  db.prepare("INSERT INTO pageviews (site_id, path, referrer, timestamp) VALUES ('s1', '/<script>', '<b>ref</b>', ?)").run(new Date(runAt - DAY_MS).toISOString())

  await handleScheduled(env as never, DAILY)
  const [mail] = digests()
  assert.ok(mail)
  assert.doesNotMatch(mail.html, /<img src=x|<script>|<b>ref/)
  assert.match(mail.html, /&lt;img src=x/)
})

test('isReservedEmail matches RFC 2606 names only', () => {
  for (const e of ['a@example.com', 'a@EXAMPLE.org', 'a@foo.example', 'a@x.test', 'a@x.invalid', 'a@localhost']) assert.ok(isReservedEmail(e), e)
  for (const e of ['a@gmail.com', 'a@me.com', 'a@example.co.uk', 'a@myexample.com', 'a@testing.io']) assert.ok(!isReservedEmail(e), e)
})

test('no two cron triggers share a minute, in any wrangler config', () => {
  for (const file of ['wrangler.toml', 'wrangler-noroutesdeploy.toml', 'wrangler.deploy.toml', 'wrangler.deploy-fallback.toml']) {
    const crons = JSON.parse(readFileSync(file, 'utf8').match(/^crons\s*=\s*(\[.*\])/m)![1]) as string[]
    const minutes = crons.map(c => c.split(/\s+/).slice(0, 2).join(' '))
    assert.equal(new Set(minutes).size, minutes.length, `${file}: ${crons.join(', ')}`)
  }
})

test('a failing traffic-alert run still sends the Monday digest, then reports the failure', async (t) => {
  const { db, env, digests, runAt } = setup(t)
  addUser(db, 'u1', 'owner@gmail.com')
  addSite(db, 's1', 'u1', 'Example')
  addTraffic(db, 's1', 12, runAt)
  const realPrepare = env.DB.prepare
  env.DB.prepare = ((sql: string) => {
    if (sql.includes('alerts_enabled')) throw new Error('D1_ERROR: overloaded')
    return realPrepare(sql)
  }) as typeof env.DB.prepare

  await assert.rejects(handleScheduled(env as never, DAILY), /overloaded/)
  assert.equal(digests().length, 1)
})

test('without a JWT secret digests fail loudly, after the other daily jobs have run', async (t) => {
  for (const sites of [['s1'], ['s1', 's2']]) {
    const { db, env, digests, runAt } = setup(t, MONDAY, { DIGEST_MODE: 'live', BEAM_JWT_SECRET: '' })
    addUser(db, 'u1', 'owner@gmail.com')
    for (const site of sites) {
      addSite(db, site, 'u1', site)
      addTraffic(db, site, 12, runAt)
    }
    db.exec("INSERT INTO daily_salts (day, salt, created_at) VALUES ('2020-01-01', 'x', '2020-01-01')")
    const queries: string[] = []
    const realPrepare = env.DB.prepare
    env.DB.prepare = ((sql: string) => { queries.push(sql); return realPrepare(sql) }) as typeof realPrepare

    await assert.rejects(handleScheduled(env as never, DAILY), /BEAM_JWT_SECRET is not set/)
    assert.equal(digests().length, 0)
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM daily_salts').get()?.n, 0, 'expired salts were deleted')
    assert.ok(queries.some(sql => sql.includes('alerts_enabled')), 'traffic alerts ran')
    t.mock.timers.reset()
  }
})

test('digest visitor counts use the same key as the dashboard', async (t) => {
  const { db, env, digests, runAt } = setup(t)
  addUser(db, 'u1', 'owner@gmail.com')
  addSite(db, 's1', 'u1', 'Example')
  // One person (same day, country, browser, screen) on three pages, and a second person.
  const ins = db.prepare("INSERT INTO pageviews (site_id, path, country, browser, screen_width, timestamp) VALUES ('s1', ?, 'US', ?, 1920, ?)")
  const day = new Date(runAt - DAY_MS).toISOString()
  for (const path of ['/', '/a', '/b']) ins.run(path, 'Chrome', day)
  ins.run('/', 'Firefox', day)

  await handleScheduled(env as never, DAILY)
  assert.match(digests()[0].text, /Unique Visitors: 2\b/)
})

test('until DIGEST_MODE is live, digests go only to DIGEST_PREVIEW_TO, without a working unsubscribe link', async (t) => {
  const { db, env, digests, runAt } = setup(t, MONDAY, { DIGEST_PREVIEW_TO: 'owner-preview@gmail.com' })
  addUser(db, 'u1', 'customer@gmail.com')
  addSite(db, 's1', 'u1', 'Example')
  addTraffic(db, 's1', 12, runAt)
  addUser(db, 'u2', 'multi@gmail.com')
  addSite(db, 's2', 'u2', 'Alpha')
  addSite(db, 's3', 'u2', 'Beta')
  addTraffic(db, 's2', 5, runAt)
  addTraffic(db, 's3', 7, runAt)

  await handleScheduled(env as never, DAILY)
  const sent = digests()
  assert.equal(sent.length, 2)
  for (const m of sent) {
    assert.equal(m.to, 'owner-preview@gmail.com')
    assert.doesNotMatch(m.html + m.text, /unsubscribe\?token=/)
  }
  assert.deepEqual(sent.map(m => m.subject).sort(), [
    '[Preview for customer@gmail.com] Your weekly Beam digest — Example',
    '[Preview for multi@gmail.com] Your weekly Beam digest — 2 sites',
  ])
})

test('with no DIGEST_MODE and no preview address, no digest is sent at all', async (t) => {
  const { db, env, digests, runAt } = setup(t, MONDAY, {})
  addUser(db, 'u1', 'customer@gmail.com')
  addSite(db, 's1', 'u1', 'Example')
  addTraffic(db, 's1', 12, runAt)

  await handleScheduled(env as never, DAILY)
  assert.deepEqual(digests(), [])
})

test('a quiet single site gets its totals only, with counts instead of percentages', async (t) => {
  const { db, env, digests, runAt } = setup(t)
  addUser(db, 'u1', 'owner@gmail.com')
  addSite(db, 's1', 'u1', 'Lilee')
  addTraffic(db, 's1', 4, runAt)
  db.prepare("INSERT INTO pageviews (site_id, path, timestamp) VALUES ('s1', '/', ?)").run(new Date(runAt - 9 * DAY_MS).toISOString())

  await handleScheduled(env as never, DAILY)
  const [mail] = digests()
  assert.ok(mail)
  assert.match(mail.text, /- Pageviews: 4 \(was 1 last week\)/)
  assert.doesNotMatch(mail.text + mail.html, /Weekly Insights|Top Pages|Top Referrers|Not enough data/)
  assert.doesNotMatch(mail.text + mail.html, /[+-]\d+%/)
})

test('a busier single site gets pages, referrers and percentages on a real baseline', async (t) => {
  const { db, env, digests, runAt } = setup(t)
  addUser(db, 'u1', 'owner@gmail.com')
  addSite(db, 's1', 'u1', 'Klasblok')
  addTraffic(db, 's1', 30, runAt)
  const ins = db.prepare("INSERT INTO pageviews (site_id, path, timestamp) VALUES ('s1', '/', ?)")
  for (let i = 0; i < 25; i++) ins.run(new Date(runAt - 9 * DAY_MS).toISOString())

  await handleScheduled(env as never, DAILY)
  const [mail] = digests()
  assert.ok(mail)
  assert.match(mail.text, /- Pageviews: 30 \(\+20% vs last week\)/)
  // Seven days of history: insights explain why they're missing instead of vanishing.
  assert.match(mail.text, /Weekly Insights:\n  Not enough data yet/)
  assert.match(mail.text, /Top Pages:/)
  assert.match(mail.text, /Top Referrers:/)
})

test('the multi-site table shows last week\'s count where a percentage would mislead', async (t) => {
  const { db, env, digests, runAt } = setup(t)
  addUser(db, 'u1', 'owner@gmail.com')
  addSite(db, 's1', 'u1', 'Small')
  addSite(db, 's2', 'u1', 'Big')
  addTraffic(db, 's1', 5, runAt)
  addTraffic(db, 's2', 40, runAt)

  await handleScheduled(env as never, DAILY)
  const [mail] = digests()
  assert.ok(mail)
  assert.match(mail.text, /Small: 5 pageviews \(was 0\)/)
  assert.match(mail.text, /45 pageviews in the last 7 days \(was 0 in the previous 7 days\)/)
  assert.match(mail.html, /Last 7 days \(<span[^>]*>was 0 in the previous 7 days<\/span>\)/)
  assert.match(mail.html, />\(was 0\)<\/span>/)
  assert.doesNotMatch(mail.text + mail.html, /∞/)
})

test('a site that collapsed this week is not "quiet": it keeps pages and referrers', async (t) => {
  const { db, env, digests, runAt } = setup(t)
  addUser(db, 'u1', 'owner@gmail.com')
  addSite(db, 's1', 'u1', 'Collapsed')
  addTraffic(db, 's1', 2, runAt)
  const ins = db.prepare("INSERT INTO pageviews (site_id, path, timestamp) VALUES ('s1', '/', ?)")
  for (let i = 0; i < 500; i++) ins.run(new Date(runAt - 9 * DAY_MS).toISOString())

  await handleScheduled(env as never, DAILY)
  const [mail] = digests()
  assert.ok(mail)
  assert.match(mail.text, /- Pageviews: 2 \(-100% vs last week\)/)
  assert.match(mail.text, /Top Pages:/)
  assert.match(mail.text, /Top Referrers:/)
})
