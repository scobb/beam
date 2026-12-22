import test from 'node:test'
import assert from 'node:assert/strict'
import { app } from '../src/index'
import { createJWT } from '../src/auth'
import { isOwner } from '../src/lib/owner'
import { createSqliteD1 } from './helpers/sqliteD1'

// /dashboard/acquisition and /dashboard/launch report on every Beam user, and
// were open to anyone with an account until 2026-12-21.

const FUNNEL_PAGES = ['/dashboard/acquisition', '/dashboard/launch']
const NAV_LINK = /href="\/dashboard\/(acquisition|launch)"/

test('isOwner matches listed emails only, and nobody when unset', () => {
  const owner = { email: 'owner@example.com' }
  assert.equal(isOwner({ OWNER_EMAILS: 'someone@example.com, owner@example.com ' }, owner), true)
  assert.equal(isOwner({ OWNER_EMAILS: 'not-owner@example.com' }, owner), false)
  assert.equal(isOwner({ OWNER_EMAILS: 'owner@example.com.evil.test' }, owner), false)
  // Signup treats these as different addresses, so they can be other people.
  for (const email of ['Owner@example.com', 'OWNER@EXAMPLE.COM', ' owner@example.com', 'owner@example.com ']) {
    assert.equal(isOwner({ OWNER_EMAILS: 'owner@example.com' }, { email }), false, JSON.stringify(email))
  }
  assert.equal(isOwner({}, owner), false)
  for (const list of ['', ' ', ',', 'a@example.com,']) {
    assert.equal(isOwner({ OWNER_EMAILS: list }, { email: '' }), false, `empty email against ${JSON.stringify(list)}`)
  }
})

async function setup(ownerEmails?: string) {
  const { db, d1 } = createSqliteD1()
  const now = new Date().toISOString()
  for (const [id, plan] of [['owner', 'free'], ['customer', 'pro']] as const) {
    db.prepare("INSERT INTO users (id, email, password_hash, plan, created_at, updated_at, first_touch_utm_source) VALUES (?, ?, 'x', ?, ?, ?, ?)")
      .run(id, `${id}@gmail.com`, plan, now, now, `source-of-${id}`)
  }
  const kv = { get: async () => null, put: async () => undefined, list: async () => ({ keys: [] }) }
  const env = { DB: d1, KV: kv, BEAM_JWT_SECRET: 'jwt_test', PUBLIC_BASE_URL: 'https://beam-privacy.com', OWNER_EMAILS: ownerEmails }
  return async (user: string, path: string) => {
    const token = await createJWT({ sub: user, email: `${user}@gmail.com`, plan: 'free' }, 'jwt_test')
    const res = await app.request(`https://beam-privacy.com${path}`, { headers: { cookie: `beam_session=${token}` } }, env)
    return { status: res.status, body: await res.text() }
  }
}

test('customers get a 404 and no other user\'s data on the funnel pages', async () => {
  const get = await setup('owner@gmail.com')
  for (const page of FUNNEL_PAGES) {
    for (const path of [page, `${page}?include_internal=1`, `${page}?range=7d`]) {
      const { status, body } = await get('customer', path)
      assert.equal(status, 404, path)
      assert.doesNotMatch(body, /source-of-/, path)
    }
  }
})

test('the owner still sees the funnel, and only when listed', async () => {
  const listed = await setup('owner@gmail.com')
  const unset = await setup()
  for (const path of FUNNEL_PAGES) {
    const { status, body } = await listed('owner', path)
    assert.equal(status, 200, path)
    assert.match(body, /source-of-customer/, path)
    assert.equal((await unset('owner', path)).status, 404, `${path} with OWNER_EMAILS unset`)
  }
})

test('registering the owner\'s address in another letter case does not grant access', async () => {
  const { db, d1 } = createSqliteD1()
  const now = new Date().toISOString()
  db.prepare("INSERT INTO users (id, email, password_hash, plan, created_at, updated_at) VALUES ('owner', 'owner@gmail.com', 'x', 'free', ?, ?)").run(now, now)
  const kv = { get: async () => null, put: async () => undefined, list: async () => ({ keys: [] }) }
  const env = { DB: d1, KV: kv, BEAM_JWT_SECRET: 'jwt_test', PUBLIC_BASE_URL: 'https://beam-privacy.com', OWNER_EMAILS: 'owner@gmail.com' }
  const executionCtx = { waitUntil: () => undefined, passThroughOnException: () => undefined, props: {} }

  const signup = (email: string) => app.request('https://beam-privacy.com/api/auth/signup', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, password: 'attacker-password' }),
  }, env, executionCtx)
  assert.ok((await signup('owner@gmail.com')).status >= 400, 'the exact address is taken')

  for (const email of ['Owner@gmail.com', 'OWNER@GMAIL.COM']) {
    const res = await signup(email)
    const cookie = /beam_session=[^;]+/.exec(res.headers.get('set-cookie') ?? '')?.[0]
    if (!cookie) continue // refused at signup, which is fine too
    for (const path of FUNNEL_PAGES) {
      const page = await app.request(`https://beam-privacy.com${path}`, { headers: { cookie } }, env)
      assert.equal(page.status, 404, `${email} on ${path}`)
    }
  }
})

test('only the owner gets the funnel links in the sidebar', async () => {
  const get = await setup('owner@gmail.com')
  for (const path of ['/dashboard', '/dashboard/sites/new', '/dashboard/settings', '/dashboard/billing']) {
    assert.match((await get('owner', path)).body, NAV_LINK, path)
    const { status, body } = await get('customer', path)
    assert.equal(status, 200, path)
    assert.match(body, /href="\/dashboard\/sites"/, path)
    assert.doesNotMatch(body, NAV_LINK, path)
  }
  const demo = await app.request('https://beam-privacy.com/demo', {}, { PUBLIC_BASE_URL: 'https://beam-privacy.com' })
  assert.equal(demo.status, 200)
  assert.doesNotMatch(await demo.text(), NAV_LINK)
})
