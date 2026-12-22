import test from 'node:test'
import assert from 'node:assert/strict'
import { app } from '../src/index'
import { createJWT, hashPassword, verifyJWT } from '../src/auth'
import { getJwtSecret } from '../src/lib/session'
import { signUnsubscribe } from '../src/routes/digest'
import type { Env } from '../src/types'
import { createSqliteD1 } from './helpers/sqliteD1'

const SECRET = 'jwt_test'
const ORIGIN = 'https://beam-privacy.com'

function setup(options: { migrated?: boolean; env?: Record<string, unknown> } = {}) {
  const { db, d1 } = createSqliteD1()
  if (options.migrated === false) db.exec('DROP INDEX idx_users_email_lower; ALTER TABLE users DROP COLUMN session_version')
  const store = new Map<string, string>()
  const KV = {
    get: async (key: string) => store.get(key) ?? null,
    put: async (key: string, value: string) => { store.set(key, value) },
    delete: async (key: string) => { store.delete(key) },
  }
  const queries: string[] = []
  const DB = { ...d1, prepare: (sql: string) => { queries.push(sql); return d1.prepare(sql) } }
  const env = { DB, KV, BEAM_JWT_SECRET: SECRET, PUBLIC_BASE_URL: ORIGIN, ...options.env }

  const post = (path: string, body: unknown) => app.request(`${ORIGIN}${path}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  }, env)
  const addUser = async (id: string, email: string, password: string, createdAt = '2026-01-01') => {
    db.prepare("INSERT INTO users (id, email, password_hash, plan, created_at, updated_at) VALUES (?, ?, ?, 'free', ?, ?)")
      .run(id, email, await hashPassword(password), createdAt, createdAt)
  }
  const login = async (email: string, password: string) => {
    const res = await post('/api/auth/login', { email, password })
    if (res.status !== 200) return { status: res.status, token: '', sub: undefined }
    const { token } = await res.json() as { token: string }
    return { status: 200, token, sub: (await verifyJWT(token, SECRET))?.sub }
  }
  const signedIn = async (token: string) => {
    const res = await app.request(`${ORIGIN}/dashboard/sites`, { headers: { cookie: `beam_session=${token}` } }, env)
    if (res.status === 302) assert.equal(res.headers.get('location'), '/login')
    else assert.equal(res.status, 200)
    return res.status === 200
  }
  const resetTokens = () => [...store].filter(([key]) => key.startsWith('reset:'))
    .map(([key, value]) => ({ token: key.slice('reset:'.length), userId: value.split(':')[0] }))
  /** Asks for a reset link the way a user does, and returns its token. */
  const requestLink = async (userId: string) => {
    const known = new Set(resetTokens().map(r => r.token))
    const { email } = db.prepare('SELECT email FROM users WHERE id = ?').get(userId) as { email: string }
    await post('/api/auth/reset-request', { email })
    const link = resetTokens().find(r => r.userId === userId && !known.has(r.token))
    assert.ok(link, 'a link was made')
    return link.token
  }
  const useLink = async (token: string, password: string) => (await post('/api/auth/reset-password', { token, password })).status
  const reset = async (userId: string, password: string) => assert.equal(await useLink(await requestLink(userId), password), 200)
  return { db, env, queries, post, addUser, login, signedIn, store, resetTokens, requestLink, useLink, reset }
}

test('a password reset ends every earlier session of that user only', async () => {
  const t = setup()
  await t.addUser('u1', 'one@gmail.com', 'old-password')
  await t.addUser('u2', 'two@gmail.com', 'other-password')
  const exp = Math.floor(Date.now() / 1000) + 3600
  const legacy = await createJWT({ sub: 'u1', email: 'one@gmail.com', plan: 'free', exp }, SECRET)
  const laptop = (await t.login('one@gmail.com', 'old-password')).token
  const other = (await t.login('two@gmail.com', 'other-password')).token
  for (const token of [legacy, laptop, other]) assert.equal(await t.signedIn(token), true)

  await t.reset('u1', 'new-password')
  assert.equal(await t.signedIn(legacy), false, 'token from before session versions')
  assert.equal(await t.signedIn(laptop), false)
  assert.equal(await t.signedIn(other), true)
  const second = (await t.login('one@gmail.com', 'new-password')).token
  assert.equal(await t.signedIn(second), true)

  await t.reset('u1', 'newer-password')
  assert.equal(await t.signedIn(second), false, 'the next reset ends sessions too')
  assert.equal(await t.signedIn(laptop), false, 'and revives none')
  assert.equal(await t.signedIn((await t.login('one@gmail.com', 'newer-password')).token), true)
})

test('a reset uses up its link and every other link for that account', async () => {
  const t = setup()
  await t.addUser('u1', 'one@gmail.com', 'old-password')
  await t.addUser('u2', 'two@gmail.com', 'other-password')
  const [first, second, other] = [await t.requestLink('u1'), await t.requestLink('u1'), await t.requestLink('u2')]

  assert.equal(await t.useLink(second, 'new-password'), 200)
  assert.equal(t.store.has(`reset:${second}`), false, 'the used link is deleted')
  assert.equal(await t.useLink(second, 'evil-password'), 400)
  assert.equal(await t.useLink(first, 'evil-password'), 400)
  assert.equal((await t.login('one@gmail.com', 'new-password')).status, 200)
  assert.equal(await t.useLink(other, 'newer-password'), 200, "another account's link still works")

  assert.equal(await t.useLink(await t.requestLink('u1'), 'third-password'), 200, 'a new link works')
})

test('a link made before versions were stored works until the first reset', async () => {
  const t = setup()
  await t.addUser('u1', 'one@gmail.com', 'old-password')
  t.store.set('reset:a', 'u1')
  t.store.set('reset:b', 'u1')
  assert.equal(await t.useLink('a', 'new-password'), 200)
  assert.equal(await t.useLink('b', 'evil-password'), 400)
})

test('a reset hit by any other D1 error fails and changes nothing', async () => {
  const t = setup()
  await t.addUser('u1', 'one@gmail.com', 'old-password')
  const token = await t.requestLink('u1')
  const realPrepare = t.env.DB.prepare
  t.env.DB.prepare = ((sql: string) => {
    if (/^UPDATE users SET password_hash = \?, session_version/.test(sql)) throw new Error('D1_ERROR: overloaded')
    return realPrepare(sql)
  }) as typeof realPrepare
  assert.equal(await t.useLink(token, 'new-password'), 500)
  t.env.DB.prepare = realPrepare
  assert.equal((await t.login('one@gmail.com', 'old-password')).status, 200)
  assert.equal(await t.useLink(token, 'new-password'), 200, 'the link can be tried again')
})

test('without its script, no account form can put its fields in the address', async () => {
  const t = setup()
  await t.addUser('u1', 'one@gmail.com', 'old-password')
  const resetPath = `/reset-password?token=${await t.requestLink('u1')}`
  for (const path of ['/signup?intent=pro&offer=x', '/login', '/forgot-password', resetPath]) {
    const page = await (await app.request(ORIGIN + path, {}, t.env)).text()
    const forms = page.match(/<form\b[^>]*>/g) ?? []
    assert.equal(forms.length, 1, path)
    assert.match(forms[0], / method="post"/, path)
    assert.doesNotMatch(forms[0], / action=/, path)

    const res = await app.request(ORIGIN + path, {
      method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'email=a%40b.co&password=hunter2-secret',
    }, t.env)
    const html = await res.text()
    assert.equal(res.status, 400, path)
    assert.match(html, /needs JavaScript/, path)
    assert.ok(html.includes(`href="${path.replace('&', '&amp;')}"`), 'links back to the same form')
    assert.ok(!html.includes('hunter2'), path)
  }
  const odd = await (await app.request(`${ORIGIN}/login?a="><script>x</script>`, { method: 'POST' }, t.env)).text()
  assert.ok(!odd.includes('<script>'))
})

test('a signup session works, and ends when the account is gone', async () => {
  const t = setup()
  const { token } = await (await t.post('/api/auth/signup', { email: 'new@gmail.com', password: 'a-password' })).json() as { token: string }
  assert.equal(await t.signedIn(token), true)
  t.db.exec("DELETE FROM users WHERE email = 'new@gmail.com'")
  assert.equal(await t.signedIn(token), false)
})

test('before migration 0021, signup, login, sessions and reset all still work', async () => {
  const t = setup({ migrated: false })
  assert.equal((await t.post('/api/auth/signup', { email: 'a@gmail.com', password: 'old-password' })).status, 200)
  const session = await t.login('A@gmail.com', 'old-password')
  assert.equal(await t.signedIn(session.token), true)
  await t.reset(session.sub as string, 'new-password')
  assert.equal((await t.login('a@gmail.com', 'old-password')).status, 401)
  assert.equal((await t.login('a@gmail.com', 'new-password')).status, 200)

  // Running the migration afterwards signs nobody out.
  t.db.exec('ALTER TABLE users ADD COLUMN session_version INTEGER NOT NULL DEFAULT 0')
  assert.equal(await t.signedIn(session.token), true)
})

test('the session check supplies the current plan without a second users read', async () => {
  const t = setup()
  await t.addUser('u1', 'one@gmail.com', 'old-password')
  const { token } = await t.login('one@gmail.com', 'old-password')
  t.db.exec("UPDATE users SET plan = 'pro'; INSERT INTO sites (id, user_id, domain, name, created_at) VALUES ('s1', 'u1', 'a.example', 'A', '2026-01-01')")
  t.queries.length = 0
  const res = await app.request(`${ORIGIN}/dashboard/sites/s1/export`, { method: 'POST', headers: { cookie: `beam_session=${token}` } }, t.env)
  assert.match(res.headers.get('content-type') ?? '', /text\/csv/, 'the token says free, the account is pro')
  assert.equal(t.queries.filter(sql => /FROM users/.test(sql)).length, 1)
})

test('email case does not matter at signup, login or reset', async () => {
  const t = setup()
  await t.addUser('old', 'Mixed.Case@Gmail.com', 'old-password')
  for (const email of ['Mixed.Case@Gmail.com', 'mixed.case@gmail.com', ' MIXED.CASE@GMAIL.COM ']) {
    assert.equal((await t.login(email, 'old-password')).sub, 'old', email)
  }
  assert.equal((await t.post('/api/auth/signup', { email: 'mixed.case@gmail.com', password: 'a-password' })).status, 409)
  await t.post('/api/auth/reset-request', { email: 'mixed.case@gmail.com' })
  assert.deepEqual(t.resetTokens().map(r => r.userId), ['old'])

  assert.equal((await t.post('/api/auth/signup', { email: ' New@Gmail.com', password: 'a-password' })).status, 200)
  assert.ok(t.db.prepare("SELECT 1 FROM users WHERE email = 'new@gmail.com'").get(), 'stored lowercased')
})

test('accounts that differ only by case each keep their own password', async () => {
  const t = setup()
  await t.addUser('upper', 'Bob@gmail.com', 'upper-password', '2026-01-01')
  await t.addUser('lower', 'bob@gmail.com', 'lower-password', '2026-02-01')
  for (const email of ['Bob@gmail.com', 'bob@gmail.com', 'BOB@gmail.com']) {
    assert.equal((await t.login(email, 'upper-password')).sub, 'upper', email)
    assert.equal((await t.login(email, 'lower-password')).sub, 'lower', email)
    assert.equal((await t.login(email, 'wrong-password')).status, 401, email)
  }
  // With the same password on both, the exact spelling picks the account.
  await t.reset('upper', 'same-password')
  await t.reset('lower', 'same-password')
  assert.equal((await t.login('Bob@gmail.com', 'same-password')).sub, 'upper')
  assert.equal((await t.login('bob@gmail.com', 'same-password')).sub, 'lower')
})

test('reset links go only to the address stored on each matching account', async () => {
  const t = setup({ env: { RESEND_API_KEY: 're_test' } })
  await t.addUser('upper', 'Bob@gmail.com', 'upper-password')
  await t.addUser('lower', 'bob@gmail.com', 'lower-password')
  await t.addUser('kate', 'kate@gmail.com', 'kate-password')
  const sent: Array<{ to: string; text: string }> = []
  const realFetch = globalThis.fetch
  globalThis.fetch = (async (_url: unknown, init: RequestInit) => {
    sent.push(JSON.parse(init.body as string))
    return new Response('{}')
  }) as typeof fetch
  try {
    await t.post('/api/auth/reset-request', { email: 'BOB@gmail.com' })
    // The Kelvin sign lowercases to "k" in JavaScript, but is another address.
    await t.post('/api/auth/reset-request', { email: '\u212Aate@gmail.com' })
  } finally {
    globalThis.fetch = realFetch
  }
  assert.deepEqual(sent.map(mail => mail.to).sort(), ['Bob@gmail.com', 'bob@gmail.com'])
  for (const { token, userId } of t.resetTokens()) {
    const mail = sent.find(m => m.text.includes(token))
    assert.equal(mail?.to, userId === 'upper' ? 'Bob@gmail.com' : 'bob@gmail.com')
    assert.ok(mail?.text.includes(`account ${mail.to}`), 'names the account')
  }
})

test('the account lookup uses the index', () => {
  const { db } = createSqliteD1()
  const plan = db.prepare('EXPLAIN QUERY PLAN SELECT * FROM users WHERE LOWER(email) = LOWER(?)').all('a') as Array<{ detail: string }>
  assert.match(plan.map(row => row.detail).join(), /idx_users_email_lower/)
})

test('only configuration that says local development may omit the secret', () => {
  const get = (env: Partial<Env>) => getJwtSecret(env as Env)
  assert.equal(get({ BEAM_JWT_SECRET: SECRET, ENVIRONMENT: 'production' }), SECRET)
  // npm run dev and the smoke server: wrangler.toml says production, the URL says local.
  const local = get({ ENVIRONMENT: 'production', PUBLIC_BASE_URL: 'http://localhost:8787' })
  assert.equal(get({ ENVIRONMENT: 'development' }), local)

  for (const env of [
    {},
    { ENVIRONMENT: 'production' },
    { ENVIRONMENT: 'staging', PUBLIC_BASE_URL: 'https://staging.example' },
    { PUBLIC_BASE_URL: 'https://localhost.example.com' },
    { BEAM_JWT_SECRET: '' },
    { BEAM_JWT_SECRET: ' ' },
    { BEAM_JWT_SECRET: local, ENVIRONMENT: 'production' },
  ]) assert.throws(() => get(env), /BEAM_JWT_SECRET/, JSON.stringify(env))
})

test('without a secret, production signs nobody in or up and accepts no token', async () => {
  const t = setup({ env: { BEAM_JWT_SECRET: undefined, ENVIRONMENT: 'production' } })
  await t.addUser('u1', 'one@gmail.com', 'old-password')
  const token = await createJWT({ sub: 'u1', email: 'one@gmail.com', plan: 'free' }, getJwtSecret({ ENVIRONMENT: 'development' } as Env))
  // A localhost Host header is the visitor's to choose, so it must not matter.
  for (const url of [`${ORIGIN}/dashboard/sites`, 'http://localhost/dashboard/sites']) {
    assert.equal((await app.request(url, { headers: { cookie: `beam_session=${token}`, host: 'localhost' } }, t.env)).status, 500)
  }
  assert.equal((await t.login('one@gmail.com', 'old-password')).status, 500)
  assert.equal((await t.post('/api/auth/signup', { email: 'x@gmail.com', password: 'a-password' })).status, 500)
  assert.equal(t.db.prepare("SELECT 1 FROM users WHERE email = 'x@gmail.com'").get(), undefined)
  assert.equal((await app.request(`${ORIGIN}/login`, {}, t.env)).status, 200)

  const unsubscribe = await signUnsubscribe('u1', getJwtSecret({ ENVIRONMENT: 'development' } as Env))
  assert.equal((await app.request(`${ORIGIN}/api/digest/unsubscribe?token=${unsubscribe}`, {}, t.env)).status, 500)
  assert.equal((t.db.prepare("SELECT digest_opt_out AS o FROM users WHERE id = 'u1'").get() as { o: number }).o, 0)
})
