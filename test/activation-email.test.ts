import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { app } from '../src/index'
import { ACTIVATION_MAX_PER_RUN, ACTIVATION_SIGNUPS_FROM, handleScheduled } from '../src/scheduled'
import { createSqliteD1 } from './helpers/sqliteD1'

/**
 * The setup reminder: once per person, about a day after signup, only if they
 * have no site or no data. Runs the real SQL against every migration.
 */

const DAILY = '0 9 * * *'
const HOUR = 3600_000
const DAY = 24 * HOUR
// A Wednesday, well after ACTIVATION_SIGNUPS_FROM, so no digests go out.
const RUN = Date.parse('2027-01-13T09:00:00.000Z')

type Sent = { to: string; subject: string; text: string; html: string; key: string | null }
type Reply = 'ok' | 'error' | 'conflict' | 'timeout'

function setup(t: TestContext, extra: Record<string, string> = { ACTIVATION_EMAIL_MODE: 'live' }) {
  const { db, d1 } = createSqliteD1()
  const sent: Sent[] = []
  const state = { attempts: 0, reply: (_to: string): Reply => 'ok' }
  const realFetch = globalThis.fetch
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    assert.match(String(url), /resend\.com/)
    state.attempts++
    const body = JSON.parse(String(init?.body))
    const reply = state.reply(body.to)
    if (reply === 'timeout') throw new Error('timed out')
    if (reply === 'ok') sent.push({ ...body, key: new Headers(init?.headers).get('Idempotency-Key') })
    return new Response('{}', { status: { ok: 200, error: 500, conflict: 409 }[reply] })
  }) as typeof fetch
  t.after(() => { globalThis.fetch = realFetch })
  t.mock.method(console, 'error', () => undefined)
  t.mock.method(console, 'log', () => undefined)
  t.mock.timers.enable({ apis: ['Date'], now: RUN })

  const store = new Map<string, string>()
  const ttl = new Map<string, number | undefined>()
  const kv = {
    get: async (k: string) => store.get(k) ?? null,
    put: async (k: string, v: string, o?: { expirationTtl?: number }) => { store.set(k, v); ttl.set(k, o?.expirationTtl) },
    list: async () => ({ keys: [] }),
    delete: async (k: string) => { store.delete(k) },
  }
  const env: Record<string, unknown> = { DB: d1, KV: kv, RESEND_API_KEY: 're_test', PUBLIC_BASE_URL: 'https://beam-privacy.com', BEAM_JWT_SECRET: 'test', ...extra }
  const run = async (at = RUN) => {
    t.mock.timers.setTime(at)
    await handleScheduled(env as never, DAILY)
  }
  const addUser = (id: string, createdAt: number, over: { email?: string; internal?: number; optOut?: number } = {}) =>
    db.prepare("INSERT INTO users (id, email, password_hash, created_at, updated_at, first_touch_is_internal, digest_opt_out) VALUES (?, ?, 'x', ?, ?, ?, ?)")
      .run(id, over.email ?? `${id}@gmail.com`, new Date(createdAt).toISOString(), new Date(createdAt).toISOString(), over.internal ?? 0, over.optOut ?? 0)
  const addSite = (id: string, userId: string, name = 'shop.com', domain = 'shop.com') =>
    db.prepare('INSERT INTO sites (id, user_id, domain, name, created_at) VALUES (?, ?, ?, ?, ?)').run(id, userId, domain, name, new Date(RUN - DAY).toISOString())
  const marked = (id: string) => (db.prepare('SELECT activation_email_sent_at AS at FROM users WHERE id = ?').get(id) as { at: string | null }).at
  return { db, env, sent, state, ttl, run, addUser, addSite, marked }
}

test('whatever hour someone signs up, daily runs send exactly one reminder, 20 to 44 hours later', async (t) => {
  const { sent, run, addUser } = setup(t)
  for (let h = 0; h < 24; h++) addUser(`h${h}`, RUN - h * HOUR)
  const when = new Map<string, number>()
  for (let day = 0; day < 10; day++) {
    const before = sent.length
    await run(RUN + day * DAY)
    for (const m of sent.slice(before)) {
      assert.ok(!when.has(m.to), `${m.to} was emailed twice`)
      when.set(m.to, RUN + day * DAY)
    }
  }
  assert.equal(when.size, 24)
  for (let h = 0; h < 24; h++) {
    const age = (when.get(`h${h}@gmail.com`)! - (RUN - h * HOUR)) / HOUR
    assert.ok(age >= 20 && age < 44, `h${h}: ${age}h`)
  }
})

test('only people with no site, or no data on any site, are emailed', async (t) => {
  const { db, sent, run, addUser, addSite } = setup(t)
  const at = RUN - DAY
  for (const id of ['nosite', 'nodata', 'pageview', 'event', 'second']) addUser(id, at)
  addSite('s-nodata', 'nodata')
  addSite('s-pv', 'pageview')
  addSite('s-ev', 'event')
  addSite('s-a', 'second')
  addSite('s-b', 'second')
  const now = new Date(at).toISOString()
  for (const site of ['s-pv', 's-b']) db.prepare("INSERT INTO pageviews (site_id, path, timestamp) VALUES (?, '/', ?)").run(site, now)
  db.prepare("INSERT INTO custom_events (site_id, event_name, path, timestamp) VALUES ('s-ev', 'signup', '/', ?)").run(now)

  await run()
  assert.deepEqual(sent.map(m => m.to).sort(), ['nodata@gmail.com', 'nosite@gmail.com'])
})

test('old accounts, internal and test accounts, and people who opted out are never emailed', async (t) => {
  const { sent, run, addUser } = setup(t)
  addUser('old', RUN - 8 * DAY)
  addUser('internal', RUN - DAY, { internal: 1 })
  addUser('team', RUN - DAY, { email: 'someone@keylightdigital.dev' })
  addUser('alias', RUN - DAY, { email: 'me+test1@gmail.com' })
  addUser('reserved', RUN - DAY, { email: 'a@foo.test' })
  addUser('optout', RUN - DAY, { optOut: 1 })
  await run()
  assert.deepEqual(sent, [])
})

test('accounts from before the feature are not emailed, even inside the 7-day window', async (t) => {
  const { sent, run, addUser } = setup(t)
  const cutoff = Date.parse(ACTIVATION_SIGNUPS_FROM)
  addUser('before', cutoff - 1)
  addUser('after', cutoff)
  await run(cutoff + 2 * DAY)
  assert.deepEqual(sent.map(m => m.to), ['after@gmail.com'])
})

test('a rejected send is reported, retried next day, and does not stop the others', async (t) => {
  const { sent, state, run, addUser, marked } = setup(t)
  addUser('a', RUN - 30 * HOUR)
  addUser('b', RUN - 29 * HOUR)
  state.reply = to => to === 'a@gmail.com' ? 'error' : 'ok'
  await assert.rejects(run(), /1 setup reminder\(s\) failed/)
  assert.deepEqual(sent.map(m => m.to), ['b@gmail.com'])
  assert.equal(marked('a'), null)
  assert.ok(marked('b'))

  state.reply = () => 'ok'
  await run(RUN + DAY)
  assert.deepEqual(sent.map(m => m.to), ['b@gmail.com', 'a@gmail.com'])
})

test('a request with no answer is repeated under one idempotency key, and a conflict counts as sent', async (t) => {
  const { state, sent, run, addUser, marked } = setup(t)
  addUser('a', RUN - DAY)
  addUser('b', RUN - DAY)
  state.reply = to => to === 'b@gmail.com' ? 'conflict' : state.attempts === 1 ? 'timeout' : 'ok'
  await run()
  assert.equal(state.attempts, 3)
  assert.deepEqual(sent.map(m => m.key), ['activation-email/a'])
  assert.ok(marked('a'))
  assert.ok(marked('b'))
})

test('once a request went unanswered, only a later success counts: otherwise it is never sent again', async (t) => {
  // Resend may have accepted the unanswered one, and its key expires before the next run.
  const { state, run, addUser, marked } = setup(t)
  const replies: Record<string, Reply[]> = {
    none: ['timeout', 'timeout', 'timeout'],
    refused: ['timeout', 'error', 'error'],
    late: ['timeout', 'error', 'ok'],
  }
  for (const id of Object.keys(replies)) addUser(id, RUN - DAY)
  state.reply = to => replies[to.split('@')[0]!]!.shift() ?? 'ok'
  await assert.rejects(run(), /2 setup reminder/)
  for (const id of Object.keys(replies)) assert.ok(marked(id), id)
  assert.equal(state.attempts, 9)
  await run(RUN + DAY)
  assert.equal(state.attempts, 9, 'nobody is tried again')
})

test('someone whose deleted site had data is not emailed; without data, the wording does not claim they never added one', async (t) => {
  const { db, sent, run, addUser } = setup(t)
  addUser('had', RUN - DAY)
  addUser('empty', RUN - DAY)
  db.exec("UPDATE users SET first_site_created_at = '2027-01-12', first_site_id = 'gone'")
  db.exec("UPDATE users SET first_activity_alert_sent_at = '2027-01-12' WHERE id = 'had'")
  await run()
  assert.deepEqual(sent.map(m => m.to), ['empty@gmail.com'])
  assert.doesNotMatch(sent[0].subject + sent[0].text, /haven't added|yet|start using/)
})

test('a run is capped, and people whose email keeps failing do not hold up the rest', async (t) => {
  const { sent, state, run, addUser } = setup(t)
  for (let i = 0; i < ACTIVATION_MAX_PER_RUN; i++) addUser(`bad${i}`, RUN - 40 * HOUR + i)
  addUser('good', RUN - 30 * HOUR)
  state.reply = to => to.startsWith('bad') ? 'error' : 'ok'
  await assert.rejects(run())
  assert.equal(state.attempts, ACTIVATION_MAX_PER_RUN)
  assert.deepEqual(sent, [])
  await assert.rejects(run(RUN + DAY))
  assert.deepEqual(sent.map(m => m.to), ['good@gmail.com'])
  assert.equal(state.attempts, 2 * ACTIVATION_MAX_PER_RUN)

  // The one the cap pushed out goes first among the retries.
  state.reply = () => 'ok'
  await run(RUN + 2 * DAY)
  assert.equal(new Set(sent.map(m => m.to)).size, ACTIVATION_MAX_PER_RUN + 1)
  assert.equal(sent.length, ACTIVATION_MAX_PER_RUN + 1)
})

test('only the exact mode "live" emails customers', async (t) => {
  const { env, sent, run, addUser, marked } = setup(t, { DIGEST_PREVIEW_TO: 'preview@gmail.com' })
  for (const [i, mode] of ['preview', 'false', 'true', 'off', 'LIVE', 'live ', '', undefined].entries()) {
    env.ACTIVATION_EMAIL_MODE = mode
    addUser(`m${i}`, RUN - DAY)
    await run()
    assert.equal(sent.length, i + 1, String(mode))
    assert.equal(sent[i].to, 'preview@gmail.com', String(mode))
    assert.equal(marked(`m${i}`), null)
  }
})

test('a failing reminder job does not stop the other jobs, and is still reported', async (t) => {
  const { db, env, sent, run, addUser, addSite } = setup(t, { DIGEST_MODE: 'live', ACTIVATION_EMAIL_MODE: 'live' })
  const monday = RUN + 5 * DAY
  addUser('owner', RUN - 60 * DAY)
  addSite('s1', 'owner')
  db.prepare("INSERT INTO pageviews (site_id, path, timestamp) VALUES ('s1', '/', ?)").run(new Date(monday - DAY).toISOString())
  const d1 = env.DB as { prepare: (sql: string) => unknown }
  const real = d1.prepare
  d1.prepare = (sql: string) => {
    if (sql.includes('activation_email_sent_at')) throw new Error('reminder query failed')
    return real(sql)
  }
  await assert.rejects(run(monday), /reminder query failed/)
  assert.match(sent.map(m => m.subject).join(), /weekly Beam digest/)
})

test('two runs at once send one email', async (t) => {
  const { env, sent, addUser } = setup(t)
  addUser('a', RUN - DAY)
  await Promise.all([handleScheduled(env as never, DAILY), handleScheduled(env as never, DAILY)])
  assert.equal(sent.length, 1)
})

test('preview goes to the owner once, even with digests live, and the customer still gets theirs', async (t) => {
  const { env, sent, ttl, run, addUser, marked } = setup(t, { DIGEST_MODE: 'live', DIGEST_PREVIEW_TO: 'preview@gmail.com' })
  addUser('a', RUN - DAY)
  await run()
  await run(RUN + DAY)
  assert.equal(sent.length, 1)
  assert.equal(sent[0].to, 'preview@gmail.com')
  assert.match(sent[0].subject, /^\[Preview for a@gmail\.com\] /)
  assert.equal(marked('a'), null)
  assert.doesNotMatch(sent[0].html + sent[0].text, /unsubscribe\?token=/, 'the owner could unsubscribe the customer')
  assert.ok(ttl.get('activation-email-preview:a')! * 1000 > 7 * DAY, 'the record outlasts the time someone is eligible')

  env.ACTIVATION_EMAIL_MODE = 'live'
  await run(RUN + 2 * DAY)
  await run(RUN + 3 * DAY)
  assert.deepEqual(sent.map(m => m.to), ['preview@gmail.com', 'a@gmail.com'])
  assert.notEqual(sent[0].key, sent[1].key, 'a shared key would make the provider drop the real email')
})

test('a failed preview is tried again, and with no preview address nothing is sent', async (t) => {
  const { env, sent, state, run, addUser } = setup(t, {})
  addUser('a', RUN - DAY)
  await run()
  assert.equal(state.attempts, 0)

  env.DIGEST_PREVIEW_TO = 'preview@gmail.com'
  state.reply = () => 'error'
  await assert.rejects(run())
  state.reply = () => 'ok'
  await run(RUN + DAY)
  assert.equal(sent.length, 1)
})

test('without an email key nobody is marked as emailed', async (t) => {
  const { env, run, addUser, marked } = setup(t)
  delete env.RESEND_API_KEY
  addUser('a', RUN - DAY)
  await run()
  assert.equal(marked('a'), null)
})

test('the site name is escaped, and the snippet matches the setup page', async (t) => {
  const { sent, run, addUser, addSite } = setup(t)
  addUser('a', RUN - DAY)
  addSite('s1', 'a', '<img src=x>"&', 'shop.com')
  await run()
  assert.doesNotMatch(sent[0].html, /<img/)
  assert.match(sent[0].html, /&lt;img src=x&gt;&quot;&amp; \(shop\.com\)/)
  assert.ok(sent[0].html.includes('&lt;script defer src=&quot;https://beam-privacy.com/js/beam.js&quot; data-site-id=&quot;s1&quot;&gt;&lt;/script&gt;'))
  assert.doesNotMatch(sent[0].html, /<script/)
  assert.ok(sent[0].text.includes('<script defer src="https://beam-privacy.com/js/beam.js" data-site-id="s1"></script>'))
})

test('every link in the email opens a page that exists', async (t) => {
  const { db, env, sent, run, addUser, addSite } = setup(t)
  addUser('none', RUN - DAY)
  addUser('site', RUN - DAY)
  addSite('s1', 'site')
  await run()
  assert.equal(sent.length, 2)
  const { createJWT } = await import('../src/auth')
  for (const mail of sent) {
    const id = mail.to.split('@')[0]!
    const token = await createJWT({ sub: id, email: mail.to, plan: 'free' }, 'test')
    const links = [...mail.html.matchAll(/href="([^"]+)"/g)].map(m => m[1]!)
    assert.equal(links.length, 3)
    for (const link of links) {
      const res = await app.request(link, { headers: { cookie: `beam_session=${token}`, accept: 'text/html' } }, env)
      assert.equal(res.status, 200, link)
      if (link.includes('/dashboard/')) {
        assert.match(await res.text(), id === 'site' ? /data-site-id="s1"/ : /Step 1: Add your site/)
      }
    }
    const optOut = db.prepare('SELECT digest_opt_out AS o FROM users WHERE id = ?').get(id) as { o: number }
    assert.equal(optOut.o, 1, 'the unsubscribe link works')
  }
})

test('the two migrations production recorded in April keep their exact names and add their columns', () => {
  // Wrangler tracks migrations by filename: renaming either would run it again
  // in production, where the column exists, and fail.
  for (const name of ['0017_add_activation_email_sent_at', '0018_add_hide_beam_badge']) assert.ok(existsSync(`migrations/${name}.sql`), name)
  const { db } = createSqliteD1()
  const columns = (table: string) => db.prepare(`SELECT name FROM pragma_table_info('${table}')`).all().map(r => (r as { name: string }).name)
  assert.ok(columns('users').includes('activation_email_sent_at'))
  assert.ok(columns('sites').includes('hide_beam_badge'))
})
