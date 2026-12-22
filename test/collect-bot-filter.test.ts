import test from 'node:test'
import assert from 'node:assert/strict'
import { createSqliteD1 } from './helpers/sqliteD1'
import { collect } from '../src/routes/collect'
import { classifyCollectRequest, CRAWLER_CATEGORIES, CRAWLER_NAMES, HEADLESS_NAMES } from '../src/lib/collectBotFilter'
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
  // Phones sold with "bot" or "spider" in the name.
  ...['VR BOT 552', 'VR BOT 552 PLUS', 'M BOT 551 Build/MRA58K', 'B BOT 550 Build/MRA58K; wv', 'POWER BOT', 'POWER BOT Build/MRA58K',
    'ID bot 53+', 'C Bot Tab 100', 'M bot tab 10', 'M_bot_54', 'M BOT', 'IDbot553', 'Spider 8', 'SPIDER 10', 'Spider_A10', 'SPIDER',
  ].map(model => `Mozilla/5.0 (Linux; Android 6.0; ${model}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Mobile Safari/537.36`),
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

const ORIGIN = { Origin: 'https://a.example' }
const BOT = { 'User-Agent': GOOGLEBOT, Origin: 'https://a.example' }
const PERSON = { 'User-Agent': CHROME, Origin: 'https://a.example' }

// Written out here as well, so removing one from the filter fails.
const EXPECTED_CRAWLERS = [
  'Googlebot', 'AdsBot-Google', 'Storebot-Google', 'Mediapartners-Google', 'GoogleOther', 'Google-InspectionTool',
  'bingbot', 'BingPreview', 'Yahoo! Slurp', 'DuckDuckBot', 'YandexBot', 'YandexRenderResourcesBot', 'Baiduspider',
  'Baiduspider-render', 'Sogou web spider', 'SeznamBot', 'Applebot', 'PetalBot', 'Bytespider', 'Amazonbot', 'GPTBot',
  'OAI-SearchBot', 'ClaudeBot', 'PerplexityBot', 'CCBot', 'meta-externalagent', 'facebookexternalhit', 'Twitterbot',
  'LinkedInBot', 'AhrefsBot', 'AhrefsSiteAudit', 'SemrushBot', 'SiteAuditBot', 'DataForSeoBot', 'MJ12bot', 'DotBot',
  'BLEXBot', 'Screaming Frog SEO Spider', 'Chrome-Lighthouse', 'UptimeRobot',
]
const EXPECTED_HEADLESS = ['HeadlessChrome', 'PhantomJS', 'SlimerJS', 'HtmlUnit', 'jsdom']
const EXPECTED_CATEGORIES = [
  'Search Engine Crawler', 'Search Engine Optimization', 'AI Crawler', 'Advertising & Marketing',
  'Monitoring & Analytics', 'Page Preview', 'Feed Fetcher', 'Aggregator', 'Archiver',
]

test('every named crawler, headless browser and crawler category is recognised', () => {
  // Both ways, so adding one means deciding it here too.
  assert.deepEqual([...CRAWLER_NAMES].sort(), [...EXPECTED_CRAWLERS].sort())
  assert.deepEqual([...HEADLESS_NAMES].sort(), [...EXPECTED_HEADLESS].sort())
  assert.deepEqual([...CRAWLER_CATEGORIES].sort(), [...EXPECTED_CATEGORIES].sort())

  for (const name of EXPECTED_CRAWLERS) {
    for (const ua of [`Mozilla/5.0 (compatible; ${name}/2.0) Chrome/143.0 Safari/537.36`, `Mozilla/5.0 (compatible; ${name}; x) Chrome/143.0`, `${name}/1.0`]) {
      assert.equal(classify({ ...ORIGIN, 'User-Agent': ua }), 'known_crawler', ua)
    }
  }
  for (const name of EXPECTED_HEADLESS) assert.equal(classify({ ...ORIGIN, 'User-Agent': `Mozilla/5.0 ${name}/1.0 Safari/537.36` }), 'headless_browser', name)
  for (const verifiedBotCategory of EXPECTED_CATEGORIES) assert.equal(classify(PERSON, { verifiedBotCategory }), 'verified_crawler', verifiedBotCategory)

  assert.equal(classify(BOT), 'known_crawler')
  assert.equal(classify({ ...ORIGIN, 'User-Agent': HEADLESS }), 'headless_browser')
  assert.equal(classify({ ...PERSON, 'sec-ch-ua': '"HeadlessChrome";v="143", "Not A(Brand";v="24"' }), 'headless_browser')
  assert.equal(classify({ ...PERSON, 'sec-ch-ua': '"Google Chrome";v="143", "Not A(Brand";v="24"' }), null)
  assert.equal(classify(PERSON, { verifiedBotCategory: '' }), null)
  // A longer name that only starts the same way is something else.
  assert.equal(classify({ ...ORIGIN, 'User-Agent': 'Applebotics/1.0' }), null)
})

test('script clients are recognised', () => {
  for (const name of ['curl', 'Wget', 'python-requests', 'aiohttp', 'Go-http-client', 'okhttp', 'Java', 'axios', 'node', 'undici', 'Ruby', 'GuzzleHttp', 'libwww-perl', 'PostmanRuntime']) {
    assert.equal(classify({ ...ORIGIN, 'User-Agent': `${name}/1.0` }), 'http_client', name)
  }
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
  const post = async (headers: Record<string, string>, body: object = {}, verifiedBotCategory?: string) => {
    const req = new Request('https://beam-privacy.com/api/collect', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'cf-connecting-ip': '203.0.113.7', ...headers },
      body: JSON.stringify({ site_id: 's1', path: '/secret-path', screen_width: 1920, ...body }),
    })
    if (verifiedBotCategory) Object.defineProperty(req, 'cf', { value: { verifiedBotCategory } })
    return (await collect.fetch(req, env as never, ctx as never)).status
  }
  const stored = (table = 'pageviews') => (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n
  return { post, stored, points, kv }
}

test('by default a bot hit is counted as would_drop and still stored', async () => {
  // Only the exact word turns dropping on.
  for (const mode of [undefined, 'report', 'true', 'ENFORCE']) {
    const { post, stored, points } = setup({ COLLECT_BOT_FILTER: mode })
    assert.equal(await post(BOT), 204)
    assert.equal(await post(PERSON), 204)
    assert.equal(stored(), 2, `mode ${mode}`)
    assert.deepEqual(points, [{ indexes: ['s1'], blobs: ['known_crawler', 'would_drop', 'pageview', 'Chrome', ''], doubles: [1] }])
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

test('enforce keeps and records everything that is not a known crawler', async () => {
  const cases: Array<[string, Record<string, string>, string?]> = [
    ['no_origin', { 'User-Agent': CHROME }],
    ['no_user_agent', ORIGIN],
    ['http_client', { ...ORIGIN, 'User-Agent': 'python-requests/2.32' }],
    // A customer's own server may send events under any name.
    ['unlisted_bot', { ...ORIGIN, 'User-Agent': 'acme-bot/1' }],
    ['unlisted_bot', { ...ORIGIN, 'User-Agent': 'ChatBot/2.0' }],
    ['unlisted_bot', { ...ORIGIN, 'User-Agent': 'my-Googlebot/1.0' }],
    ['unlisted_bot', { ...ORIGIN, 'User-Agent': 'acme-crawler' }],
    // Fetches made because a person asked.
    ['unlisted_bot', { ...ORIGIN, 'User-Agent': 'Mozilla/5.0 (compatible; ChatGPT-User/1.0; +https://openai.com/bot)' }],
    ['verified_other', PERSON, 'Agent'],
    ['verified_other', PERSON, 'AI Assistant'],
    ['verified_other', { ...ORIGIN, 'User-Agent': HEADLESS }, 'Agent'],
    ['verified_other', PERSON, 'A category added next year'],
  ]
  for (const [reason, headers, category] of cases) {
    const { post, stored, points } = setup({ COLLECT_BOT_FILTER: 'enforce' })
    assert.equal(await post(headers, {}, category), 204)
    const label = `${reason} ${headers['User-Agent']} ${category}`
    assert.equal(stored(), 1, label)
    assert.deepEqual(points.map(p => [p.blobs[0], p.blobs[1], p.blobs[4]]), [[reason, 'observed', category ?? '']], label)
  }
})

test('enforce drops a verified crawler and records its category', async () => {
  const { post, stored, points } = setup({ COLLECT_BOT_FILTER: 'enforce' })
  await post(PERSON, {}, 'Search Engine Crawler')
  assert.equal(stored(), 0)
  assert.deepEqual(points[0]?.blobs, ['verified_crawler', 'dropped', 'pageview', 'Chrome', 'Search Engine Crawler'])
})

test('the count holds no IP, User-Agent or path, and a failing write loses nothing', async () => {
  const ok = setup()
  await ok.post(BOT)
  assert.doesNotMatch(JSON.stringify(ok.points), /203\.0\.113|Googlebot|secret-path/)

  const broken = setup({}, () => { throw new Error('down') })
  assert.equal(await broken.post(BOT), 204)
  assert.equal(broken.stored(), 1)
})
