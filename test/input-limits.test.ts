import test from 'node:test'
import assert from 'node:assert/strict'
import { createJWT } from '../src/auth'
import { app } from '../src/index'
import { normalizeSiteDomain } from '../src/lib/siteDomain'
import { createSqliteD1 } from './helpers/sqliteD1'

async function setup() {
  const { db, d1 } = createSqliteD1()
  db.exec("INSERT INTO users (id, email, password_hash, plan, created_at, updated_at) VALUES ('u1', 'a@example.com', 'h', 'pro', 'x', 'x')")
  db.exec("INSERT INTO sites (id, user_id, domain, name, created_at) VALUES ('s1', 'u1', 'example.org', 'One', 'x')")
  const env = {
    DB: d1, BEAM_JWT_SECRET: 'test', PUBLIC_BASE_URL: 'https://beam-privacy.com',
    KV: { get: async () => null, put: async () => undefined },
  }
  const token = await createJWT({ sub: 'u1', email: 'a@example.com', plan: 'pro', exp: Math.floor(Date.now() / 1000) + 3600 }, 'test')
  const request = async (path: string, body?: BodyInit) => app.request(`https://beam-privacy.com${path}`, {
    method: body ? 'POST' : 'GET', body, headers: { cookie: `beam_session=${token}` },
  }, env, { waitUntil() {}, passThroughOnException() {} } as never)
  return { db, request }
}

test('a site name can have 100 characters and no more, and the form says why', async () => {
  const { db, request } = await setup()
  const add = async (name: string, extra = {}) =>
    (await request('/dashboard/sites', new URLSearchParams({ name, domain: 'shop.example.com', ...extra }))).headers.get('location')
  assert.match(await add('n'.repeat(100)) ?? '', /^\/dashboard\/sites\/[0-9a-f-]{36}$/)
  assert.equal(await add('n'.repeat(101)), '/dashboard/sites/new?error=name')
  assert.equal(await add('n'.repeat(101), { return_to: 'setup' }), '/dashboard/sites/new?error=name')
  assert.equal(db.prepare('SELECT MAX(LENGTH(name)) AS n FROM sites').get()!.n, 100)

  const form = await (await request('/dashboard/sites/new?error=name')).text()
  assert.match(form, /site name is too long[\s\S]*up to 100 characters/)
  assert.match(form, /name="name" required maxlength="100"/)
})

test('a domain is at most the 253 characters DNS allows', () => {
  const long = `${'a'.repeat(50)}.`.repeat(4)
  assert.equal(normalizeSiteDomain(`${long}${'b'.repeat(45)}.com`)?.length, 253)
  assert.equal(normalizeSiteDomain(`${long}${'b'.repeat(46)}.com`), null)
})

test('signup refuses an email address over 254 characters', async () => {
  const { db, request } = await setup()
  const signup = (length: number) => request('/api/auth/signup', JSON.stringify({ email: `${'e'.repeat(length - 12)}@example.org`, password: 'long-enough' }))
  const refused = await signup(255)
  assert.equal(refused.status, 400)
  assert.deepEqual(await refused.json(), { error: 'Email address is too long' })
  assert.equal((await signup(254)).status, 200)
  assert.equal(db.prepare('SELECT MAX(LENGTH(email)) AS n FROM users').get()!.n, 254)
})

test('a very long import file name is cut, and the import still works', async () => {
  const { db, request } = await setup()
  for (const [vendor, field] of [['google-analytics', 'ga_csv'], ['plausible', 'plausible_csv'], ['fathom', 'fathom_csv']]) {
    const body = new FormData()
    body.append(field!, new File([''], `${'f'.repeat(5000)}.csv`, { type: 'text/csv' }))
    assert.equal((await request(`/dashboard/sites/s1/imports/${vendor}`, body)).status, 302)
  }
  const names = db.prepare('SELECT LENGTH(input_filename) AS n FROM import_jobs').all().map(r => r.n)
  assert.deepEqual(names, [200, 200, 200])
})
