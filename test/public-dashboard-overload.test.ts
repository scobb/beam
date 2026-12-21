import test from 'node:test'
import assert from 'node:assert/strict'
import { app } from '../src/index'
import {
  D1_OVERLOAD_REPORT_INTERVAL_MS,
  isD1OverloadError,
  resetD1OverloadReportThrottle,
  shouldReportD1Overload,
} from '../src/lib/d1Overload'
import { coalesceRender, inFlightRenderCount } from '../src/lib/publicDashboardGuard'

/**
 * A ~290 req/min burst on Beam's own public dashboard overloaded D1 on
 * 2026-12-04 (Sentry BEAM-7/BEAM-8) and surfaced as unhandled 500s. Overload
 * must become a 503 with Retry-After, and concurrent misses must share a render.
 */

const SITE_ID = 'site-under-test'
const OVERLOAD_MESSAGE = 'D1_ERROR: D1 DB is overloaded. Too many resources consumed within a 10 second window.: SQLITE_BUSY'

// ── Detector ──────────────────────────────────────────────────────────────────

test('isD1OverloadError matches the production D1 overload messages', () => {
  assert.equal(isD1OverloadError(new Error(OVERLOAD_MESSAGE)), true)
  assert.equal(isD1OverloadError(new Error('D1_ERROR: D1 DB is overloaded. Requests queued for too long.')), true)
  assert.equal(isD1OverloadError(new Error('Too many resources consumed within a 10 second window')), true)
  assert.equal(isD1OverloadError(new Error('D1_ERROR: Network connection lost.')), true)
  assert.equal(isD1OverloadError(new Error('D1_ERROR: D1 DB storage operation exceeded timeout which caused object to be reset.')), true, 'BEAM-D')
  assert.equal(isD1OverloadError(new Error('D1_ERROR: internal error; reference = e_fPYqxG_7a37391a')), true, 'BEAM-9')
  assert.equal(isD1OverloadError({ message: OVERLOAD_MESSAGE }), true, 'non-Error objects with a message')
  assert.equal(isD1OverloadError(OVERLOAD_MESSAGE), true, 'bare strings')
})

test('isD1OverloadError follows the cause chain', () => {
  const wrapped = new Error('D1_BATCH failed', { cause: new Error(OVERLOAD_MESSAGE) })
  assert.equal(isD1OverloadError(wrapped), true)
})

test('isD1OverloadError ignores unrelated errors', () => {
  assert.equal(isD1OverloadError(new Error('D1_ERROR: no such table: pageviews: SQLITE_ERROR')), false)
  assert.equal(isD1OverloadError(new TypeError("Cannot read properties of undefined (reading 'count')")), false)
  assert.equal(isD1OverloadError(new Error('internal error; reference = abc123')), false, 'not from D1')
  assert.equal(isD1OverloadError(null), false)
  assert.equal(isD1OverloadError(undefined), false)
  assert.equal(isD1OverloadError(42), false)
})

test('overload reports are throttled to one per route per interval', () => {
  resetD1OverloadReportThrottle()
  const t0 = 1_000_000
  assert.equal(shouldReportD1Overload('/public/:site_id', t0), true)
  assert.equal(shouldReportD1Overload('/public/:site_id', t0 + 1), false)
  assert.equal(shouldReportD1Overload('/embed/:siteId', t0 + 1), true, 'other routes have their own window')
  assert.equal(shouldReportD1Overload('/public/:site_id', t0 + D1_OVERLOAD_REPORT_INTERVAL_MS - 1), false)
  assert.equal(shouldReportD1Overload('/public/:site_id', t0 + D1_OVERLOAD_REPORT_INTERVAL_MS), true)
  resetD1OverloadReportThrottle()
})

// ── Coalescing ────────────────────────────────────────────────────────────────

function deferred<T>() {
  let resolve!: (v: T) => void
  let reject!: (e: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

test('concurrent renders for one key run once and share the result', async () => {
  const gate = deferred<string>()
  let calls = 0
  const render = () => { calls++; return gate.promise }
  const a = coalesceRender('k-success', render)
  const b = coalesceRender('k-success', render)
  assert.equal(a.shared, false)
  assert.equal(b.shared, true)
  assert.equal(calls, 1)
  gate.resolve('<html>ok</html>')
  assert.deepEqual(await Promise.all([a.html, b.html]), ['<html>ok</html>', '<html>ok</html>'])
  assert.equal(inFlightRenderCount(), 0, 'entry cleared after success')

  // Settled renders are not reused: the edge cache is the long-lived layer.
  const c = coalesceRender('k-success', async () => { calls++; return 'again' })
  assert.equal(c.shared, false)
  assert.equal(await c.html, 'again')
  assert.equal(calls, 2)
})

test('different keys do not share a render', async () => {
  let calls = 0
  const a = coalesceRender('k-a', async () => { calls++; return 'a' })
  const b = coalesceRender('k-b', async () => { calls++; return 'b' })
  assert.deepEqual(await Promise.all([a.html, b.html]), ['a', 'b'])
  assert.equal(calls, 2)
})

test('a failed render rejects every waiter and is retried by the next call', async () => {
  const gate = deferred<string>()
  let calls = 0
  const a = coalesceRender('k-fail', () => { calls++; return gate.promise })
  const b = coalesceRender('k-fail', () => { calls++; return gate.promise })
  gate.reject(new Error(OVERLOAD_MESSAGE))
  await assert.rejects(a.html, /overloaded/)
  await assert.rejects(b.html, /overloaded/)
  assert.equal(calls, 1)
  assert.equal(inFlightRenderCount(), 0, 'entry cleared after failure')

  const retry = coalesceRender('k-fail', async () => { calls++; return 'recovered' })
  assert.equal(retry.shared, false)
  assert.equal(await retry.html, 'recovered')
  assert.equal(calls, 2)
})

test('a stuck leader is evicted: waiters re-coalesce onto one fresh render', async () => {
  const never = new Promise<string>(() => {})
  const fresh = deferred<string>()
  let calls = 0
  coalesceRender('k-stuck', () => { calls++; return never })
  const w1 = coalesceRender('k-stuck', () => { calls++; return fresh.promise }, 50)
  const w2 = coalesceRender('k-stuck', () => { calls++; return fresh.promise }, 300)
  // Both waiters time out on the stuck leader. w1 (~50ms) becomes the new
  // leader; w2 (~300ms) joins it rather than rendering again, then would only
  // time out again at ~600ms. Checking at ~450ms leaves ~150ms of slack each way.
  await new Promise(r => setTimeout(r, 450))
  assert.equal(calls, 2, 'the stuck leader plus one replacement render, not one per waiter')
  assert.equal(inFlightRenderCount(), 1, 'only the replacement is in flight; the stuck entry is gone')
  fresh.resolve('fresh')
  assert.equal(await w1.html, 'fresh')
  assert.equal(await w2.html, 'fresh')
  assert.equal(inFlightRenderCount(), 0)
  const next = coalesceRender('k-stuck', async () => { calls++; return 'next' })
  assert.equal(next.shared, false, 'later misses do not wait on the stuck leader')
  assert.equal(await next.html, 'next')
})

test('an evicted leader settling late does not remove its replacement', async () => {
  const late = deferred<string>()
  const replacement = deferred<string>()
  coalesceRender('k-late', () => late.promise)
  const waiter = coalesceRender('k-late', () => replacement.promise, 100)
  await new Promise(r => setTimeout(r, 150)) // waiter times out and becomes the leader
  assert.equal(inFlightRenderCount(), 1)
  late.resolve('late')
  await new Promise(r => setTimeout(r, 0))
  assert.equal(inFlightRenderCount(), 1, 'replacement entry survives the late leader settling')
  replacement.resolve('replacement')
  assert.equal(await waiter.html, 'replacement')
  assert.equal(inFlightRenderCount(), 0)
})

test('an abandoned leader is evicted: waiters rejected by the runtime share one fresh render', async () => {
  // Workers rejects a waiter whose promise belongs to a request that has ended
  // (Sentry BEAM-A), while the leader's own render never settles or cleans up.
  // A thenable that rejects its awaiters models that: the leader stays pending.
  const abandoned = new Error('This promise was created by a request that has since ended, so it can never settle.')
  const fresh = deferred<string>()
  let calls = 0
  const leader = coalesceRender('k-abandoned', () => { calls++; return new Promise<string>(() => {}) })
  leader.html.then = ((_ok: unknown, fail?: (e: unknown) => unknown) => Promise.reject(abandoned).catch(fail)) as typeof leader.html.then
  const render = () => { calls++; return fresh.promise }
  const w1 = coalesceRender('k-abandoned', render)
  const w2 = coalesceRender('k-abandoned', render)
  await new Promise(r => setTimeout(r, 20))
  assert.equal(calls, 2, 'the abandoned leader plus one replacement render')
  assert.equal(inFlightRenderCount(), 1)
  fresh.resolve('fresh')
  assert.deepEqual(await Promise.all([w1.html, w2.html]), ['fresh', 'fresh'])
  assert.equal(inFlightRenderCount(), 0, 'the abandoned entry does not linger')
})

// ── Routes ────────────────────────────────────────────────────────────────────

type EnvOpts = { failSiteLookup?: Error; failBatch?: Error; batchGate?: Promise<void>; onPrepare?: (sql: string) => void }

function fakeEnv(opts: EnvOpts = {}) {
  const statement = (sql: string) => ({
    bind: () => statement(sql),
    first: async () => {
      if (/FROM sites WHERE id = \?/i.test(sql)) {
        if (opts.failSiteLookup) throw opts.failSiteLookup
        return { id: SITE_ID, name: 'Test', domain: 'test.dev', public: 1 }
      }
      if (opts.failBatch) throw opts.failBatch
      return { count: 0 }
    },
    all: async () => {
      if (opts.failBatch && !/FROM goals/i.test(sql)) throw opts.failBatch
      return { results: [] }
    },
    run: async () => ({}),
  })
  return {
    PUBLIC_BASE_URL: 'https://beam-privacy.com',
    DB: {
      prepare: (sql: string) => { opts.onPrepare?.(sql); return statement(sql) },
      async batch(statements: unknown[]) {
        if (opts.batchGate) await opts.batchGate
        if (opts.failBatch) throw opts.failBatch
        return statements.map(() => ({ results: [] }))
      },
    },
    KV: {
      list: async () => ({ keys: [] }),
      get: async () => null,
      put: async () => undefined,
    },
  }
}

function get(path: string): Request {
  return new Request(`https://beam-privacy.com${path}`, {
    headers: { 'user-agent': 'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/129.0.0.0 Mobile Safari/537.36' },
  })
}

function assertOverload503(res: Response) {
  assert.equal(res.status, 503)
  assert.equal(res.headers.get('retry-after'), '10')
  assert.equal(res.headers.get('x-robots-tag'), 'noindex, nofollow')
  assert.match(res.headers.get('content-type') ?? '', /text\/html/)
}

test('/public/:id answers 503 when the analytics batch overloads D1', async () => {
  const res = await app.request(get(`/public/${SITE_ID}`), undefined, fakeEnv({ failBatch: new Error(OVERLOAD_MESSAGE) }))
  assertOverload503(res)
  assert.match(await res.text(), /try again/i)
})

test('/public/:id answers 503 when the site lookup overloads D1', async () => {
  const res = await app.request(get(`/public/${SITE_ID}`), undefined, fakeEnv({ failSiteLookup: new Error(OVERLOAD_MESSAGE) }))
  assertOverload503(res)
})

test('/public/:id still surfaces non-overload errors as 500', async () => {
  const res = await app.request(get(`/public/${SITE_ID}`), undefined, fakeEnv({ failBatch: new Error('D1_ERROR: no such column: foo') }))
  assert.equal(res.status, 500)
})

test('/embed/:id answers 503 when D1 is overloaded', async () => {
  const res = await app.request(get(`/embed/${SITE_ID}`), undefined, fakeEnv({ failSiteLookup: new Error(OVERLOAD_MESSAGE) }))
  assertOverload503(res)
})

test('concurrent /public/:id misses render once', async () => {
  const gate = deferred<void>()
  // One goals lookup per render; it is the first query after the cache check.
  let renders = 0
  const env = fakeEnv({ batchGate: gate.promise, onPrepare: sql => { if (/FROM goals/i.test(sql)) renders++ } })
  const first = app.request(get(`/public/${SITE_ID}?range=7d`), undefined, env)
  const second = app.request(get(`/public/${SITE_ID}?range=7d`), undefined, env)
  // Let both requests reach the render before releasing the batch.
  await new Promise(r => setTimeout(r, 20))
  gate.resolve()
  const [a, b] = await Promise.all([first, second])
  assert.equal(a.status, 200)
  assert.equal(b.status, 200)
  assert.equal(renders, 1, 'the second request must await the first render')
  assert.deepEqual([a.headers.get('x-beam-cache'), b.headers.get('x-beam-cache')].sort(), ['COALESCED', 'MISS'])
  assert.equal(await a.text(), await b.text())
  assert.equal(inFlightRenderCount(), 0)
})
