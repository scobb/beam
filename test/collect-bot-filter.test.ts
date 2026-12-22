import test from 'node:test'
import assert from 'node:assert/strict'
import { createSqliteD1 } from './helpers/sqliteD1'
import { collect } from '../src/routes/collect'
import { classifyCollectRequest } from '../src/lib/collectBotFilter'
import { resetSaltCacheForTests } from '../src/lib/visitorHash'

const CHROME = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36'
const HEADLESS = CHROME.replace('Chrome/', 'HeadlessChrome/')
const GOOGLEBOT = 'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; Googlebot/2.1; +http://www.google.com/bot.html) Chrome/143.0.0.0 Safari/537.36'

const classify = (headers: Record<string, string>, cf?: object) => {
  const req = new Request('https://beam-privacy.com/api/collect', { method: 'POST', headers })
  if (cf) Object.defineProperty(req, 'cf', { value: cf })
  return classifyCollectRequest(req)
}

// Every one of these is a person. A new pattern that matches any of them loses data.
const REAL_BROWSERS = [
  CHROME,
  CHROME + ' Edg/143.0.0.0',
  CHROME + ' OPR/125.0.0.0',
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.1 Safari/605.1.15',
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.1 Mobile/15E148 Safari/604.1',
  'Mozilla/5.0 (X11; Linux x86_64; rv:146.0) Gecko/20100101 Firefox/146.0',
  'Mozilla/5.0 (X11; Ubuntu; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Ubuntu Chromium/143.0.0.0 Chrome/143.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Linux; Android 9; CUBOT) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36',
  'Mozilla/5.0 (Linux; Android 9; CUBOT_NOTE_S Build/PPR1) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36',
  'Mozilla/5.0 (Linux; Android 11; Cubot-X30) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36',
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 [FBAN/FBIOS;FBAV/500.0;FBDV/iPhone15,2]',
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) GSA/390.0 Mobile/15E148 Safari/604.1',
  'Mozilla/5.0 (Linux; Android 14; SM-S918B) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/28.0 Chrome/130.0.0.0 Mobile Safari/537.36',
  'Mozilla/5.0 (Linux; Android 13; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/120.0 Mobile Safari/537.36 MicroMessenger/8.0',
  'Mozilla/5.0 (Linux; Android 14; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Mobile DuckDuckGo/5 Safari/537.36',
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) SomeApp/1.0 Chrome/130.0.0.0 Electron/33.0.0 Safari/537.36',
  'Opera/9.80 (Android; Opera Mini/36.2/191.0; U; en) Presto/2.12.423 Version/12.16',
  'some browser nobody has heard of',
]

test('real browsers are never flagged', () => {
  for (const ua of REAL_BROWSERS) assert.equal(classify({ 'User-Agent': ua, Origin: 'https://a.example' }), null, ua)
  // Sandboxed frames send a literal "null" Origin.
  assert.equal(classify({ 'User-Agent': CHROME, Origin: 'null' }), null)
})

test('self-declared bots, headless browsers and Cloudflare-verified bots are recognised', () => {
  const origin = { Origin: 'https://a.example' }
  for (const ua of [
    GOOGLEBOT,
    'Mozilla/5.0 (compatible; bingbot/2.0; +http://www.bing.com/bingbot.htm) Chrome/130.0 Safari/537.36',
    'Mozilla/5.0 (compatible; AhrefsBot/7.0; +http://ahrefs.com/robot/)',
    'Mozilla/5.0 (Linux; Android 5.0) AppleWebKit/537.36 (KHTML, like Gecko) Mobile Safari/537.36 (compatible; Bytespider; spider-feedback@bytedance.com)',
    'Mozilla/5.0 (compatible; Baiduspider-render/2.0; +http://www.baidu.com/search/spider.html)',
  ]) assert.equal(classify({ ...origin, 'User-Agent': ua }), 'declared_bot', ua)
  assert.equal(classify({ ...origin, 'User-Agent': HEADLESS }), 'headless_browser')
  assert.equal(classify({ ...origin, 'User-Agent': CHROME, 'sec-ch-ua': '"HeadlessChrome";v="143", "Not A(Brand";v="24"' }), 'headless_browser')
  assert.equal(classify({ ...origin, 'User-Agent': CHROME }, { verifiedBotCategory: 'Search Engine Crawler' }), 'verified_bot')
  assert.equal(classify({ ...origin, 'User-Agent': CHROME }, { verifiedBotCategory: '' }), null)
})

function setup(vars: { COLLECT_BOT_FILTER?: string } = {}, writeDataPoint?: (p: unknown) => void) {
  resetSaltCacheForTests()
  const { db, d1 } = createSqliteD1()
  db.exec(`INSERT INTO users (id, email, password_hash, plan, created_at, updated_at, first_activity_alert_sent_at)
           VALUES ('u1', 'owner@example.com', 'x', 'free', '2026-12-01', '2026-12-01', '2026-12-01')`)
  db.exec(`INSERT INTO sites (id, user_id, domain, name, created_at) VALUES ('s1', 'u1', 'a.example', 'A', '2026-12-01')`)
  const kv = new Map<string, string>()
  const points: Array<{ indexes: string[]; blobs: string[] }> = []
  const env = {
    DB: d1,
    KV: { get: async (k: string) => kv.get(k) ?? null, put: async (k: string, v: string) => { kv.set(k, v) } },
    COLLECT_BOTS: { writeDataPoint: writeDataPoint ?? ((p: never) => { points.push(p) }) },
    ...vars,
  }
  const ctx = { waitUntil: () => {}, passThroughOnException: () => {}, props: {} }
  const post = async (headers: Record<string, string>, body: object = {}) => (await collect.request('/api/collect', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'cf-connecting-ip': '203.0.113.7', ...headers },
    body: JSON.stringify({ site_id: 's1', path: '/secret-path', screen_width: 1920, ...body }),
  }, env, ctx as never)).status
  const stored = (table = 'pageviews') => (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n
  return { post, stored, points, kv }
}

const BOT = { 'User-Agent': GOOGLEBOT, Origin: 'https://a.example' }
const PERSON = { 'User-Agent': CHROME, Origin: 'https://a.example' }

test('by default a bot hit is counted as would_drop and still stored', async () => {
  // Only the exact word turns dropping on.
  for (const mode of [undefined, 'report', 'true', 'ENFORCE']) {
    const { post, stored, points } = setup({ COLLECT_BOT_FILTER: mode })
    assert.equal(await post(BOT), 204)
    assert.equal(await post(PERSON), 204)
    assert.equal(stored(), 2, `mode ${mode}`)
    assert.deepEqual(points, [{ indexes: ['s1'], blobs: ['declared_bot', 'would_drop', 'pageview', 'Chrome'], doubles: [1] }])
  }
})

test('enforce drops bot pageviews and events before the plan limits, and keeps people', async () => {
  const { post, stored, points, kv } = setup({ COLLECT_BOT_FILTER: 'enforce' })
  assert.equal(await post(BOT), 204)
  assert.equal(await post(BOT, { type: 'event', event_name: 'x' }), 204)
  assert.equal(stored(), 0)
  assert.equal(stored('custom_events'), 0)
  assert.equal(kv.size, 0, 'a dropped hit must not touch the usage limits')
  assert.deepEqual(points.map(p => p.blobs.slice(1, 3)), [['dropped', 'pageview'], ['dropped', 'event']])

  assert.equal(await post(PERSON), 204)
  assert.equal(stored(), 1)
})

test('enforce never drops a hit for a missing Origin, a missing User-Agent or a script client', async () => {
  const { post, stored, points } = setup({ COLLECT_BOT_FILTER: 'enforce' })
  await post({ 'User-Agent': CHROME })
  await post({ Origin: 'https://a.example' })
  await post({ 'User-Agent': 'python-requests/2.32', Origin: 'https://a.example' })
  assert.equal(stored(), 3)
  assert.deepEqual(points.map(p => p.blobs.slice(0, 2)), [
    ['no_origin', 'observed'], ['no_user_agent', 'observed'], ['http_client', 'observed'],
  ])
})

test('the count holds no IP, User-Agent or path, and a failing write loses nothing', async () => {
  const ok = setup()
  await ok.post(BOT)
  assert.doesNotMatch(JSON.stringify(ok.points), /203\.0\.113|Googlebot|secret-path/)

  const broken = setup({}, () => { throw new Error('down') })
  assert.equal(await broken.post(BOT), 204)
  assert.equal(broken.stored(), 1)
})
