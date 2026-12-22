import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import worker, { app } from '../src/index'
import { createJWT } from '../src/auth'
import { signUnsubscribe } from '../src/routes/digest'
import { DAILY_CRON, DAILY_MONITOR_SLUG, sanitizeJobError } from '../src/lib/jobMonitor'
import { createSqliteD1 } from './helpers/sqliteD1'

/**
 * Runs the Worker's real scheduled handler with the real Sentry SDK and reads
 * what it would send to Sentry over the network.
 */

const RUN_AT = Date.parse('2026-12-21T09:00:05.000Z') // a Monday
const DAY_MS = 86400_000
const SITE_NAME = 'Zanzibar Teapots'
const SITE_DOMAIN = 'zanzibar-teapots.com'
const OWNER = 'maria@zanzibar-teapots.com'

type Item = { type: string; body: Record<string, any> }

function setup(t: TestContext, extraEnv: Record<string, string> = {}) {
  const { db, d1 } = createSqliteD1()
  const created = '2026-01-01T00:00:00.000Z'
  db.prepare("INSERT INTO users (id, email, password_hash, plan, created_at, updated_at) VALUES ('u1', ?, 'x', 'pro', ?, ?)").run(OWNER, created, created)
  db.prepare("INSERT INTO sites (id, user_id, domain, name, created_at) VALUES ('s1', 'u1', ?, ?, ?)").run(SITE_DOMAIN, SITE_NAME, created)

  const items: Item[] = []
  let raw = ''
  const mail = { status: 200, sent: 0 }
  const realFetch = globalThis.fetch
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input)
    if (url.includes('resend.com')) {
      mail.sent++
      return new Response('{}', { status: mail.status })
    }
    if (url.includes('sentry.test')) {
      const body = typeof init?.body === 'string' ? init.body : new TextDecoder().decode(init?.body as Uint8Array)
      raw += body
      const lines = body.split('\n').filter(Boolean).slice(1).map(l => JSON.parse(l))
      for (let i = 0; i + 1 < lines.length; i += 2) items.push({ type: lines[i].type, body: lines[i + 1] })
    }
    return new Response('{}', { status: 200 })
  }) as typeof fetch
  t.after(() => { globalThis.fetch = realFetch })
  t.mock.timers.enable({ apis: ['Date'], now: RUN_AT })
  t.mock.method(console, 'error', () => {})
  // Every transaction is sampled, so its contents are checked too.
  t.mock.method(Math, 'random', () => 0)

  const kv = { get: async () => null, put: async () => undefined, list: async () => ({ keys: [] }), delete: async () => undefined }
  const env = {
    DB: d1, KV: kv, ENVIRONMENT: 'production', SENTRY_DSN: 'https://key@sentry.test/1',
    RESEND_API_KEY: 're_test', PUBLIC_BASE_URL: 'https://beam-privacy.com', BEAM_JWT_SECRET: 'test', ...extraEnv,
  }
  const run = async (cron = DAILY_CRON): Promise<unknown> => {
    const pending: Promise<unknown>[] = []
    const ctx = { waitUntil: (p: Promise<unknown>) => { pending.push(p) }, passThroughOnException() {} }
    let failure: unknown
    try {
      await worker.scheduled!({ cron, scheduledTime: RUN_AT, noRetry() {} } as never, env as never, ctx as never)
    } catch (err) {
      failure = err
    }
    for (let i = 0; i < pending.length; i++) await pending[i]
    return failure
  }
  return { db, env, items, mail, run, sentText: () => raw, checkIns: () => items.filter(i => i.type === 'check_in').map(i => i.body), events: () => items.filter(i => i.type === 'event').map(i => i.body) }
}

type Db = ReturnType<typeof createSqliteD1>['db']

/** `count(daysAgo, browser)` pageviews for each 24 hours before the run. */
function seed(db: Db, count: (daysAgo: number, browser: string) => number) {
  const insert = db.prepare("INSERT INTO pageviews (site_id, path, browser, timestamp) VALUES ('s1', '/secret-teapot', ?, ?)")
  for (let day = 0; day < 80; day++) {
    for (const browser of ['Chrome', 'Safari']) {
      const n = count(day, browser)
      for (let i = 0; i < n; i++) insert.run(browser, new Date(RUN_AT - day * DAY_MS - Math.floor((i + 0.5) / n * DAY_MS)).toISOString())
    }
  }
}

function breakQuery(env: { DB: { prepare: (sql: string) => unknown } }, containing: string, message = 'D1_ERROR: internal') {
  const real = env.DB.prepare
  env.DB.prepare = (sql: string) => {
    if (sql.includes(containing)) throw new Error(message)
    return real(sql)
  }
}

function assertNoCustomerDetails(text: string) {
  for (const detail of [/zanzibar/i, /maria/i, /teapot/i]) assert.doesNotMatch(text, detail)
}

test('a normal run checks in as started and ok, with the schedule Sentry should expect', async (t) => {
  const { db, run, checkIns, events, sentText } = setup(t)
  seed(db, (_, browser) => browser === 'Chrome' ? 80 : 30)
  assert.equal(await run(), undefined)

  const [start, end] = checkIns()
  assert.equal(checkIns().length, 2)
  assert.equal(start.status, 'in_progress')
  assert.equal(start.monitor_slug, DAILY_MONITOR_SLUG)
  assert.equal(start.environment, 'production')
  assert.deepEqual(start.monitor_config, {
    schedule: { type: 'crontab', value: '0 9 * * *' }, timezone: 'Etc/UTC',
    checkin_margin: 30, max_runtime: 15, failure_issue_threshold: 1, recovery_threshold: 1,
  })
  assert.equal(end.status, 'ok')
  assert.equal(end.check_in_id, start.check_in_id)
  assert.deepEqual(events(), [])
  assertNoCustomerDetails(sentText())
})

for (const [job, query] of [['expired-salts', 'DELETE FROM daily_salts'], ['traffic-alerts', 'alerts_enabled'], ['collection-health', 'CROSS JOIN'], ['weekly-digest', 'SELECT DISTINCT u.id']]) {
  test(`${job} failing fails the check-in and names the job, and the other jobs still run`, async (t) => {
    const { db, env, run, checkIns, events, sentText } = setup(t, { DIGEST_MODE: 'live' })
    seed(db, () => 50)
    db.exec("INSERT INTO daily_salts (day, salt, created_at) VALUES ('2020-01-01', 'x', '2020-01-01')")
    const seen: string[] = []
    const real = env.DB.prepare
    env.DB.prepare = ((sql: string) => { seen.push(sql); return real(sql) }) as typeof real
    breakQuery(env as never, query, `D1_ERROR: near "${SITE_NAME}" for ${OWNER} at ${SITE_DOMAIN}`)

    assert.ok(await run() instanceof Error)
    assert.deepEqual(checkIns().map(c => c.status), ['in_progress', 'error'])
    assert.equal(events().length, 1, 'reported once, not again by the SDK wrapper')
    assert.equal(events()[0].tags.job, job)
    assert.match(events()[0].exception.values[0].value, new RegExp(`^${job}: D1_ERROR`))
    for (const other of ['DELETE FROM daily_salts', 'alerts_enabled', 'CROSS JOIN', 'SELECT DISTINCT u.id']) {
      if (other !== query) assert.ok(seen.some(sql => sql.includes(other)), `${other} ran`)
    }
    assertNoCustomerDetails(sentText())
  })
}

test('a refused alert email fails the run', async (t) => {
  const { db, mail, run, checkIns, events, sentText } = setup(t)
  mail.status = 401
  seed(db, daysAgo => daysAgo < 2 ? 0 : 50) // tracking stopped: an email is due
  await run()
  assert.equal(mail.sent, 1)
  assert.equal(checkIns()[1].status, 'error')
  assert.ok(events().some(e => /did not accept the alert/.test(e.exception?.values[0].value)))
  assertNoCustomerDetails(sentText())
})

test('visits stopping raises one high-priority alert with counts only', async (t) => {
  const { db, run, checkIns, events, sentText } = setup(t)
  seed(db, daysAgo => daysAgo < 1 ? 0 : 60)
  await run()
  const [event] = events()
  assert.equal(events().length, 1)
  assert.equal(event.message, 'Beam is recording far fewer visits than normal (since 2026-12-21, week 1)')
  assert.equal(event.level, 'error')
  assert.deepEqual(event.fingerprint, ['collection-drop', 'all', '2026-12-21', '1'])
  assert.equal(event.extra.last24h, 0)
  assert.equal(event.extra.normalDailyMedian, 120)
  assert.equal(event.extra.activeSitesNormally, 1)
  assert.equal(checkIns()[1].status, 'ok', 'the check worked, so the daily run did not fail')
  assertNoCustomerDetails(sentText())
})

test('one browser disappearing raises an alert that names it', async (t) => {
  const { db, run, events, sentText } = setup(t)
  seed(db, (daysAgo, browser) => browser === 'Safari' ? (daysAgo < 7 ? 0 : 20) : 80)
  await run()
  assert.equal(events().length, 1)
  assert.match(events()[0].message, /fewer Safari visits/)
  assertNoCustomerDetails(sentText())
})

test('unrecognised browsers, mostly crawlers, neither raise an alert by stopping nor hide a real loss', async (t) => {
  const crawler = (db: Db, days: (daysAgo: number) => boolean) => {
    const insert = db.prepare("INSERT INTO pageviews (site_id, path, browser, timestamp) VALUES ('s1', '/', 'Other', ?)")
    for (let day = 0; day < 80; day++) if (days(day)) for (let i = 0; i < 300; i++) insert.run(new Date(RUN_AT - day * DAY_MS - 1000 * (i + 1)).toISOString())
  }
  await t.test('crawler stops', async (t) => {
    const { db, run, events } = setup(t)
    seed(db, () => 60)
    crawler(db, daysAgo => daysAgo >= 10)
    await run()
    assert.deepEqual(events(), [])
  })
  await t.test('visits stop while the crawler carries on', async (t) => {
    const { db, run, events } = setup(t)
    seed(db, daysAgo => daysAgo < 1 ? 0 : 60)
    crawler(db, () => true)
    await run()
    assert.deepEqual(events().map(e => e.extra.scope), ['all'])
  })
})

test('an unexpected cron trigger is an error, and does not check in for the daily run', async (t) => {
  const { run, checkIns, events } = setup(t)
  assert.match(String(await run('0 8 * * *')), /No jobs for cron trigger/)
  assert.deepEqual(checkIns(), [])
  assert.equal(events().length, 1)
})

test('only production checks in', async (t) => {
  const { run, checkIns } = setup(t, { ENVIRONMENT: 'development' })
  await run()
  assert.deepEqual(checkIns(), [])
})

test('every production config has exactly the trigger the code and the monitor expect', () => {
  for (const file of ['wrangler.toml', 'wrangler-noroutesdeploy.toml', 'wrangler.deploy.toml', 'wrangler.deploy-fallback.toml']) {
    const crons = JSON.parse(readFileSync(file, 'utf8').match(/^crons\s*=\s*(\[.*\])/m)![1])
    assert.deepEqual(crons, [DAILY_CRON], `${file}: another trigger needs its own monitor, see lib/jobMonitor.ts`)
  }
})

test('job errors keep their type, table names and stack, but not customer text', () => {
  let parse: unknown
  try { JSON.parse(`{"${SITE_NAME}`) } catch (err) { parse = err }
  const safe = sanitizeJobError('traffic-alerts', parse)
  assert.equal(safe.name, 'SyntaxError')
  assertNoCustomerDetails(safe.stack!)
  assert.match(safe.stack!, /self-monitoring\.test/)
  assert.equal(sanitizeJobError('x', new Error('D1_ERROR: no such column: pageviews.site_id')).message, 'x: D1_ERROR: no such column: pageviews.site_id')
})

test('an old digest unsubscribe link still works, and site settings then say alerts are off', async (t) => {
  const { db, env, mail, run } = setup(t)
  const settings = async () => {
    const token = await createJWT({ sub: 'u1', email: OWNER, plan: 'pro', exp: Math.floor(RUN_AT / 1000) + 3600 }, 'test')
    const res = await app.request('https://beam-privacy.com/dashboard/sites/s1', { headers: { cookie: `beam_session=${token}` } }, env)
    assert.equal(res.status, 200)
    return res.text()
  }
  const before = await settings()
  assert.match(before, /stops sending pageviews, or when a day gets more than double its 28-day average/)
  assert.doesNotMatch(before, /You unsubscribed|drops by more than/)

  const link = `https://beam-privacy.com/api/digest/unsubscribe?token=${await signUnsubscribe('u1', 'test')}`
  const page = await app.request(link, {}, env)
  assert.equal(page.status, 200)
  assert.match(await page.text(), /won't receive weekly digests or traffic alerts/)
  assert.match(await settings(), /You unsubscribed from Beam emails, so alerts are not sent/)

  seed(db, daysAgo => daysAgo < 2 ? 0 : 50) // an alert would be due
  await run()
  assert.equal(mail.sent, 0)
})
