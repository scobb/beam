import test from 'node:test'
import assert from 'node:assert/strict'
import { createSqliteD1 } from './helpers/sqliteD1'
import { generateSiteInsights } from '../src/lib/insights'

const SITE = 'site-1'
const NOW = new Date('2026-11-20T12:00:00Z')

test('source insights count visitors, not pageviews, when they say "visitors"', async () => {
  const { db, d1 } = createSqliteD1()
  db.exec('PRAGMA foreign_keys = OFF')
  const pv = db.prepare(
    'INSERT INTO pageviews (site_id, path, referrer, country, browser, screen_width, device_type, timestamp) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
  )
  // One visitor a day for 20 days, 5 pageviews each. Direct before the last
  // 7 days, then arriving from news.example.
  for (let daysAgo = 0; daysAgo < 20; daysAgo++) {
    const day = new Date(NOW.getTime() - daysAgo * 86_400_000).toISOString().slice(0, 10)
    const referrer = daysAgo < 6 ? 'https://news.example/' : ''
    for (const path of ['/', '/a', '/b', '/c', '/d']) {
      pv.run(SITE, path, referrer, 'US', 'Chrome', 1920, 'desktop', `${day}T10:00:00Z`)
    }
  }

  const result = await generateSiteInsights({ db: d1 as unknown as D1Database, siteId: SITE, range: '7d', now: NOW })
  const sourceSentences = result.insights.filter((s) => /visitors/.test(s) && /news\.example|Direct/.test(s))

  assert.ok(sourceSentences.length > 0, `expected a source insight, got: ${JSON.stringify(result.insights)}`)
  for (const sentence of sourceSentences) {
    // Pageview totals per window are multiples of 5 (30, 35); visitor totals are not.
    assert.doesNotMatch(sentence, /\b(25|30|35) visitors\b|\(\d+ to (25|30|35) visitors\)|\((25|30|35) to/, sentence)
  }
})

test('digest (strict) and dashboard insights never share a KV cache entry', async () => {
  const { db, d1 } = createSqliteD1()
  db.exec('PRAGMA foreign_keys = OFF')
  const pv = db.prepare('INSERT INTO pageviews (site_id, path, timestamp) VALUES (?, ?, ?)')
  for (let daysAgo = 0; daysAgo < 20; daysAgo++) {
    const day = new Date(NOW.getTime() - daysAgo * 86_400_000).toISOString().slice(0, 10)
    pv.run(SITE, '/', `${day}T10:00:00Z`)
  }
  const store = new Map<string, string>()
  const kv = {
    get: async (key: string) => store.get(key) ?? null,
    put: async (key: string, value: string) => { store.set(key, value) },
  } as unknown as KVNamespace

  const dashboard = await generateSiteInsights({ db: d1 as unknown as D1Database, kv, siteId: SITE, range: '7d', now: NOW })
  await new Promise((resolve) => setImmediate(resolve))
  const digest = await generateSiteInsights({ db: d1 as unknown as D1Database, kv, siteId: SITE, range: '7d', now: NOW, strict: true })
  await new Promise((resolve) => setImmediate(resolve))

  assert.equal(store.size, 2, [...store.keys()].join(', '))
  // One pageview a day: the dashboard pads to 3+ lines; the digest says nothing.
  assert.ok(dashboard.insights.length >= 3)
  assert.deepEqual(digest.insights, [])
})
