import test from 'node:test'
import assert from 'node:assert/strict'
import { createSqliteD1 } from './helpers/sqliteD1'
import {
  computeVisitorId,
  deleteExpiredSalts,
  getDailySalt,
  resetSaltCacheForTests,
} from '../src/lib/visitorHash'

const NOON = new Date('2026-12-05T12:00:00Z')
const NEXT_DAY = new Date('2026-12-06T00:00:01Z')
const UA = 'Mozilla/5.0 (Macintosh) Chrome/131.0'

function setup() {
  resetSaltCacheForTests()
  const { db, d1 } = createSqliteD1()
  return { db, d1: d1 as unknown as D1Database }
}

function id(d1: D1Database, over: Partial<{ siteId: string; ip: string | null; userAgent: string; now: Date }> = {}) {
  return computeVisitorId({ db: d1, siteId: 'site-a', ip: '203.0.113.7', userAgent: UA, now: NOON, ...over })
}

test('the same IP, browser and site on one day give the same 16-hex visitor id', async () => {
  const { d1 } = setup()
  const a = await id(d1)
  const b = await id(d1, { now: new Date('2026-12-05T23:59:59Z') })
  assert.match(a ?? '', /^[0-9a-f]{16}$/)
  assert.equal(a, b)
})

test('a different site, IP, browser or day gives a different visitor id', async () => {
  const { d1 } = setup()
  const base = await id(d1)
  assert.notEqual(await id(d1, { siteId: 'site-b' }), base)
  assert.notEqual(await id(d1, { ip: '203.0.113.8' }), base)
  assert.notEqual(await id(d1, { userAgent: UA + ' Edg/131' }), base)
  assert.notEqual(await id(d1, { now: NEXT_DAY }), base)
})

test('no IP means no visitor id, so the row keeps the legacy key', async () => {
  const { d1 } = setup()
  assert.equal(await id(d1, { ip: null }), null)
  assert.equal(await id(d1, { ip: '' }), null)
})

test('every isolate gets the same salt for a day, even when they race', async () => {
  const { d1 } = setup()
  // Isolate 1 creates the salt; isolates 2 and 3 have empty caches and race.
  const first = await getDailySalt(d1, '2026-12-05')
  resetSaltCacheForTests()
  const [second, third] = await Promise.all([getDailySalt(d1, '2026-12-05'), getDailySalt(d1, '2026-12-05')])
  assert.equal(second, first)
  assert.equal(third, first)
  assert.match(first, /^[0-9a-f]{64}$/)
})

test('a new day gets a new salt and the old day\'s salt is deleted', async () => {
  const { db, d1 } = setup()
  const today = await getDailySalt(d1, '2026-12-05')
  const tomorrow = await getDailySalt(d1, '2026-12-06')
  assert.notEqual(tomorrow, today)
  const days = (db.prepare('SELECT day FROM daily_salts ORDER BY day').all() as Array<{ day: string }>).map(r => r.day)
  assert.deepEqual(days, ['2026-12-06'])
})

test('the daily cleanup deletes every salt older than today', async () => {
  const { db, d1 } = setup()
  const ins = db.prepare('INSERT INTO daily_salts (day, salt, created_at) VALUES (?, ?, ?)')
  ins.run('2026-12-03', 'a'.repeat(64), '2026-12-03T00:00:00Z')
  ins.run('2026-12-04', 'b'.repeat(64), '2026-12-04T00:00:00Z')
  ins.run('2026-12-05', 'c'.repeat(64), '2026-12-05T00:00:00Z')
  const deleted = await deleteExpiredSalts(d1, NOON)
  assert.equal(deleted, 2)
  const days = (db.prepare('SELECT day FROM daily_salts').all() as Array<{ day: string }>).map(r => r.day)
  assert.deepEqual(days, ['2026-12-05'])
})

test('if the salt table is unavailable, collection degrades to no visitor id instead of failing', async () => {
  resetSaltCacheForTests()
  const broken = {
    prepare: () => ({
      bind: () => ({
        run: async () => { throw new Error('D1_ERROR: overloaded') },
        first: async () => { throw new Error('D1_ERROR: overloaded') },
      }),
    }),
  } as unknown as D1Database
  assert.equal(await id(broken), null)
})

test('pageviews and custom_events have a nullable visitor_id column', () => {
  const { db } = setup()
  for (const table of ['pageviews', 'custom_events']) {
    const col = (db.prepare(`SELECT name, "notnull" AS nn FROM pragma_table_info('${table}') WHERE name = 'visitor_id'`).get() as { name: string; nn: number } | undefined)
    assert.ok(col, `${table}.visitor_id missing`)
    assert.equal(col.nn, 0)
  }
})

test('a failed cleanup of old salts still returns today\'s salt', async () => {
  const { d1 } = setup()
  const flaky = {
    prepare: (sql: string) => sql.startsWith('DELETE')
      ? { bind: () => ({ run: async () => { throw new Error('D1_ERROR: overloaded') } }) }
      : d1.prepare(sql),
  } as unknown as D1Database
  assert.match(await id(flaky) ?? '', /^[0-9a-f]{16}$/)
})

test('a late request for yesterday does not replace today\'s cached salt', async () => {
  const { d1 } = setup()
  const today = await getDailySalt(d1, '2026-12-06')
  // Yesterday's salt is already gone, so this inserts a fresh one; it must not
  // become the cache for the rest of today.
  await getDailySalt(d1, '2026-12-05')
  let queries = 0
  const counting = { prepare: (sql: string) => { queries++; return d1.prepare(sql) } } as unknown as D1Database
  assert.equal(await getDailySalt(counting, '2026-12-06'), today)
  assert.equal(queries, 0)
})
