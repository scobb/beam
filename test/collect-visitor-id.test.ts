import test from 'node:test'
import assert from 'node:assert/strict'
import { createSqliteD1 } from './helpers/sqliteD1'
import { collect } from '../src/routes/collect'
import { resetSaltCacheForTests } from '../src/lib/visitorHash'
import { VISITOR_ID_FROM } from '../src/lib/visitorKey'

// Route-level check that /api/collect hashes cf-connecting-ip + User-Agent into
// visitor_id on both inserts (the hashing itself is covered in visitor-hash.test.ts).

const CHROME = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36'
const FIREFOX = 'Mozilla/5.0 (X11; Linux x86_64; rv:133.0) Gecko/20100101 Firefox/133.0'

function setup() {
  resetSaltCacheForTests()
  const { db, d1 } = createSqliteD1()
  db.exec(`INSERT INTO users (id, email, password_hash, plan, created_at, updated_at, first_activity_alert_sent_at)
           VALUES ('u1', 'owner@example.com', 'x', 'pro', '2026-12-01', '2026-12-01', '2026-12-01')`)
  db.exec(`INSERT INTO sites (id, user_id, domain, name, created_at) VALUES ('s1', 'u1', 'a.example', 'A', '2026-12-01')`)
  db.exec(`INSERT INTO sites (id, user_id, domain, name, created_at) VALUES ('s2', 'u1', 'b.example', 'B', '2026-12-01')`)
  const kv = new Map<string, string>()
  const env = {
    DB: d1,
    KV: { get: async (k: string) => kv.get(k) ?? null, put: async (k: string, v: string) => { kv.set(k, v) } },
  }
  const ctx = { waitUntil: () => {}, passThroughOnException: () => {}, props: {} }
  const post = (body: object, ip: string | null, ua = CHROME) => {
    const headers: Record<string, string> = { 'Content-Type': 'application/json', 'User-Agent': ua, Origin: (body as { site_id: string }).site_id === 's2' ? 'https://b.example' : 'https://a.example' }
    if (ip) headers['cf-connecting-ip'] = ip
    return collect.request('/api/collect', { method: 'POST', headers, body: JSON.stringify(body) }, env, ctx as never)
  }
  return { db, post, kv }
}

test('/api/collect stores the same visitor_id for one visitor\'s pageviews and events, and different ids otherwise', async () => {
  const { db, post } = setup()
  const pv = (site = 's1') => ({ site_id: site, path: '/', screen_width: 1920 })
  const statuses = [
    await post(pv(), '203.0.113.7'),
    await post({ ...pv(), path: '/pricing' }, '203.0.113.7'),
    await post(pv(), '198.51.100.9'),
    await post(pv(), '203.0.113.7', FIREFOX),
    await post(pv('s2'), '203.0.113.7'),
    await post({ type: 'event', site_id: 's1', event_name: 'cta_click', path: '/pricing', screen_width: 1920 }, '203.0.113.7'),
  ].map(r => r.status)
  assert.deepEqual(statuses, [204, 204, 204, 204, 204, 204])

  const ids = (db.prepare('SELECT visitor_id FROM pageviews ORDER BY id').all() as Array<{ visitor_id: string | null }>).map(r => r.visitor_id)
  const [home, pricing, otherIp, otherBrowser, otherSite] = ids
  assert.match(home ?? '', /^[0-9a-f]{16}$/)
  assert.equal(pricing, home)
  assert.equal(new Set([home, otherIp, otherBrowser, otherSite]).size, 4)

  const event = db.prepare('SELECT visitor_id FROM custom_events').get() as { visitor_id: string | null }
  assert.equal(event.visitor_id, home)

  const stored = JSON.stringify(db.prepare('SELECT * FROM pageviews').all())
  assert.ok(!stored.includes('203.0.113.7'), 'the IP must never be stored')
})

test('/api/collect stores a NULL visitor_id when there is no cf-connecting-ip', async () => {
  const { db, post } = setup()
  assert.equal((await post({ site_id: 's1', path: '/', screen_width: 1920 }, null)).status, 204)
  const row = db.prepare('SELECT visitor_id FROM pageviews').get() as { visitor_id: string | null }
  assert.equal(row.visitor_id, null)
})

// "Active now" counts the KV keys starting with active:<site>:.
test('"active now" counts by visitor hash from the switch date, and exactly as before until then', async (t) => {
  const SWITCH = Date.parse(VISITOR_ID_FROM)
  const pv = { site_id: 's1', path: '/', screen_width: 1920, language: 'en-US' }
  const OLD_KEY = 'active:s1:XX_Chrome_1920_en-US'
  const visit = async (now: number, ip: string | null) => {
    t.mock.timers.reset()
    t.mock.timers.enable({ apis: ['Date'], now })
    const { db, post, kv } = setup()
    // Two people who look the same to the old key; the first views two pages.
    for (const from of [ip, ip, ip && '198.51.100.9']) assert.equal((await post(pv, from)).status, 204)
    const ids = (db.prepare('SELECT DISTINCT visitor_id AS id FROM pageviews').all() as { id: string | null }[]).map(r => r.id)
    return { keys: [...kv.keys()].filter(k => k.startsWith('active:')).sort(), ids }
  }

  const before = await visit(SWITCH - 1, '203.0.113.7')
  assert.equal(before.ids.length, 2, 'hashes are stored before the switch, but not used')
  assert.deepEqual(before.keys, [OLD_KEY])

  const after = await visit(SWITCH, '203.0.113.7')
  assert.deepEqual(after.keys, after.ids.map(id => `active:s1:${id}`).sort())
  assert.equal(after.keys.length, 2)

  assert.deepEqual((await visit(SWITCH, null)).keys, [OLD_KEY], 'no hash: the old key still counts them')
})
