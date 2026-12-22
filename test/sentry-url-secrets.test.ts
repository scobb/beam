import test from 'node:test'
import assert from 'node:assert/strict'
import worker, { app } from '../src/index'
import { createApiKey } from '../src/lib/apiKeys'
import { scrubUrlSecrets } from '../src/lib/sentry'

const TOKEN = '3f1c9a52-7b1e-4c55-9d0e-aaaabbbbcccc'

/** Runs the real worker with Sentry on and returns everything it would send. */
async function sentToSentry(url: string, init: RequestInit, env: Record<string, unknown>): Promise<string> {
  const realFetch = globalThis.fetch
  const realRandom = Math.random
  const sent: string[] = []
  const pending: Promise<unknown>[] = []
  globalThis.fetch = (async (_url: unknown, req?: RequestInit) => {
    const body = req?.body
    sent.push(typeof body === 'string' ? body : new TextDecoder().decode(body as Uint8Array))
    return new Response('{}')
  }) as typeof fetch
  Math.random = () => 0 // sample every request
  try {
    const ctx = { waitUntil: (p: Promise<unknown>) => { pending.push(p) }, passThroughOnException() {}, props: {} }
    const fullEnv = { PUBLIC_BASE_URL: 'https://beam-privacy.com', SENTRY_DSN: 'https://key@o1.ingest.sentry.io/1', ...env }
    const handler = worker as unknown as { fetch(r: Request, e: unknown, c: unknown): Promise<Response> }
    const res = await handler.fetch(new Request(url, init), fullEnv, ctx)
    await res.text()
    for (let i = 0; i < pending.length; i++) await pending[i]
  } finally {
    globalThis.fetch = realFetch
    Math.random = realRandom
  }
  return sent.join('\n')
}

test('a sampled reset-password request reaches Sentry without its token', async () => {
  const out = await sentToSentry(`https://beam-privacy.com/reset-password?token=${TOKEN}`, {
    headers: { 'cf-connecting-ip': '203.0.113.9' },
  }, { KV: { get: async () => null } })
  assert.match(out, /"type":"transaction"/)
  assert.match(out, /\/reset-password/)
  assert.match(out, /token=\[Filtered\]/)
  assert.ok(!out.includes(TOKEN), 'token was sent to Sentry')
  // IPs stay, by decision: they are used for debugging and are in the policy.
  assert.match(out, /203\.0\.113\.9/)
})

test('an error on the reset page, or with it as Referer, carries no token', async () => {
  const KV = { get: async () => { throw new Error('KV down') } }
  const page = `https://beam-privacy.com/reset-password?token=${TOKEN}`
  const direct = await sentToSentry(page, {}, { KV })
  const viaReferer = await sentToSentry('https://beam-privacy.com/api/auth/reset-password', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', referer: page },
    body: JSON.stringify({ token: TOKEN, password: 'long-enough-password' }),
  }, { KV })
  for (const out of [direct, viaReferer]) {
    assert.match(out, /KV down/)
    assert.ok(!out.includes(TOKEN), 'token was sent to Sentry')
  }
})

test('scrubUrlSecrets redacts secrets and leaves other parameters alone', () => {
  const event = scrubUrlSecrets({
    a: `?x=1&token=${TOKEN}&y=2`,
    b: [`token=${TOKEN}`, { c: `/login?next=%2Freset-password%3Ftoken%3D${TOKEN}` }],
    d: '/dashboard/billing?success=1&session_id=cs_live_abc',
    e: '/pricing?utm_source=token&mytoken=keep',
    n: 5,
  })
  assert.deepEqual(event, {
    a: '?x=1&token=[Filtered]&y=2',
    b: ['token=[Filtered]', { c: '/login?next=%2Freset-password%3Ftoken%3D[Filtered]' }],
    d: '/dashboard/billing?success=1&session_id=[Filtered]',
    e: '/pricing?utm_source=token&mytoken=keep',
    n: 5,
  })
})

test('the reset page never passes its address on as a referrer', async () => {
  for (const query of ['', `?token=${TOKEN}`]) {
    const res = await app.request(`https://beam-privacy.com/reset-password${query}`, {}, {
      PUBLIC_BASE_URL: 'https://beam-privacy.com',
      KV: { get: async () => 'user-1' },
    })
    assert.equal(res.headers.get('Referrer-Policy'), 'no-referrer')
  }
})

test('API keys and login cookies never reach Sentry, in transactions or errors', async () => {
  const key = createApiKey()
  const init = { headers: { Authorization: `Bearer ${key}`, Cookie: 'beam_session=session-jwt-value', 'cf-connecting-ip': '203.0.113.9' } }
  const url = 'https://beam-privacy.com/api/v1/sites'
  const ok = await sentToSentry(url, init, { DB: { prepare: () => ({ bind: () => ({ first: async () => null }) }) } })
  const failing = await sentToSentry(url, init, { DB: { prepare: () => { throw new Error('DB down') } } })
  assert.match(ok, /"type":"transaction"/)
  assert.match(failing, /DB down/)
  for (const out of [ok, failing]) {
    assert.ok(!out.includes(key), 'API key was sent to Sentry')
    assert.ok(!out.includes('session-jwt-value'), 'login cookie was sent to Sentry')
    assert.match(out, /203\.0\.113\.9/)
  }
})

test('scrubUrlSecrets redacts checkout IDs in paths and API keys in text', () => {
  const key = createApiKey()
  assert.deepEqual(scrubUrlSecrets({
    url: 'https://api.stripe.com/v1/checkout/sessions/cs_live_a1B2c3',
    text: `bad key ${key}`,
    keep: 'beam_session beam_first_touch /js/beam.js',
  }), {
    url: 'https://api.stripe.com/v1/checkout/sessions/[Filtered]',
    text: 'bad key [Filtered]',
    keep: 'beam_session beam_first_touch /js/beam.js',
  })
})

test('credential headers are filtered whatever their value looks like', async () => {
  // Not shaped like an API key, so only the header filter can catch it.
  const out = await sentToSentry('https://beam-privacy.com/api/v1/sites', {
    headers: { Authorization: 'Basic dXNlcjpwYXNz' },
  }, { DB: { prepare: () => ({ bind: () => ({ first: async () => null }) }) } })
  assert.match(out, /"type":"transaction"/)
  assert.ok(!out.includes('dXNlcjpwYXNz'), 'Authorization value was sent to Sentry')
})

test('secrets are redacted by shape, including inside URL-encoded text', () => {
  const key = createApiKey()
  // Built in pieces so secret scanners do not flag these fakes.
  const fakes = [
    ['sk', 'live', 'FAKEfake1234'].join('_'),
    ['rk', 'test', 'FAKEfake1234'].join('_'),
    ['whsec', 'FAKEfake1234'].join('_'),
    ['re', 'FAKEfak3', 'FAKEfakeFAKEfake'].join('_'),
  ]
  for (const text of [
    `?authorization=Bearer%20${key}`,
    `?next=%2Fx%3Fkey%3D${key}`,
    `?k=beam_${key}`,
    key.toUpperCase(),
    ...fakes.map(fake => `Invalid API Key provided: ${fake}`),
  ]) {
    const { out } = scrubUrlSecrets({ out: text })
    assert.match(out, /\[Filtered\]/, text)
    for (const secret of [key, key.toUpperCase(), ...fakes]) assert.ok(!out.includes(secret), text)
  }
  assert.equal(scrubUrlSecrets({ u: '?u=%2Fsessions%2Fcs_live_a1B2c3' }).u, '?u=%2Fsessions%2F[Filtered]')
  assert.equal(scrubUrlSecrets({ u: '/dashboard/billing?api_key_flash=0f1e-2d3c' }).u, '/dashboard/billing?api_key_flash=[Filtered]')

  const keep = {
    release: 'e2f1c93a5b7d9e1f3a5c7e9b1d3f5a7c9e1b3d5f',
    traceId: '0af7651916cd43dd8448eb211c80319c',
    siteId: '3f1c9a52-7b1e-4c55-9d0e-aaaabbbbcccc',
    customer: 'cus_NffrFeUfNV2Hib',
    sql: 'SELECT first_touch_offer_code, core_metric_name FROM users',
  }
  assert.deepEqual(scrubUrlSecrets(keep), keep)
})

test('error events have their credential headers filtered too', async () => {
  const out = await sentToSentry('https://beam-privacy.com/api/v1/sites', {
    headers: { Authorization: 'Bearer not-a-key-shaped-value-but-long-enough' },
  }, { DB: { prepare: () => { throw new Error('DB down') } } })
  assert.match(out, /DB down/)
  assert.ok(!out.includes('not-a-key-shaped-value-but-long-enough'), 'Authorization value was sent to Sentry')
})

test('passwords in a URL, JWTs and over-long keys are redacted whole', () => {
  const jwt = ['eyJhbGciOiJIUzI1NiJ9', 'eyJzdWIiOiJmYWtlIn0', 'c2lnbmF0dXJl'].join('.')
  assert.deepEqual(scrubUrlSecrets({
    login: '/login?email=a%40example.com&password=hunter2hunter2',
    jwt: `bad session ${jwt}`,
    encoded: `?authorization=Bearer%20${jwt}`,
    long: `id ${'a1'.repeat(40)} end`,
    name: 're_engagement_notifications',
  }), {
    login: '/login?email=a%40example.com&password=[Filtered]',
    jwt: 'bad session [Filtered]',
    encoded: '?authorization=Bearer%20[Filtered]',
    long: 'id [Filtered] end',
    name: 're_engagement_notifications',
  })
})
