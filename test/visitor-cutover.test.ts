import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readdirSync, readFileSync } from 'node:fs'
import { app } from '../src/index'
import { createJWT } from '../src/auth'
import { hashApiKey } from '../src/lib/apiKeys'
import { computeGoalSummaries, goalTrendText } from '../src/lib/goals'
import { generateSiteInsights } from '../src/lib/insights'
import {
  EVENT_VISITOR_KEY_SQL,
  PAGEVIEW_VISITOR_KEY_SQL,
  VISITOR_COUNT_CHANGE_NOTE,
  VISITOR_ID_FROM,
  VISITOR_ID_FROM_LABEL,
  visitorCountsComparable,
} from '../src/lib/visitorKey'
import { handleScheduled } from '../src/scheduled'
import { createSqliteD1 } from './helpers/sqliteD1'
import { switchDateProblem } from './helpers/switchDate'

// Every date here is relative to VISITOR_ID_FROM, so moving it needs no edits.
const SITE = 'site-1'
const DAY_MS = 86_400_000
const SWITCH = Date.parse(VISITOR_ID_FROM)
const at = (days: number, time = '10:00:00.000Z') => `${new Date(SWITCH + days * DAY_MS).toISOString().slice(0, 10)}T${time}`
const midnight = (days: number) => at(days, '00:00:00.000Z')

// The keys as they were before the switch, copied so a change to the shared
// SQL can't quietly change both sides of the comparison.
const OLD_PAGEVIEW_KEY =
  `strftime('%Y-%m-%d', timestamp) || '|' || COALESCE(country, '') || '|' || COALESCE(browser, '') || '|' || CAST(COALESCE(screen_width, 0) AS TEXT)`
const OLD_EVENT_KEY =
  `CASE WHEN browser IS NULL THEN strftime('%Y-%m-%d', timestamp) || '|' || COALESCE(country, '') || '|' || COALESCE(referrer, '') ELSE ${OLD_PAGEVIEW_KEY} END`

type Row = { visitorId?: string | null; timestamp: string; path?: string; referrer?: string; country?: string | null; browser?: string | null; width?: number | null }

function setup() {
  const { db, d1 } = createSqliteD1()
  db.exec('PRAGMA foreign_keys = OFF')
  const pvSql = db.prepare("INSERT INTO pageviews (site_id, path, referrer, country, browser, screen_width, device_type, visitor_id, timestamp) VALUES (?, ?, ?, ?, ?, ?, 'desktop', ?, ?)")
  const evSql = db.prepare("INSERT INTO custom_events (site_id, event_name, path, referrer, country, browser, screen_width, visitor_id, timestamp) VALUES (?, 'buy', ?, ?, ?, ?, ?, ?, ?)")
  const args = (r: Row) => [SITE, r.path ?? '/', r.referrer ?? '', r.country === undefined ? 'US' : r.country, r.browser === undefined ? 'Chrome' : r.browser, r.width === undefined ? 1920 : r.width, r.visitorId ?? null, r.timestamp] as const
  const count = (start: string, end: string, key = PAGEVIEW_VISITOR_KEY_SQL, table = 'pageviews') =>
    (db.prepare(`SELECT COUNT(DISTINCT ${key}) AS n FROM ${table} WHERE site_id = ? AND timestamp >= ? AND timestamp < ?`).get(SITE, start, end) as { n: number }).n
  return { db, d1: d1 as unknown as D1Database, pv: (r: Row) => pvSql.run(...args(r)), ev: (r: Row) => evSql.run(...args(r)), count }
}

test('the switch date is one whole UTC day and is set in one place', () => {
  assert.match(VISITOR_ID_FROM, /^\d{4}-\d{2}-\d{2}$/)
  assert.equal(new Date(SWITCH).toISOString(), `${VISITOR_ID_FROM}T00:00:00.000Z`)
  const src = new URL('../src/', import.meta.url)
  for (const file of readdirSync(src, { recursive: true, encoding: 'utf8' })) {
    if (!file.endsWith('.ts') || file.endsWith('visitorKey.ts')) continue
    const text = readFileSync(new URL(file, src), 'utf8')
    assert.ok(!text.includes(VISITOR_ID_FROM) && !text.includes(VISITOR_ID_FROM_LABEL), `${file} hard-codes the switch date`)
  }
})

// Shipping the switch late, or moving it once it has begun, would rewrite
// numbers customers have already seen. This reads each value the date has had
// and when it reached this branch (on main, the merge). Edits that leave the
// value alone don't count, so it keeps passing after the date.
test('the switch date was merged before it began and has not been moved since', (t) => {
  const git = (...args: string[]) => execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
  let shallow: string
  try { shallow = git('rev-parse', '--is-shallow-repository') } catch { return t.skip('not a git checkout') }
  if (shallow === 'true') {
    assert.ok(!process.env.CI, 'CI must check out full history (fetch-depth: 0) for this check')
    return t.skip('shallow clone')
  }
  const DECLARATION = 'VISITOR_ID_FROM.*= *.[0-9]{4}-[0-9]{2}-[0-9]{2}'
  const changes = git('log', '--reverse', '-s', '--first-parent', '--diff-merges=first-parent', '--format=%H %cI', `-G${DECLARATION}`, '--', 'src')
    .split('\n').filter(Boolean).flatMap(line => {
      const [commit, date] = line.split(' ')
      let declared = ''
      try { declared = git('grep', '-hE', DECLARATION, commit, '--', 'src') } catch { /* removed in this commit */ }
      const value = declared.match(/\d{4}-\d{2}-\d{2}/)?.[0]
      return value ? [{ value, at: Date.parse(date) }] : []
    })
  if (changes.at(-1)?.value !== VISITOR_ID_FROM) changes.push({ value: VISITOR_ID_FROM, at: Date.now() }) // not committed yet
  assert.equal(switchDateProblem(changes), null)
})

test('the switch date check: late merges, moves, and undoing them', () => {
  const run = (...changes: [value: string, at: string][]) => switchDateProblem(changes.map(([value, at]) => ({ value, at: Date.parse(at) })))
  assert.equal(run(['2027-01-01', '2026-12-31T23:59:59Z']), null, 'merged in time')
  assert.equal(run(['2027-01-01', '2026-12-22'], ['2026-12-28', '2026-12-26']), null, 'moved earlier in time')
  assert.equal(run(['2027-01-01', '2026-12-22'], ['2027-01-01', '2027-03-01']), null, 'edited later without changing the date')

  assert.match(run(['2027-01-01', '2027-01-01T00:00:00Z']) ?? '', /had already begun when it was merged.*never move it/)
  assert.equal(run(['2027-01-01', '2027-01-02'], ['2027-02-01', '2027-01-03']), null, 'a late date never shipped, so it can move')

  const moved: [string, string][] = [['2027-01-01', '2026-12-22'], ['2027-02-01', '2027-01-10']]
  assert.match(run(...moved) ?? '', /Never move a date that has taken effect.*Put it back to 2027-01-01/)
  assert.match(run(...moved, ['2027-03-01', '2027-01-11']) ?? '', /Put it back to 2027-01-01/, 'moving again does not help')
  assert.equal(run(...moved, ['2027-01-01', '2027-01-11']), null, 'putting it back does')
})

test('two people with the same browser and screen: one visitor the day before, two on the day', () => {
  const { pv, count } = setup()
  for (const day of [-1, 0]) for (const id of ['a', 'b']) for (const path of ['/', '/x']) pv({ visitorId: id + day, path, timestamp: at(day) })
  assert.equal(count(midnight(-1), midnight(0)), 1)
  assert.equal(count(midnight(0), midnight(1)), 2)
  assert.equal(count(midnight(-1), midnight(1)), 3, 'a range over the switch adds the two days')
})

test('the switch happens exactly at midnight UTC', () => {
  const { pv, count } = setup()
  for (const id of ['a', 'b']) {
    pv({ visitorId: id, timestamp: at(-1, '23:59:59.999Z') })
    pv({ visitorId: id, timestamp: midnight(0) })
  }
  assert.equal(count(midnight(-1), midnight(0)), 1)
  assert.equal(count(midnight(0), midnight(1)), 2)
})

test('the same hash on two days is two visitors, and one person on two browsers is two', () => {
  const { pv, count } = setup()
  pv({ visitorId: 'a', timestamp: at(0) })
  pv({ visitorId: 'a', timestamp: at(1) })
  assert.equal(count(midnight(0), midnight(2)), 2)
  pv({ visitorId: 'a2', browser: 'Firefox', timestamp: at(0) })
  assert.equal(count(midnight(0), midnight(1)), 2)
})

test('rows without a hash after the switch are counted by the older key, not dropped or lumped together', () => {
  const { pv, count } = setup()
  pv({ visitorId: 'a', timestamp: at(0) })
  pv({ visitorId: null, timestamp: at(0) })
  pv({ visitorId: null, path: '/x', timestamp: at(0) })
  pv({ visitorId: null, country: 'DE', timestamp: at(0) })
  assert.equal(count(midnight(0), midnight(1)), 3)
})

test('before the switch every pageview and event key is identical to the old one, hash or not', () => {
  const { db, pv, ev } = setup()
  let n = 0
  for (const day of [-60, -27, -2, -1]) for (const country of ['US', 'DE', null]) for (const browser of ['Chrome', null]) for (const width of [390, null]) for (const visitorId of ['h1', 'h2', null]) {
    const row = { visitorId, country, browser, width, referrer: n++ % 2 ? 'https://news.example/' : '', timestamp: at(day, '23:59:59.999Z') }
    pv(row)
    ev(row)
  }
  for (const [table, now, old] of [['pageviews', PAGEVIEW_VISITOR_KEY_SQL, OLD_PAGEVIEW_KEY], ['custom_events', EVENT_VISITOR_KEY_SQL, OLD_EVENT_KEY]]) {
    const rows = db.prepare(`SELECT ${now} AS now, ${old} AS old FROM ${table}`).all() as { now: string; old: string }[]
    assert.equal(rows.length, 144)
    for (const row of rows) assert.equal(row.now, row.old)
  }
})

function goals(d1: D1Database, start: number, end: number, totalVisitors: number) {
  return computeGoalSummaries({
    db: d1, siteId: SITE, uvExpr: PAGEVIEW_VISITOR_KEY_SQL,
    goals: [{ id: 'g', name: 'Buy', match_pattern: 'event:buy', created_at: '' }, { id: 'p', name: 'Thanks', match_pattern: '/thanks', created_at: '' }],
    startISO: midnight(start), endISO: midnight(end),
    previousStartISO: midnight(start - (end - start)), previousEndISO: midnight(start),
    totalVisitors, previousTotalVisitors: 0,
  })
}

test('goals match events to pageviews by the same hash', async () => {
  const { d1, pv, ev, count } = setup()
  for (const id of ['a', 'b', 'c']) for (const path of ['/', '/thanks']) {
    if (id === 'c' && path === '/thanks') continue
    pv({ visitorId: id, path, timestamp: at(0) })
  }
  // Two buyers who look the same to the old key, each firing twice from
  // different pages. Only the hash tells them apart.
  for (const id of ['a', 'b']) for (const path of ['/', '/thanks']) ev({ visitorId: id, path, referrer: path, timestamp: at(0) })
  for (const summary of await goals(d1, 0, 1, count(midnight(0), midnight(1)))) {
    assert.equal(summary.conversions, 2, summary.goal.name)
    assert.equal(Math.round(summary.conversionRatePct), 67, summary.goal.name)
  }
})

test('a visitor whose IP changes before the event is one visitor, and the rate stops at 100%', async () => {
  const { d1, pv, ev, count } = setup()
  pv({ visitorId: 'wifi', timestamp: at(0) })
  for (const visitorId of ['wifi', 'mobile']) ev({ visitorId, timestamp: at(0) })
  const [summary] = await goals(d1, 0, 1, count(midnight(0), midnight(1)))
  assert.equal(summary.conversions, 2)
  assert.equal(summary.conversionRatePct, 100)
  assert.equal(summary.referrerBreakdown[0].conversionRatePct, 100)
})

test('goal rates before the switch are not capped, so nothing already shown changes', async () => {
  const { d1, pv, ev } = setup()
  pv({ timestamp: at(-1) })
  for (const country of ['US', 'DE']) ev({ country, timestamp: at(-1) })
  const [summary] = await goals(d1, -1, 0, 1)
  assert.equal(summary.conversionRatePct, 200)
  assert.equal(summary.referrerBreakdown[0].conversionRatePct, 200)
})

test('visitorCountsComparable is false only when a range has days on both sides', () => {
  assert.equal(visitorCountsComparable(midnight(-14), midnight(0)), true, 'ends at midnight on the switch day')
  assert.equal(visitorCountsComparable(midnight(-14), midnight(1)), false)
  assert.equal(visitorCountsComparable(at(-1, '23:59:59.999Z'), midnight(6)), false)
  assert.equal(visitorCountsComparable(midnight(0), midnight(14)), true)
})

test('goal trends are hidden only while the two periods are counted differently', async () => {
  const { d1, ev } = setup()
  for (let day = -20; day < 20; day++) for (const id of ['a', 'b']) ev({ visitorId: id, timestamp: at(day) })
  const trend = async (start: number, end: number) => goalTrendText((await goals(d1, start, end, 10))[0])
  assert.equal(await trend(-7, 0), '0.0% vs previous period')
  for (const start of [-6, 0, 6]) assert.match(await trend(start, start + 7), /^No trend: counting changed /)
  assert.equal(await trend(7, 14), '0.0% vs previous period')
})

/** Two identical-looking people a day, before and after: one visitor, then two. */
function steadyTraffic(pv: (r: Row) => unknown, from = -70, to = 70) {
  for (let day = from; day < to; day++) for (const id of ['a', 'b']) for (const path of ['/', '/thanks']) {
    pv({ visitorId: id, path, referrer: 'https://news.example/', timestamp: at(day, '08:00:00.000Z') })
  }
}

test('insights report no visitor change across the switch, and resume afterwards', async () => {
  const { d1, pv } = setup()
  steadyTraffic(pv)
  const VISITOR_CHANGE = /visitors? (increased|decreased)|traffic (increased|decreased|went|appeared)|conversion rate|source mix/i
  const run = async (day: number, range: 'today' | '7d' | '30d', strict = false) =>
    (await generateSiteInsights({ db: d1, siteId: SITE, range, strict, now: new Date(at(day)), goals: [{ id: 'p', name: 'Thanks', match_pattern: '/thanks', created_at: '' }] })).insights.join('\n')

  for (const [range, days] of [['today', [0]], ['7d', [0, 6, 12]], ['30d', [0, 29, 58]]] as const) {
    for (const day of days) for (const strict of [false, true]) assert.doesNotMatch(await run(day, range, strict), VISITOR_CHANGE, `${range} on day ${day}`)
    const last = days[days.length - 1]
    assert.match(await run(-1, range), VISITOR_CHANGE, `${range} the day before`)
    assert.match(await run(last + 1, range), VISITOR_CHANGE, `${range} once both periods are after the switch`)
  }
  assert.match(await run(0, '7d'), /pageviews/i)
})

function clock(t: TestContext, day: number) {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse(at(day, '09:00:00.000Z')) })
}

async function site(t: TestContext, day: number) {
  clock(t, day)
  const base = setup()
  const { db } = base
  const key = 'beam_' + 'k'.repeat(40)
  db.prepare("INSERT INTO users (id, email, password_hash, plan, api_key, created_at, updated_at) VALUES ('u1', 'owner@gmail.com', 'x', 'pro', ?, '', '')").run(await hashApiKey(key))
  db.prepare("INSERT INTO sites (id, user_id, domain, name, public, created_at) VALUES (?, 'u1', 'a.com', 'Example', 1, '')").run(SITE)
  db.prepare("INSERT INTO goals (id, site_id, name, match_pattern, created_at) VALUES ('g', ?, 'Thanks', '/thanks', '')").run(SITE)
  steadyTraffic(base.pv)
  const kv = { get: async () => null, put: async () => undefined, list: async () => ({ keys: [] }), delete: async () => undefined }
  const env = { DB: base.d1, KV: kv, BEAM_JWT_SECRET: 'jwt_test', PUBLIC_BASE_URL: 'https://beam-privacy.com', RESEND_API_KEY: 're_test', DIGEST_MODE: 'live' }
  const token = await createJWT({ sub: 'u1', email: 'owner@gmail.com', plan: 'pro' }, 'jwt_test')
  const get = async (path: string) => {
    const res = await app.request(`https://beam-privacy.com${path}`, { headers: { cookie: `beam_session=${token}`, authorization: `Bearer ${key}` } }, env)
    assert.equal(res.status, 200, path)
    return res.text()
  }
  return { ...base, env, get }
}

const PAGES = [`/public/${SITE}?range=7d`, `/dashboard/sites/${SITE}/analytics?range=7d`, `/dashboard/sites/${SITE}/goals`]

test('pages show the note and no trend while a comparison spans the switch', async (t) => {
  const { get } = await site(t, 3)
  for (const path of PAGES) {
    const html = await get(path)
    assert.match(html, /data-visitor-count-note/, path)
    assert.match(html, /No trend: counting changed/, path)
    assert.doesNotMatch(html, /% vs previous period/, path)
  }
})

test('pages show the note when only the previous period reaches back before the switch', async (t) => {
  // 7-day pages on day 10 show days 4-10 against -3 to 3; the 30-day goals page
  // on day 40 shows days 11-40 against -19 to 10.
  for (const [day, paths] of [[10, PAGES.slice(0, 2)], [40, PAGES.slice(2)]] as const) await t.test(`day ${day}`, async (t2) => {
    const { get } = await site(t2, day)
    for (const path of paths) {
      const html = await get(path)
      assert.match(html, /data-visitor-count-note/, path)
      assert.match(html, /No trend: counting changed/, path)
    }
  })
})

test('pages show no note before the switch, or after both periods are past it', async (t) => {
  for (const day of [-1, 60]) await t.test(`day ${day}`, async (t2) => {
    const { get } = await site(t2, day)
    for (const path of PAGES) {
      const html = await get(path)
      assert.doesNotMatch(html, /data-visitor-count-note|No trend: counting changed/, path)
      assert.match(html, /% vs previous period/, path)
    }
  })
})

test('dashboard, public page, API and badge switch on the day', async (t) => {
  for (const [day, visitors] of [[-1, 1], [0, 2]] as const) await t.test(`day ${day}`, async (t2) => {
    const { get } = await site(t2, day)
    const stats = JSON.parse(await get(`/api/v1/sites/${SITE}/stats?range=today`))
    assert.equal(stats.uniqueVisitors, visitors)
    for (const rows of [stats.topPages, stats.topReferrers, stats.topCountries, Object.values(stats.channels)]) {
      assert.equal(rows[0].visitors, visitors)
    }
    for (const path of [`/public/${SITE}?range=today`, `/dashboard/sites/${SITE}/analytics?range=today`]) {
      assert.match(await get(path), new RegExp(`Unique Visitors</p>\\s*<p[^>]*>${visitors}</p>`), path)
    }
  })
  await t.test('badge', async (t2) => {
    const { get, count } = await site(t2, 0)
    const now = new Date(SWITCH)
    const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString()
    const end = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)).toISOString()
    assert.ok((await get(`/badge/${SITE}.svg`)).includes(`${count(start, end)} this month`))
  })
})

test('the digest drops the visitor change and explains why until both weeks are after the switch', async (t) => {
  const realFetch = globalThis.fetch
  t.after(() => { globalThis.fetch = realFetch })
  // Mondays around the switch, as day offsets.
  const firstMonday = (8 - new Date(SWITCH).getUTCDay()) % 7
  for (const [day, spans] of [[firstMonday - 7, false], [firstMonday, true], [firstMonday + 7, true], [firstMonday + 21, false]] as const) {
    for (const sites of [1, 2]) await t.test(`day ${day}, ${sites} site(s)`, async (t2) => {
      const sent: { html: string; text: string }[] = []
      globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
        const mail = JSON.parse(String(init?.body))
        if (/weekly Beam digest/.test(mail.subject)) sent.push(mail)
        return new Response('{}')
      }) as typeof fetch
      const { db, env } = await site(t2, day)
      if (sites === 2) {
        db.exec("INSERT INTO sites (id, user_id, domain, name, created_at) VALUES ('site-2', 'u1', 'b.com', 'Second', '')")
        db.exec("INSERT INTO pageviews (site_id, path, timestamp, visitor_id, country) SELECT 'site-2', path, timestamp, visitor_id, country FROM pageviews")
      }
      await handleScheduled(env as never, '0 9 * * *')
      assert.equal(sent.length, 1)
      const { html, text } = sent[0]
      for (const body of [html, text]) assert.equal(body.includes(VISITOR_COUNT_CHANGE_NOTE), spans)
      const line = text.split('\n').find(l => /Unique Visitors:|Example: /.test(l)) ?? ''
      assert.equal(/Unique Visitors: \d+ \(|\d+ visitors \(/.test(line), !spans, line)
      assert.match(text, /[Pp]ageviews[^\n]*(%|was)/, 'the pageview change stays')
    })
  }
})
