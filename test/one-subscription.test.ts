import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { app } from '../src/index'
import { createJWT } from '../src/auth'
import { stripeSecretKey } from '../src/lib/stripeBilling'
import type { Env } from '../src/types'
import { createSqliteD1 } from './helpers/sqliteD1'

/**
 * Someone who opened the monthly and yearly checkouts in two tabs could pay for
 * both, and Beam only knew about the second. Runs the real app against a small
 * fake Stripe that keeps state, so checkouts can be opened, paid and ended.
 */

const SECRET = 'whsec_test'
const JWT_SECRET = 'jwt_test'
type Session = { id: string; customer: string; status: string; subscription: string | null; client_reference_id: string }
type Row = { plan: string; stripe_customer_id: string | null; stripe_subscription_id: string | null }

async function setup(t: TestContext, user: Partial<Row> = {}) {
  const { db, d1 } = createSqliteD1()
  const now = new Date().toISOString()
  db.prepare("INSERT INTO users (id, email, password_hash, plan, stripe_customer_id, stripe_subscription_id, created_at, updated_at) VALUES ('u1', 'buyer@example.com', 'x', ?, ?, ?, ?, ?)")
    .run(user.plan ?? 'free', user.stripe_customer_id ?? null, user.stripe_subscription_id ?? null, now, now)
  const kv = { get: async () => null, put: async () => undefined, list: async () => ({ keys: [] }), delete: async () => undefined }
  const env = { DB: d1, KV: kv, STRIPE_SECRET_KEY: 'sk_test', STRIPE_WEBHOOK_SECRET: SECRET, BEAM_JWT_SECRET: JWT_SECRET, PUBLIC_BASE_URL: 'https://beam-privacy.com' }
  const token = await createJWT({ sub: 'u1', email: 'buyer@example.com', plan: 'free' }, JWT_SECRET)

  const stripe = {
    customers: 0,
    delay: 0,
    deleted: new Set<string>(),
    sessions: [] as Session[],
    subs: [] as Array<{ id: string; customer: string; status: string }>,
    fail: (_path: string, _method: string, _customer?: string | null): boolean => false,
    failStatus: 500,
    pay(s: Session) {
      assert.equal(s.status, 'open', 'only an open checkout can be paid')
      s.status = 'complete'
      s.subscription = `sub_${s.id}`
      this.subs.push({ id: s.subscription, customer: s.customer, status: 'active' })
    },
  }
  const realFetch = globalThis.fetch
  const realError = console.error
  const errors: string[] = []
  console.error = (...args: unknown[]) => { errors.push(args.join(' ')) }
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input instanceof Request ? input.url : input))
    const path = url.pathname.replace('/v1/', '')
    const method = init?.method ?? 'GET'
    const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status })
    const form = new URLSearchParams(String(init?.body ?? ''))
    const customer = url.searchParams.get('customer') ?? form.get('customer')
    if (stripe.fail(path, method, customer)) return json({ error: { message: 'failed' } }, stripe.failStatus)
    if (customer && stripe.deleted.has(customer)) return json({ error: { code: 'resource_missing', param: 'customer' } }, 400)
    if (path === 'customers') {
      await new Promise(resolve => setTimeout(resolve, stripe.delay))
      return json({ id: `cus_${++stripe.customers}` })
    }
    if (path === 'subscriptions') return json({ data: stripe.subs.filter(s => s.customer === customer && s.status !== 'canceled') })
    if (path === 'checkout/sessions' && method === 'GET') return json({ data: stripe.sessions.filter(s => s.customer === customer && (!url.searchParams.has('status') || s.status === url.searchParams.get('status'))) })
    if (path === 'checkout/sessions') {
      const s: Session = { id: `cs${stripe.sessions.length + 1}`, customer: customer ?? `cus_by_email${stripe.sessions.length + 1}`, status: 'open', subscription: null, client_reference_id: form.get('client_reference_id')! }
      stripe.sessions.push(s)
      return json({ ...s, url: `https://checkout.stripe.com/c/pay/${s.id}` })
    }
    const s = stripe.sessions.find(one => one.id === path.split('/')[2])
    assert.ok(s, `unexpected Stripe call ${method} ${path}`)
    if (!path.endsWith('/expire')) return json({ ...s, payment_status: s.subscription ? 'paid' : 'unpaid' })
    if (s.status !== 'open') return json({ error: { message: 'not open' } }, 400)
    s.status = 'expired'
    return json(s)
  }) as typeof fetch
  t.after(() => { globalThis.fetch = realFetch; console.error = realError })

  const get = (path: string) => app.request(`https://beam-privacy.com${path}`, { headers: { cookie: `beam_session=${token}` } }, env)
  const checkout = async (interval = 'month') => (await app.request('https://beam-privacy.com/dashboard/billing/checkout', {
    method: 'POST', headers: { cookie: `beam_session=${token}` }, body: new URLSearchParams({ interval }),
  }, env)).headers.get('location')
  const webhook = async (type: string, object: object, expected = 200) => {
    const body = JSON.stringify({ type, data: { object } })
    const ts = Math.floor(Date.now() / 1000)
    const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(SECRET), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
    const sig = Buffer.from(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`${ts}.${body}`))).toString('hex')
    assert.equal((await app.request('https://beam-privacy.com/api/webhooks/stripe', { method: 'POST', headers: { 'stripe-signature': `t=${ts},v1=${sig}` }, body }, env)).status, expected)
  }
  const row = () => ({ ...db.prepare("SELECT plan, stripe_customer_id, stripe_subscription_id FROM users WHERE id = 'u1'").get() as Row })
  return { stripe, get, checkout, webhook, row, errors }
}

const ALREADY_PRO = '/dashboard/billing?checkout_error=already_pro'

test('opening a second checkout closes the first, so only one can be paid', async (t) => {
  const { stripe, checkout } = await setup(t)
  await checkout('month')
  await checkout('year')
  assert.deepEqual(stripe.sessions.map(s => s.status), ['expired', 'open'])
  assert.equal(new Set(stripe.sessions.map(s => s.customer)).size, 1)
})

test('paying and retrying before the webhook arrives does not open another checkout', async (t) => {
  const { stripe, checkout, row } = await setup(t)
  await checkout()
  stripe.pay(stripe.sessions[0])
  assert.equal(await checkout('year'), ALREADY_PRO)
  assert.equal(stripe.sessions.length, 1)
  assert.deepEqual(row(), { plan: 'pro', stripe_customer_id: 'cus_1', stripe_subscription_id: 'sub_cs1' })
})

test('a checkout paid while it is being closed counts as a subscription', async (t) => {
  const { stripe, checkout } = await setup(t)
  await checkout()
  stripe.fail = (path) => { if (path.endsWith('/expire') && stripe.sessions[0].status === 'open') stripe.pay(stripe.sessions[0]); return false }
  assert.equal(await checkout('year'), ALREADY_PRO)
})

test('no checkout opens while an earlier one might still be payable', async (t) => {
  const { stripe, checkout } = await setup(t)
  await checkout()
  for (const broken of ['/expire', 'subscriptions']) {
    stripe.fail = path => path.endsWith(broken)
    assert.equal(await checkout('year'), '/dashboard/billing?checkout_error=stripe')
  }
  stripe.fail = (path, method) => path === 'checkout/sessions' && method === 'GET'
  assert.equal(await checkout('year'), '/dashboard/billing?checkout_error=stripe')
  assert.equal(stripe.sessions.length, 1)
})

test('an unpaid subscription has to be settled first, and can be', async (t) => {
  const { stripe, checkout, get } = await setup(t, { stripe_customer_id: 'cus_old' })
  stripe.subs.push({ id: 'sub_old', customer: 'cus_old', status: 'unpaid' })
  const location = await checkout()
  assert.equal(location, '/dashboard/billing?checkout_error=unsettled')
  const html = await (await get(location!)).text()
  assert.match(html, /unpaid bill/)
  assert.match(html, /action="\/dashboard\/billing\/portal"/)
  assert.equal(stripe.sessions.length, 0)
})

test('someone who cancelled can come back, even if Beam still says Pro', async (t) => {
  const { stripe, checkout, row } = await setup(t, { plan: 'pro', stripe_customer_id: 'cus_old', stripe_subscription_id: 'sub_old' })
  assert.match((await checkout())!, /checkout\.stripe\.com/)
  assert.equal(stripe.sessions[0].customer, 'cus_old')
  assert.equal(row().plan, 'free')
})

test('a subscriber whose customer was deleted in Stripe is not left on Pro', async (t) => {
  const { stripe, get, row } = await setup(t, { plan: 'pro', stripe_customer_id: 'cus_gone', stripe_subscription_id: 'sub_old' })
  stripe.deleted.add('cus_gone')
  await get('/dashboard/billing')
  assert.equal(row().plan, 'free')
})

test('a customer deleted in Stripe is replaced', async (t) => {
  const { stripe, checkout, row } = await setup(t, { stripe_customer_id: 'cus_gone' })
  stripe.deleted.add('cus_gone')
  assert.match((await checkout())!, /checkout\.stripe\.com/)
  assert.equal(row().stripe_customer_id, 'cus_1')
  assert.equal(stripe.sessions[0].customer, 'cus_1')
})

test('checkouts started at the same moment share one customer', async (t) => {
  const { stripe, checkout, row } = await setup(t)
  stripe.delay = 20
  await Promise.all([checkout('month'), checkout('year')])
  assert.equal(stripe.customers, 2, 'both requests must have raced')
  assert.deepEqual(new Set(stripe.sessions.map(s => s.customer)), new Set([row().stripe_customer_id]))
})

test('a passing Stripe error while creating the customer opens no checkout, and the next try works', async (t) => {
  const { stripe, checkout } = await setup(t)
  stripe.fail = path => path === 'customers'
  for (const status of [409, 429, 500]) {
    stripe.failStatus = status
    assert.equal(await checkout(), '/dashboard/billing?checkout_error=stripe')
  }
  assert.equal(stripe.sessions.length, 0)
  stripe.fail = () => false
  assert.match((await checkout())!, /checkout\.stripe\.com/)
  assert.equal(stripe.sessions[0].customer, 'cus_1')
})

test('a finished checkout does not block a returning customer', async (t) => {
  const { stripe, checkout } = await setup(t)
  await checkout()
  stripe.pay(stripe.sessions[0])
  stripe.subs[0].status = 'canceled'
  assert.match((await checkout())!, /checkout\.stripe\.com/)
  assert.deepEqual(stripe.sessions.map(s => s.status), ['complete', 'open'])
})

test('if the key may not create customers, checkout still works and the webhook links it', async (t) => {
  const { stripe, checkout, webhook, row, errors } = await setup(t)
  stripe.fail = path => path === 'customers'
  stripe.failStatus = 403
  assert.match((await checkout())!, /checkout\.stripe\.com/)
  assert.match(errors.join(), /customer creation failed/)
  stripe.pay(stripe.sessions[0])
  await webhook('checkout.session.completed', stripe.sessions[0])
  assert.deepEqual(row(), { plan: 'pro', stripe_customer_id: 'cus_by_email1', stripe_subscription_id: 'sub_cs1' })
})

test('a second payment under another customer is reported and does not hide the first', async (t) => {
  const { stripe, webhook, row, errors } = await setup(t, { plan: 'pro', stripe_customer_id: 'cus_a', stripe_subscription_id: 'sub_a' })
  stripe.subs.push({ id: 'sub_a', customer: 'cus_a', status: 'active' }, { id: 'sub_b', customer: 'cus_b', status: 'active' })
  await webhook('checkout.session.completed', { client_reference_id: 'u1', customer: 'cus_b', subscription: 'sub_b' })
  assert.deepEqual(row(), { plan: 'pro', stripe_customer_id: 'cus_a', stripe_subscription_id: 'sub_a' })
  assert.match(errors.join(), /pays for sub_a and sub_b/)
})

test('a second payment is retried later, not recorded, while the first cannot be checked', async (t) => {
  const { stripe, webhook, row } = await setup(t, { plan: 'pro', stripe_customer_id: 'cus_a', stripe_subscription_id: 'sub_a' })
  stripe.subs.push({ id: 'sub_a', customer: 'cus_a', status: 'active' }, { id: 'sub_b', customer: 'cus_b', status: 'active' })
  stripe.fail = (path, _method, customer) => path === 'subscriptions' && customer === 'cus_a'
  const before = row()
  await webhook('checkout.session.completed', { client_reference_id: 'u1', customer: 'cus_b', subscription: 'sub_b' }, 503)
  assert.deepEqual(row(), before)
})

test('two subscriptions under one customer are reported', async (t) => {
  const { stripe, webhook, errors } = await setup(t, { stripe_customer_id: 'cus_a' })
  stripe.subs.push({ id: 'sub_1', customer: 'cus_a', status: 'active' }, { id: 'sub_2', customer: 'cus_a', status: 'active' })
  await webhook('checkout.session.completed', { client_reference_id: 'u1', customer: 'cus_a', subscription: 'sub_2' })
  assert.match(errors.join(), /pays for sub_1 and sub_2/)
})

test('a change to one subscription does not replace the one on record', async (t) => {
  const { stripe, webhook, row } = await setup(t, { plan: 'pro', stripe_customer_id: 'cus_a', stripe_subscription_id: 'sub_2' })
  stripe.subs.push({ id: 'sub_1', customer: 'cus_a', status: 'active' }, { id: 'sub_2', customer: 'cus_a', status: 'active' })
  await webhook('customer.subscription.updated', stripe.subs[0])
  assert.equal(row().stripe_subscription_id, 'sub_2')
  // With Stripe unreachable, another subscription ending must not end Pro.
  stripe.fail = path => path === 'subscriptions'
  await webhook('customer.subscription.deleted', stripe.subs[0])
  assert.deepEqual([row().plan, row().stripe_subscription_id], ['pro', 'sub_2'])
})

test('purchases of other products on the same Stripe account change nothing', async (t) => {
  const { stripe, webhook, get, row, errors } = await setup(t)
  stripe.subs.push({ id: 'sub_x', customer: 'cus_x', status: 'active' })
  await webhook('checkout.session.completed', { client_reference_id: 'someone-else', customer: 'cus_x', subscription: 'sub_x' })
  await webhook('customer.subscription.updated', stripe.subs[0])
  stripe.sessions.push({ id: 'csx', customer: 'cus_x', status: 'complete', subscription: 'sub_x', client_reference_id: null as unknown as string })
  await get('/dashboard/billing/success?session_id=csx')
  assert.deepEqual(row(), { plan: 'free', stripe_customer_id: null, stripe_subscription_id: null })
  assert.deepEqual(errors, [])
})

test('Pro granted by hand survives the billing page and is not sold again', async (t) => {
  const { stripe, checkout, get, row } = await setup(t, { plan: 'pro', stripe_customer_id: 'cus_a' })
  await get('/dashboard/billing')
  assert.equal(row().plan, 'pro')
  assert.equal(await checkout(), ALREADY_PRO)
  assert.equal(stripe.sessions.length, 0)
})

test('ending one of two subscriptions keeps Pro until the other ends', async (t) => {
  const { stripe, webhook, row } = await setup(t, { plan: 'pro', stripe_customer_id: 'cus_a', stripe_subscription_id: 'sub_2' })
  stripe.subs.push({ id: 'sub_1', customer: 'cus_a', status: 'active' }, { id: 'sub_2', customer: 'cus_a', status: 'canceled' })
  await webhook('customer.subscription.deleted', stripe.subs[1])
  assert.deepEqual([row().plan, row().stripe_subscription_id], ['pro', 'sub_1'])
  stripe.subs[0].status = 'canceled'
  await webhook('customer.subscription.deleted', stripe.subs[0])
  assert.deepEqual([row().plan, row().stripe_subscription_id], ['free', null])
})

test('an old success link neither undoes the current subscription nor revives an ended one', async (t) => {
  const { stripe, get, row } = await setup(t, { plan: 'pro', stripe_customer_id: 'cus_b', stripe_subscription_id: 'sub_b' })
  stripe.subs.push({ id: 'sub_a', customer: 'cus_a', status: 'canceled' }, { id: 'sub_b', customer: 'cus_b', status: 'active' })
  stripe.sessions.push({ id: 'csold', customer: 'cus_a', status: 'complete', subscription: 'sub_a', client_reference_id: 'u1' })
  const before = row()
  assert.equal((await get('/dashboard/billing/success?session_id=csold')).headers.get('location'), '/dashboard/billing')
  assert.deepEqual(row(), before)
})

test('the success page upgrades a new payment, but not on its word alone if Stripe cannot confirm', async (t) => {
  const { stripe, checkout, get, row } = await setup(t)
  await checkout()
  stripe.pay(stripe.sessions[0])
  stripe.fail = path => path === 'subscriptions'
  assert.match(await (await get('/dashboard/billing/success?session_id=cs1')).text(), /should update shortly/)
  assert.equal(row().plan, 'free')
  stripe.fail = () => false
  assert.match(await (await get('/dashboard/billing/success?session_id=cs1')).text(), /plan has been upgraded/)
  assert.equal(row().plan, 'pro')
})

test('staging refuses anything but a test-mode key', () => {
  const key = (ENVIRONMENT: string, STRIPE_SECRET_KEY: string) => stripeSecretKey({ ENVIRONMENT, STRIPE_SECRET_KEY } as Env)
  assert.equal(key('staging', 'sk_live_x'), '')
  assert.equal(key('staging', 'rk_live_x'), '')
  assert.equal(key('staging', 'sk_test_x'), 'sk_test_x')
  assert.equal(key('production', 'rk_live_x'), 'rk_live_x')
})
