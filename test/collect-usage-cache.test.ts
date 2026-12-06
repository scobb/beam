import test from 'node:test'
import assert from 'node:assert/strict'
import { createSqliteD1 } from './helpers/sqliteD1'
import { collect, MONTHLY_USAGE_CACHE_TTL_SECONDS } from '../src/routes/collect'
import { resetSaltCacheForTests } from '../src/lib/visitorHash'

// On a cold cache the monthly-limit check COUNTs every pageview the account has
// this month. With a 60s TTL a site hit every minute or two paid that scan on
// nearly every hit (~360M D1 rows/month for one crawler, 2026-12).

test('the monthly usage count is cached for 10 minutes and not recounted while cached', async () => {
  resetSaltCacheForTests()
  const { db, d1 } = createSqliteD1()
  db.exec(`INSERT INTO users (id, email, password_hash, plan, created_at, updated_at, first_activity_alert_sent_at)
           VALUES ('u1', 'owner@example.com', 'x', 'pro', '2026-12-01', '2026-12-01', '2026-12-01')`)
  db.exec(`INSERT INTO sites (id, user_id, domain, name, created_at) VALUES ('s1', 'u1', 'a.example', 'A', '2026-12-01')`)

  const kv = new Map<string, string>()
  const ttls = new Map<string, number | undefined>()
  const counts: string[] = []
  const env = {
    DB: {
      ...d1,
      prepare(sql: string) {
        if (/COUNT\(\*\) as count FROM pageviews/i.test(sql)) counts.push(sql)
        return d1.prepare(sql)
      },
    },
    KV: {
      get: async (k: string) => kv.get(k) ?? null,
      put: async (k: string, v: string, o?: { expirationTtl?: number }) => { kv.set(k, v); ttls.set(k, o?.expirationTtl) },
    },
  }
  const ctx = { waitUntil: () => {}, passThroughOnException: () => {}, props: {} }
  const post = () => collect.request('/api/collect', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'User-Agent': 'Mozilla/5.0 Chrome/131.0', Origin: 'https://a.example', 'cf-connecting-ip': '203.0.113.7' },
    body: JSON.stringify({ site_id: 's1', path: '/', screen_width: 1920 }),
  }, env, ctx as never)

  assert.equal((await post()).status, 204)
  assert.equal((await post()).status, 204)
  assert.equal((await post()).status, 204)

  assert.equal(counts.length, 1, 'only the first, cold-cache hit should count the month')
  assert.equal(MONTHLY_USAGE_CACHE_TTL_SECONDS, 600)
  const key = [...ttls.keys()].find(k => k.startsWith('monthlyUsage:u1:'))
  assert.ok(key, 'monthly usage should be cached in KV')
  assert.equal(ttls.get(key!), 600)
})
