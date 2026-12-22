import test from 'node:test'
import assert from 'node:assert/strict'
import { Script } from 'node:vm'
import { app } from '../src/index'
import { createJWT } from '../src/auth'
import { createSqliteD1 } from './helpers/sqliteD1'

// Page scripts live inside template literals, so `\'` reaches the browser as a
// bare `'`. One such apostrophe broke the whole /switch calculator (2026-12-07),
// and an apostrophe in a site name disabled the "Delete Site" confirmation.

function decodeAttribute(value: string): string {
  return value.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&')
}

/** Syntax errors in a page's inline scripts and on* handlers. */
function scriptErrors(path: string, html: string): { parsed: number; errors: string[] } {
  const sources: string[] = []
  for (const [, attrs = '', code = ''] of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
    if (/\ssrc=|\stype=["']?application\/(ld\+)?json/i.test(attrs) || !code.trim()) continue
    sources.push(code)
  }
  const markup = html.replace(/<script\b[\s\S]*?<\/script>/gi, '')
  for (const [, code = ''] of markup.matchAll(/\son[a-z]+="([^"]*)"/gi)) {
    sources.push(`(function (event) {${decodeAttribute(code)}\n})`)
  }
  const errors: string[] = []
  for (const source of sources) {
    try { new Script(source) } catch (err) { errors.push(`${path}: ${(err as Error).message}`) }
  }
  return { parsed: sources.length, errors }
}

test('inline scripts on sitemap-backed public pages parse', async () => {
  const env = { PUBLIC_BASE_URL: 'https://beam-privacy.com' }
  const xml = await (await app.request('http://localhost/sitemap.xml', {}, env)).text()
  const paths = [...new Set([...xml.matchAll(/<loc>https?:\/\/[^/<]+([^<]*)<\/loc>/g)].map(m => m[1] || '/'))]
  assert.ok(paths.includes('/switch'))

  const broken: string[] = []
  let parsed = 0
  for (const path of [...paths, '/signup', '/login']) {
    const res = await app.request(`http://localhost${path}`, {}, env)
    assert.equal(res.status, 200, path)
    const result = scriptErrors(path, await res.text())
    parsed += result.parsed
    broken.push(...result.errors)
  }
  assert.ok(parsed > 0)
  assert.deepEqual(broken, [])
})

const SITE_NAME = `Bob's "Blog" <b>&amp;`

async function dashboardPages(siteName = SITE_NAME, visitorText = "/bob's-page") {
  const { db, d1 } = createSqliteD1()
  const now = new Date().toISOString()
  db.prepare("INSERT INTO users (id, email, password_hash, plan, created_at, updated_at) VALUES ('u1', 'owner@gmail.com', 'x', 'pro', ?, ?)").run(now, now)
  db.prepare("INSERT INTO users (id, email, password_hash, plan, created_at, updated_at) VALUES ('new', 'new@gmail.com', 'x', 'free', ?, ?)").run(now, now)
  db.prepare("INSERT INTO sites (id, user_id, domain, name, public, created_at) VALUES ('s1', 'u1', 'bob.example', ?, 1, ?)").run(siteName, now)
  // Anyone can send these through /api/collect, so treat every text field as hostile.
  const v = visitorText
  db.prepare(`INSERT INTO pageviews (site_id, path, referrer, country, device_type, browser, language, utm_source, utm_medium, utm_campaign, timestamp)
              VALUES ('s1', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(v, v, v, v, v, v, v, v, v, now)
  db.prepare("INSERT INTO custom_events (site_id, event_name, properties, path, referrer, timestamp) VALUES ('s1', ?, ?, ?, ?, ?)")
    .run(v, JSON.stringify({ [v]: v }), v, v, now)
  // Attribution comes from a visitor's first URL; import details from their CSV.
  db.prepare("UPDATE users SET first_touch_ref = ?, first_touch_utm_source = ?, first_touch_utm_medium = ?, first_touch_utm_campaign = ?, first_touch_referrer_host = ?, first_touch_landing_path = ?, first_touch_offer_code = ?")
    .run(v, v, v, v, v, v, v)
  for (const source of ['google_analytics', 'plausible', 'fathom']) {
    db.prepare("INSERT INTO import_jobs (id, site_id, user_id, source, status, input_filename, error_message, created_at, updated_at) VALUES (?, 's1', 'u1', ?, 'failed', ?, ?, ?, ?)")
      .run(source, source, v, v, now, now)
  }
  db.prepare("INSERT INTO goals (id, site_id, name, match_pattern, created_at) VALUES ('g1', 's1', ?, '/thanks', ?)").run(`${siteName} goal`, now)
  const kv = { get: async () => null, put: async () => undefined, list: async () => ({ keys: [] }), delete: async () => undefined }
  const env = { DB: d1, KV: kv, BEAM_JWT_SECRET: 'jwt_test', PUBLIC_BASE_URL: 'https://beam-privacy.com', OWNER_EMAILS: 'owner@gmail.com' }
  const owner = await createJWT({ sub: 'u1', email: 'owner@gmail.com', plan: 'pro' }, 'jwt_test')
  const newUser = await createJWT({ sub: 'new', email: 'new@gmail.com', plan: 'free' }, 'jwt_test')
  const executionCtx = { waitUntil: () => undefined, passThroughOnException: () => undefined, props: {} }
  return async (path: string) => {
    // Setup redirects anyone who already has a site.
    const token = path === '/dashboard/setup' ? newUser : owner
    const res = await app.request(`https://beam-privacy.com${path}`, { headers: { cookie: `beam_session=${token}` } }, env, executionCtx)
    assert.equal(res.status, 200, path)
    return res.text()
  }
}

const SITE_PAGES = [
  '/dashboard', '/dashboard/setup', '/dashboard/setup?site=s1', '/dashboard/acquisition', '/dashboard/launch', '/dashboard/sites', '/dashboard/sites/new',
  '/dashboard/sites/s1', '/dashboard/sites/s1/migrate', '/dashboard/sites/s1/goals', '/dashboard/sites/s1/analytics',
  '/dashboard/settings', '/dashboard/billing', '/public/s1', '/embed/s1',
]

test('inline scripts on dashboard pages parse when names contain quotes', async () => {
  const get = await dashboardPages()
  const broken: string[] = []
  const counts = new Map<string, number>()
  for (const path of SITE_PAGES) {
    const { parsed, errors } = scriptErrors(path, await get(path))
    counts.set(path, parsed)
    broken.push(...errors)
  }
  assert.deepEqual(broken, [])
  // Settings has only the layout's own scripts. Pages with their own must show
  // more, or this test has stopped finding what it is meant to check.
  const layoutOnly = counts.get('/dashboard/settings') ?? 0
  assert.ok(layoutOnly > 0)
  for (const path of ['/dashboard/setup?site=s1', '/dashboard/sites/s1', '/dashboard/sites/s1/analytics']) {
    assert.ok((counts.get(path) ?? 0) > layoutOnly, `${path}: its own scripts were not found`)
  }
})

test('site names, visitor-supplied text and query strings never reach a page as markup', async () => {
  // Closes a title and a script, then has a quote that would end an attribute
  // and a tag. Unescaped, one of the `raw` patterns below survives. Each source
  // has its own label so one can't stand in for another.
  const hostile = (label: string) => `</title></script>${label}"${label}<xss>`
  const raw = /(site|visit|query)"\1|<xss>/
  const shown = (label: string) => new RegExp(`${label}&quot;${label}&lt;xss&gt;`)
  const get = await dashboardPages(hostile('site'), hostile('visit'))
  const q = encodeURIComponent(hostile('query'))
  const reflected = [
    ...['page', 'referrer', 'country', 'browser', 'device', 'channel', 'range'].flatMap(key =>
      [`/dashboard/sites/s1/analytics?${key}=${q}`, `/public/s1?${key}=${q}`]),
    ...['google_analytics', 'plausible', 'fathom'].flatMap(source => ['success', 'error'].map(status =>
      `/dashboard/sites/s1/migrate?import_source=${source}&import_status=${status}&import_message=${q}`)),
    `/dashboard/setup?site=s1&offer=${q}`, `/dashboard/sites/new?error=${q}`, `/dashboard/sites/s1/goals?error=${q}`,
    `/dashboard/acquisition?range=${q}`, `/dashboard/launch?range=${q}`,
  ]
  const injected: string[] = []
  for (const path of [...SITE_PAGES, ...reflected, '/dashboard/sites/s1/event-properties', '/public/s1/event-properties']) {
    const html = await get(path)
    const at = html.search(raw)
    if (at !== -1) injected.push(`${path}: ${html.slice(Math.max(0, at - 60), at + 12)}`)
  }
  assert.deepEqual(injected, [])

  // Each source really was on the pages, in escaped form.
  assert.match(await get('/dashboard/sites/s1'), /<title>&lt;\/title&gt;/)
  for (const path of ['/dashboard/sites/s1/analytics', '/public/s1', '/dashboard/sites/s1/migrate', '/dashboard/acquisition?include_internal=1', '/dashboard/launch?include_internal=1']) {
    assert.match(await get(path), shown('visit'), path)
  }
  assert.match(await get(`/dashboard/sites/s1/analytics?page=${q}`), shown('query'))
  assert.match(await get(`/dashboard/sites/s1/migrate?import_source=plausible&import_status=error&import_message=${q}`), shown('query'))
})

test('Delete Site asks for confirmation and names the site, whatever its name contains', async () => {
  const html = await (await dashboardPages())('/dashboard/sites/s1')
  const form = html.match(/<form[^>]*action="\/dashboard\/sites\/s1\/delete"[^>]*>/)?.[0] ?? ''
  const handler = decodeAttribute(form.match(/\sonsubmit="([^"]*)"/)?.[1] ?? '')
  const message = decodeAttribute(form.match(/\sdata-confirm="([^"]*)"/)?.[1] ?? '')
  const asked: string[] = []
  const result = new Function('confirm', handler).call({ dataset: { confirm: message } }, (m: string) => { asked.push(m); return false })
  assert.equal(result, false, 'declining must cancel the delete')
  assert.deepEqual(asked, [`Delete ${SITE_NAME}? This cannot be undone.`])
})
