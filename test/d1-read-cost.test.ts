import test from 'node:test'
import assert from 'node:assert/strict'
import { createSqliteD1 } from './helpers/sqliteD1'
import { app } from '../src/index'
import { computeGoalSummaries } from '../src/lib/goals'
import { PAGEVIEW_VISITOR_KEY_SQL } from '../src/lib/visitorKey'

/**
 * Read-cost guards from the 2026-12-06 D1 query review. D1 bills rows read, so
 * these assert on query plans and SQL shape, not just results.
 */

function plan(db: ReturnType<typeof createSqliteD1>['db'], sql: string): string {
  return (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as Array<{ detail: string }>).map(r => r.detail).join('\n')
}

test('event-goal queries seek on (site_id, event_name, timestamp), not the whole time window', async () => {
  // Measured in prod: the goal COUNT read 26,831 rows (every event in the
  // window, mostly demo_view) to return 11 signup_complete rows. Explain the
  // SQL goals.ts actually issues, so a change to its WHERE clause is caught.
  const { db, d1 } = createSqliteD1()
  const issued: string[] = []
  const recording = { ...d1, prepare(sql: string) { issued.push(sql); return d1.prepare(sql) } }
  await computeGoalSummaries({
    db: recording as never,
    siteId: 's1',
    goals: [{ id: 'g1', name: 'Signup', match_pattern: 'event:signup_complete' } as never],
    uvExpr: PAGEVIEW_VISITOR_KEY_SQL,
    startISO: '2026-11-06', endISO: '2026-12-07',
    previousStartISO: '2026-10-06', previousEndISO: '2026-11-06',
    totalVisitors: 0, previousTotalVisitors: 0,
  })
  const eventQueries = issued.filter(sql => /FROM custom_events/i.test(sql))
  assert.ok(eventQueries.length >= 2, `expected event-goal queries, saw ${eventQueries.length}`)
  for (const sql of eventQueries) {
    const explained = (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all('s1', '2026-11-06', '2026-12-07', 'signup_complete') as Array<{ detail: string }>)
      .map(r => r.detail).join('\n')
    assert.match(explained, /INDEX idx_custom_events_site_event_timestamp \(site_id=\? AND event_name=\? AND timestamp>\? AND timestamp<\?\)/, sql)
  }
})

test('collect-time event-name checks still use an index', () => {
  const { db } = createSqliteD1()
  assert.match(plan(db, `SELECT 1 FROM custom_events WHERE site_id = 's1' AND event_name = 'x' LIMIT 1`), /USING (COVERING )?INDEX/)
  assert.match(plan(db, `SELECT COUNT(DISTINCT event_name) FROM custom_events WHERE site_id = 's1'`), /USING (COVERING )?INDEX/)
})

test('the landing page total does not scan the whole pageviews table', async () => {
  // COUNT(*) FROM pageviews read every row (126k and growing) once an hour.
  const seen: string[] = []
  const env = {
    PUBLIC_BASE_URL: 'https://beam-privacy.com',
    DB: {
      prepare(sql: string) {
        seen.push(sql)
        const s = { bind: () => s, first: async () => ({ count: 4321 }), all: async () => ({ results: [] }), run: async () => ({}) }
        return s
      },
    },
    KV: { get: async () => null, put: async () => undefined },
  }
  const res = await app.request('https://beam-privacy.com/', { headers: { Accept: 'text/html' } }, env)
  assert.equal(res.status, 200)
  const pageviewSql = seen.filter(sql => /FROM pageviews/i.test(sql))
  assert.deepEqual(pageviewSql, ['SELECT COALESCE(MAX(id), 0) as count FROM pageviews'])
  assert.match(await res.text(), /pageviews tracked and counting/)
})
