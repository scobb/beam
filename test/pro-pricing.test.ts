import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { app } from '../src/index'
import { createJWT } from '../src/auth'
import { createSqliteD1 } from './helpers/sqliteD1'

/** New customers pay $9/month or $90/year; earlier subscribers keep, and see, their own price. */

const JWT_SECRET = 'jwt_test'
const MONTHLY = 'price_1UpHVBRhEblTFzoxXJsYDebb'
const ANNUAL = 'price_1UpHVCRhEblTFzox0sUg690U'

async function setup(t: TestContext, user: { plan: string; customer: string | null }, options: { price?: unknown; env?: Record<string, string> } = {}) {
  const { db, d1 } = createSqliteD1()
  const now = new Date().toISOString()
  db.prepare("INSERT INTO users (id, email, password_hash, plan, stripe_customer_id, created_at, updated_at) VALUES ('u1', 'buyer@example.com', 'x', ?, ?, ?, ?)").run(user.plan, user.customer, now, now)
  const kv = { get: async () => null, put: async () => undefined, list: async () => ({ keys: [] }), delete: async () => undefined }
  const env = { DB: d1, KV: kv, STRIPE_SECRET_KEY: 'sk_test', BEAM_JWT_SECRET: JWT_SECRET, PUBLIC_BASE_URL: 'https://beam-privacy.com', ...options.env }
  const token = await createJWT({ sub: 'u1', email: 'buyer@example.com', plan: user.plan }, JWT_SECRET)

  const checkouts: URLSearchParams[] = []
  const realFetch = globalThis.fetch
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input)
    if (url.endsWith('/customers')) return new Response(JSON.stringify({ id: 'cus_new' }), { status: 200 })
    if (url.includes('/checkout/sessions?')) return new Response(JSON.stringify({ data: [] }), { status: 200 })
    if (url.includes('/checkout/sessions')) {
      checkouts.push(new URLSearchParams(String(init?.body)))
      return new Response(JSON.stringify({ url: 'https://checkout.stripe.com/c/pay/x' }), { status: 200 })
    }
    return new Response(JSON.stringify({ data: user.plan !== 'pro' ? [] : [{ id: 'sub_1', status: 'active', items: { data: [{ price: options.price }] } }] }), { status: 200 })
  }) as typeof fetch
  t.after(() => { globalThis.fetch = realFetch })

  const checkout = (form: Record<string, string>) => app.request('https://beam-privacy.com/dashboard/billing/checkout', {
    method: 'POST',
    headers: { cookie: `beam_session=${token}`, 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(form).toString(),
  }, env)
  const page = async (query = '') => (await app.request(`https://beam-privacy.com/dashboard/billing${query}`, { headers: { cookie: `beam_session=${token}` } }, env)).text()
  return { checkout, page, checkouts, db }
}

test('checkout charges the price for the billing the customer picked', async (t) => {
  const { checkout, checkouts } = await setup(t, { plan: 'free', customer: null })
  await checkout({ interval: 'month' })
  await checkout({ interval: 'year' })
  assert.deepEqual(checkouts.map(c => c.get('line_items[0][price]')), [MONTHLY, ANNUAL])
})

test('checkout is titled Beam, not the name of the shared Stripe account', async (t) => {
  const { checkout, checkouts } = await setup(t, { plan: 'free', customer: null })
  await checkout({ interval: 'month' })
  assert.equal(checkouts[0].get('branding_settings[display_name]'), 'Beam')
})

test('a missing or unknown billing choice never reaches Stripe and is explained', async (t) => {
  const { checkout, page, checkouts } = await setup(t, { plan: 'free', customer: null })
  // The page open before this price change sends no interval and said $5/month.
  for (const form of [{}, { interval: '' }, { interval: 'weekly' }] as Record<string, string>[]) {
    const res = await checkout(form)
    assert.equal(res.headers.get('location'), '/dashboard/billing?checkout_error=interval')
  }
  assert.equal(checkouts.length, 0)
  assert.match(await page('?checkout_error=interval'), /choose monthly or yearly billing/)
})

test('staging can use its own test-mode prices', async (t) => {
  const { checkout, checkouts } = await setup(t, { plan: 'free', customer: null }, {
    env: { STRIPE_PRO_MONTHLY_PRICE_ID: 'price_test_m', STRIPE_PRO_ANNUAL_PRICE_ID: 'price_test_y' },
  })
  await checkout({ interval: 'month' })
  await checkout({ interval: 'year' })
  assert.deepEqual(checkouts.map(c => c.get('line_items[0][price]')), ['price_test_m', 'price_test_y'])
})

test('production ignores price overrides', async (t) => {
  const { checkout, checkouts } = await setup(t, { plan: 'free', customer: null }, {
    env: { ENVIRONMENT: 'production', STRIPE_PRO_MONTHLY_PRICE_ID: 'price_old', STRIPE_PRO_ANNUAL_PRICE_ID: 'price_old' },
  })
  await checkout({ interval: 'month' })
  await checkout({ interval: 'year' })
  assert.deepEqual(checkouts.map(c => c.get('line_items[0][price]')), [MONTHLY, ANNUAL])
})

test('an account that signed up through an ended launch offer can still upgrade', async (t) => {
  const { checkout, page, checkouts, db } = await setup(t, { plan: 'free', customer: null })
  db.prepare("UPDATE users SET first_touch_offer_code = 'launch-2026'").run()
  assert.doesNotMatch(await page(), /25% off|name="offer"/)
  const res = await checkout({ interval: 'year' })
  assert.equal(res.headers.get('location'), 'https://checkout.stripe.com/c/pay/x')
  assert.equal(checkouts[0].get('metadata[launch_offer_code]'), null)

  // Someone who still sees the offer on an old page is told it has ended first.
  const stale = await checkout({ interval: 'year', offer: 'launch-2026' })
  assert.equal(stale.headers.get('location'), '/dashboard/billing?offer_error=expired')
  assert.equal(checkouts.length, 1)
})

test('a Pro account cannot start a second subscription', async (t) => {
  const { checkout, page, checkouts } = await setup(t, { plan: 'pro', customer: 'cus_1' }, { price: { unit_amount: 500, currency: 'usd', recurring: { interval: 'month' } } })
  const res = await checkout({ interval: 'month' })
  assert.equal(res.headers.get('location'), '/dashboard/billing?checkout_error=already_pro')
  assert.equal(checkouts.length, 0)
  assert.match(await page('?checkout_error=already_pro'), /already on Pro/)
})

test('an unknown offer code is refused, whatever it is called', async (t) => {
  const { checkout } = await setup(t, { plan: 'free', customer: null })
  for (const offer of ['nope', 'constructor']) {
    assert.equal((await checkout({ interval: 'month', offer })).headers.get('location'), '/dashboard/billing?offer_error=invalid')
  }
})

test('free accounts are offered both prices', async (t) => {
  const { page } = await setup(t, { plan: 'free', customer: null })
  const html = await page()
  assert.match(html, /name="interval" value="month"[\s\S]*?\$9\/month/)
  assert.match(html, /name="interval" value="year"[\s\S]*?\$90\/year/)
})

for (const [amount, interval, shown] of [[500, 'month', '$5/month'], [900, 'month', '$9/month'], [9000, 'year', '$90/year']] as const) {
  test(`a subscriber paying ${shown} sees that price`, async (t) => {
    const { page } = await setup(t, { plan: 'pro', customer: 'cus_1' }, { price: { unit_amount: amount, currency: 'usd', recurring: { interval } } })
    const html = await page()
    assert.deepEqual(html.match(/\$\d+\/(month|year)/g), [shown])
  })
}

test('a Pro account with no Stripe subscription is shown no price', async (t) => {
  const { page } = await setup(t, { plan: 'pro', customer: null })
  const html = await page()
  assert.doesNotMatch(html, /\$\d+\/(month|year)/)
  assert.match(html, /Unlimited sites · 500K pageviews\/mo/)
})
