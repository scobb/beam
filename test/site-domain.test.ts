import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { app } from '../src/index'
import { createJWT } from '../src/auth'
import { normalizeSiteDomain } from '../src/lib/siteDomain'
import { createSqliteD1 } from './helpers/sqliteD1'

/**
 * 2 of 8 free signups typed their email address into the Domain field. Collect
 * matches the page's Origin against the stored domain, so those sites could
 * never receive a pageview, and nothing said why.
 */

test('normalizeSiteDomain keeps the hostname of anything that can be a website', () => {
  const ok: Array<[string, string]> = [
    ['example.com', 'example.com'],
    ['  Example.COM ', 'example.com'],
    ['https://www.example.com/', 'www.example.com'],
    ['http://shop.example.co.uk/blog?x=1#top', 'shop.example.co.uk'],
    ['example.com:8080', 'example.com'],
    ['example.com.', 'example.com'],
    ['café.fr', 'xn--caf-dma.fr'],
    ['my-site.carrd.co', 'my-site.carrd.co'],
    ['https://example.com/@user', 'example.com'],
    ['example.com/path?x=a@b', 'example.com'],
  ]
  for (const [input, expected] of ok) assert.equal(normalizeSiteDomain(input), expected, input)
})

test('normalizeSiteDomain rejects emails, spaces, bare names and IPs', () => {
  for (const input of [
    '', 'someone@gmail.com', 'mailto:someone@gmail.com', 'my site.com', 'localhost',
    'mysite', '192.168.1.1', '*.example.com', 'https://user:pass@example.com', '[::1]', 'example.c', 'exa_mple.com', '-bad.com', 'example.123',
  ]) {
    assert.equal(normalizeSiteDomain(input), null, input)
  }
})

const JWT_SECRET = 'jwt_test'

async function setup(t: TestContext) {
  const { db, d1 } = createSqliteD1()
  const now = new Date().toISOString()
  db.prepare("INSERT INTO users (id, email, password_hash, plan, created_at, updated_at) VALUES ('u1', 'owner@gmail.com', 'x', 'free', ?, ?)").run(now, now)
  const kv = { get: async () => null, put: async () => undefined, list: async () => ({ keys: [] }), delete: async () => undefined }
  const env = { DB: d1, KV: kv, BEAM_JWT_SECRET: JWT_SECRET, PUBLIC_BASE_URL: 'https://beam-privacy.com' }
  const token = await createJWT({ sub: 'u1', email: 'owner@gmail.com', plan: 'free' }, JWT_SECRET)
  const realFetch = globalThis.fetch
  globalThis.fetch = (async () => new Response('{}', { status: 200 })) as typeof fetch
  t.after(() => { globalThis.fetch = realFetch })

  // Site creation sends its activation alert from waitUntil.
  const executionCtx = { waitUntil: () => undefined, passThroughOnException: () => undefined, props: {} }
  const createSite = (fields: Record<string, string>) =>
    app.request('https://beam-privacy.com/dashboard/sites', {
      method: 'POST',
      headers: { cookie: `beam_session=${token}`, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(fields).toString(),
    }, env, executionCtx)
  const get = (path: string) =>
    app.request(`https://beam-privacy.com${path}`, { headers: { cookie: `beam_session=${token}` } }, env)
  const sites = () => db.prepare('SELECT domain FROM sites WHERE user_id = ?').all('u1') as Array<{ domain: string }>
  return { createSite, get, sites }
}

test('an email address in the Domain field is refused with an explanation', async (t) => {
  const { createSite, get, sites } = await setup(t)

  const res = await createSite({ name: 'My site', domain: 'someone@gmail.com' })
  assert.equal(res.status, 302)
  assert.equal(res.headers.get('location'), '/dashboard/sites/new?error=domain')
  assert.deepEqual(sites(), [])

  const page = await (await get('/dashboard/sites/new?error=domain')).text()
  assert.match(page, /data-error="domain"/)
  assert.match(page, /not an email address/)
})

test('from onboarding, a bad domain returns to setup with the error and the campaign params', async (t) => {
  const { createSite, get, sites } = await setup(t)

  const res = await createSite({ name: 'My site', domain: 'someone@gmail.com', return_to: 'setup', intent: 'pro' })
  const location = res.headers.get('location') ?? ''
  assert.match(location, /^\/dashboard\/setup\?/)
  assert.match(location, /error=domain/)
  assert.match(location, /intent=pro/)
  assert.deepEqual(sites(), [])

  const page = await (await get(location)).text()
  assert.match(page, /data-error="domain"/)
})

test('a pasted URL is stored as its hostname', async (t) => {
  const { createSite, sites } = await setup(t)

  const res = await createSite({ name: 'My site', domain: 'https://Lilee.example.com/about' })
  assert.equal(res.status, 302)
  assert.deepEqual(sites().map(s => s.domain), ['lilee.example.com'])
})

test('setup needs only the address, uses it as the name, and keeps the campaign params', async (t) => {
  const { createSite, get, sites } = await setup(t)
  // A new account's overview is a welcome that leads here, not an empty list.
  const welcome = await (await get('/dashboard')).text()
  assert.match(welcome, /Welcome to Beam[\s\S]*Add your site[\s\S]*Paste the snippet[\s\S]*See your traffic[\s\S]*href="\/dashboard\/setup"/)
  assert.doesNotMatch(welcome, /No sites yet/)

  const form = await (await get('/dashboard/setup?intent=pro&offer=launch-2026')).text()
  assert.doesNotMatch(form, /name="name"/)

  const bad = await createSite({ domain: 'someone@gmail.com', return_to: 'setup', intent: 'pro', offer: 'launch-2026' })
  assert.equal(bad.headers.get('location'), '/dashboard/setup?intent=pro&offer=launch-2026&error=domain')
  assert.deepEqual(sites(), [])

  const res = await createSite({ domain: 'https://Shop.example.com/', return_to: 'setup', intent: 'pro', offer: 'launch-2026' })
  const location = res.headers.get('location') ?? ''
  assert.match(location, /^\/dashboard\/setup\?site=[0-9a-f-]+&intent=pro&offer=launch-2026$/)
  const page = await (await get(location)).text()
  assert.match(page, /Step 1 complete/)
  assert.match(page, /href="\/dashboard\/billing\?offer=launch-2026"/)

  // The overview's checklist leads back to this site's snippet.
  const siteId = new URL(location, 'https://x').searchParams.get('site')
  assert.ok((await (await get('/dashboard')).text()).includes(`href="/dashboard/setup?site=${siteId}"`))
})
