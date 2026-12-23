import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { gunzipSync } from 'node:zlib'
import { unstable_readConfig } from 'wrangler'
import { app } from '../src/index'
import { BACKUP_LIMIT_MINUTES, BACKUP_NOW_CRON, backupIfDue, dumpDatabase, insertSql, sqlValue } from '../src/lib/backup'
import { DAILY_CRON } from '../src/lib/jobMonitor'
import { handleScheduled } from '../src/scheduled'
import { createFakeR2 } from './helpers/fakeR2'
import { createSqliteD1 } from './helpers/sqliteD1'

const MONDAY = '2026-12-28T09:00:05Z'
const HOUR = 3600_000
const DAY = 24 * HOUR

type Hook = (sql: string) => void

function setup(t: TestContext, now = MONDAY, r2 = createFakeR2()) {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse(now) })
  t.mock.method(console, 'log', () => {})
  t.mock.method(console, 'error', () => {})
  const { db, d1 } = createSqliteD1()
  const { bucket, files, aborts } = r2
  let hook: Hook = () => {}
  const env = {
    DB: { prepare: (sql: string) => { hook(sql); return d1.prepare(sql) } },
    BACKUPS: bucket,
    ENVIRONMENT: 'production',
  }
  db.exec("INSERT INTO users (id, email, password_hash, created_at, updated_at) VALUES ('u1', 'a@example.com', 'h', 'x', 'x')")
  addSite(db, 's1')
  addSite(db, 's2')
  const run = (onDemand = false) => backupIfDue(env as never, new Date(), onDemand)
  const at = (iso: string) => t.mock.timers.setTime(Date.parse(iso))
  return { db, env, files, aborts, run, at, before: (fn: Hook) => { hook = fn } }
}

function addSite(db: DatabaseSync, id: string): void {
  db.prepare("INSERT INTO sites (id, user_id, domain, name, created_at) VALUES (?, 'u1', 'example.org', ?, 'x')").run(id, id)
}

function addView(db: DatabaseSync, site: string, path: string): void {
  db.prepare("INSERT INTO pageviews (site_id, path, timestamp) VALUES (?, ?, 'x')").run(site, path)
}

/** Runs the file with foreign keys enforced, as D1 does. */
function restore(files: ReturnType<typeof createFakeR2>['files']): { db: DatabaseSync; sql: string } {
  const sql = gunzipSync([...files.values()][0]!.body).toString('utf8')
  // Every statement ends its line, though a line break can also be inside a value.
  for (const statement of sql.split(/;\n(?=PRAGMA|CREATE|INSERT|UPDATE|DELETE|DROP)/)) {
    assert.ok(Buffer.byteLength(statement) < 100_000, `D1 refuses a statement of ${Buffer.byteLength(statement)} bytes`)
  }
  const db = new DatabaseSync(':memory:')
  db.exec(`BEGIN; ${sql} COMMIT;`)
  return { db, sql }
}

const paths = (db: DatabaseSync) => db.prepare('SELECT id, site_id, hex(path) AS path, screen_width FROM pageviews ORDER BY id').all()

test('a backup restores to the same schema and rows, over several pages, without the daily salt', async (t) => {
  const { db, run, files } = setup(t)
  for (const path of ["/it's; DROP TABLE users;--", '/new\nline', '/-- c', '/é😀']) addView(db, 's1', path)
  for (let i = 0; i < 4500; i++) addView(db, 's2', `/${i}`)
  db.exec("DELETE FROM pageviews WHERE id = 6; INSERT INTO daily_salts VALUES ('2026-12-22', 'the-salt', 'x')")

  await run()
  assert.deepEqual([...files.keys()], ['beam-db-2026-12-28T09-00-05.sql.gz'])
  const copy = restore(files)
  const schema = (d: DatabaseSync) => d.prepare("SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY name").all()
  assert.deepEqual(schema(copy.db), schema(db))
  assert.equal(paths(copy.db).length, 4503)
  assert.deepEqual(paths(copy.db), paths(db))
  for (const table of ['users', 'sites', 'goals']) {
    assert.deepEqual(copy.db.prepare(`SELECT * FROM ${table}`).all(), db.prepare(`SELECT * FROM ${table}`).all())
  }
  assert.doesNotMatch(copy.sql, /the-salt/)
  assert.equal(copy.db.prepare('SELECT COUNT(*) AS n FROM daily_salts').get()!.n, 0)
})

test('a NUL character survives, and unexpected types are refused', () => {
  const hex = new DatabaseSync(':memory:').prepare(`SELECT hex(${sqlValue("a\0'é")}) AS h`).get()!.h
  assert.equal(hex, '610027C3A9')
  assert.throws(() => sqlValue(new ArrayBuffer(1)))
  assert.throws(() => sqlValue(Infinity))
})

test('values too long for one D1 statement are saved in pieces and restore exactly', async (t) => {
  const { db, run, files } = setup(t)
  const names = ['x'.repeat(100_001), "it's;\n".repeat(40_000), '😀'.repeat(60_001), 'é'.repeat(300_000)]
  names.forEach((name, i) => {
    addSite(db, `long${i}`)
    db.prepare('UPDATE sites SET name = ? WHERE id = ?').run(name, `long${i}`)
  })
  // Alike for longer than one piece, in a UNIQUE column.
  for (const end of ['a', 'b']) {
    db.prepare("INSERT INTO users (id, email, password_hash, created_at, updated_at) VALUES (?, ?, 'h', 'x', 'x')").run(`u-${end}`, 'm'.repeat(120_000) + end)
  }
  addView(db, 's1', '/')
  await run()
  const copy = restore(files).db
  for (const table of ['users', 'sites']) {
    assert.deepEqual(copy.prepare(`SELECT * FROM ${table} ORDER BY id`).all(), db.prepare(`SELECT * FROM ${table} ORDER BY id`).all())
  }
  assert.equal(copy.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = '_restore_pieces'").get()!.n, 0)
})

test('long values with NUL characters survive, and a row that cannot be split is an error', () => {
  const db = new DatabaseSync(':memory:')
  db.exec('CREATE TABLE _restore_pieces (id INTEGER PRIMARY KEY, value TEXT); CREATE TABLE t (a TEXT, b TEXT)')
  const value = 'a\0é'.repeat(20_000)
  db.exec(insertSql('t', { a: value, b: 'short' }))
  assert.equal(db.prepare('SELECT hex(a) AS h FROM t').get()!.h, Buffer.from(value).toString('hex').toUpperCase())
  const wide = Object.fromEntries(Array.from({ length: 2000 }, (_, i) => [`c${i}`, 'y'.repeat(99)]))
  assert.throws(() => insertSql('t', wide), /a row in t is too long to restore/)
})

test('sites added or deleted while the backup runs do not make it impossible to restore', async (t) => {
  const { db, run, files, before } = setup(t)
  addView(db, 's1', '/kept')
  addView(db, 's2', '/deleted')
  let changed = false
  before((sql) => {
    if (changed || !/FROM "pageviews"/.test(sql)) return // sites have been read by now
    changed = true
    addSite(db, 's3')
    addView(db, 's3', '/too-new')
    db.exec("DELETE FROM pageviews WHERE site_id = 's2'; DELETE FROM sites WHERE id = 's2'")
  })
  await run()
  assert.ok(changed)
  const copy = restore(files).db
  assert.deepEqual(copy.prepare('SELECT path FROM pageviews').all().map(r => r.path), ['/kept'])
})

test('a large backup is uploaded in equal parts, as R2 requires', async (t) => {
  const { db, run, files } = setup(t)
  db.exec('BEGIN')
  for (let i = 0; i < 9000; i++) addView(db, 's1', randomBytes(1000).toString('hex')) // about 9 MB compressed
  db.exec('COMMIT')
  await run()
  const [file] = files.values()
  assert.equal(file!.parts.length, 2)
  assert.equal(file!.parts[0], 8 * 1024 * 1024)
  assert.deepEqual(paths(restore(files).db), paths(db))
})

test('a failed read, an empty database or a missing bucket is an error, and leaves no file', async (t) => {
  const { db, env, run, files, aborts, before } = setup(t)
  await assert.rejects(run(), /no users, sites or pageviews/)
  addView(db, 's1', '/')
  before((sql) => { if (/FROM "pageviews"/.test(sql)) throw new Error('D1_ERROR: overloaded') })
  await assert.rejects(run(), /overloaded/)
  assert.equal(files.size, 0)
  assert.equal(aborts(), 2)
  await assert.rejects(backupIfDue({ ...env, BACKUPS: undefined } as never, new Date()), /no BACKUPS bucket/)
})

test('a file that is not the size sent is deleted, and is an error', async (t) => {
  const { db, run, files } = setup(t, MONDAY, createFakeR2({ losesBytes: 1 }))
  addView(db, 's1', '/')
  await assert.rejects(run(), /bytes, expected/)
  assert.equal(files.size, 0)
})

test('it gives up after 4 minutes, before the daily run stops waiting for it', async (t) => {
  const { db, run, files, aborts, before } = setup(t)
  addView(db, 's1', '/')
  let minutes = 0
  before((sql) => { if (/_backup_rowid/.test(sql)) t.mock.timers.setTime(Date.parse(MONDAY) + minutes * 60_000) })
  minutes = 3
  await run()
  assert.equal(files.size, 1)
  files.clear()
  t.mock.timers.setTime(Date.parse(MONDAY))
  minutes = 4.1
  await assert.rejects(run(), /took too long/)
  assert.equal(files.size, 0)
  assert.equal(aborts(), 1)
  assert.ok(BACKUP_LIMIT_MINUTES > 4 && 4 * 2 + BACKUP_LIMIT_MINUTES < 14, 'with the four other jobs, inside one cron run')
})

test('it lets waiting requests run between pages', async (t) => {
  const { db, env } = setup(t)
  for (let i = 0; i < 4500; i++) addView(db, 's1', `/${i}`)
  let waiting = false
  let served = 0
  // Nothing else here waits for anything, so only the pause lets a timer fire.
  for await (const sql of dumpDatabase(env.DB as never)) {
    if (!sql.startsWith('INSERT INTO "pageviews"')) continue
    if (!waiting) served++
    waiting = true
    setTimeout(() => { waiting = false }, 0)
  }
  assert.equal(served, 3, 'a request arriving during each page was served before the next')
})

test('it runs on Mondays, and daily after a failed Monday until it works', async (t) => {
  const { db, run, at, files, before } = setup(t)
  addView(db, 's1', '/')
  let broken = false
  before(() => { if (broken) throw new Error('D1_ERROR: overloaded') })
  await run()
  assert.equal(files.size, 1)
  for (const day of ['2026-12-29', '2026-12-31', '2027-01-03']) { at(`${day}T09:00:01Z`); await run() }
  assert.equal(files.size, 1, 'one a week')

  broken = true
  at('2027-01-04T09:00:05Z'); await assert.rejects(run(), /overloaded/)
  at('2027-01-05T09:00:01Z'); await assert.rejects(run(), /overloaded/, 'alerts again on Tuesday')
  broken = false
  at('2027-01-08T09:00:01Z'); await run()
  assert.equal(files.size, 2, 'caught up on Friday')
  at('2027-01-09T09:00:01Z'); await run()
  assert.equal(files.size, 2)

  broken = true // the newest backup is now only 3 days old on Monday
  at('2027-01-11T09:00:05Z'); await assert.rejects(run(), /overloaded/)
  at('2027-01-12T09:00:01Z'); await assert.rejects(run(), /overloaded/, 'still retried on Tuesday')
})

test('backups that outlive the 30 days in /privacy raise an error', async (t) => {
  const { db, run, at } = setup(t)
  addView(db, 's1', '/')
  await run()
  at('2027-01-26T09:00:01Z'); await run() // 29 days: R2 can take a day longer than the rule
  at('2027-01-27T09:00:06Z'); await assert.rejects(run(), /not being deleted/)

  const days = [...readFileSync('docs/runbook.md', 'utf8').matchAll(/--expire-days (\d+)/g)].map(m => Number(m[1]))
  assert.deepEqual(days, [28])
  const res = await app.request('https://beam-privacy.com/privacy', {}, { PUBLIC_BASE_URL: 'https://beam-privacy.com' })
  assert.match(await res.text(), /backups may keep copies for up to 30 more days/)
})

test('the daily run backs up last, and only in production', async (t) => {
  const { db, env, files, before } = setup(t)
  addView(db, 's1', '/')
  const seen: string[] = []
  before((sql) => { seen.push(sql) })
  await handleScheduled(env as never, DAILY_CRON)
  assert.equal(files.size, 1)
  const first = seen.findIndex(sql => sql.includes('sqlite_master'))
  assert.ok(seen.findIndex(sql => sql.includes('CROSS JOIN')) < first, 'after the other jobs')
  assert.ok(seen.slice(first).every(sql => /sqlite_master|foreign_key_list|_backup_rowid/.test(sql)), 'nothing after it')

  files.clear()
  for (const ENVIRONMENT of ['staging', 'development', undefined]) {
    await handleScheduled({ ...env, ENVIRONMENT } as never, DAILY_CRON)
  }
  assert.equal(files.size, 0)
})

test('the on-demand trigger only backs up, at most once an hour, and is in no config', async (t) => {
  const { db, env, at, files, before } = setup(t, '2026-12-30T15:07:00Z') // a Wednesday
  addView(db, 's1', '/')
  const seen: string[] = []
  before((sql) => { seen.push(sql) })
  await handleScheduled(env as never, BACKUP_NOW_CRON)
  at('2026-12-30T15:17:00Z'); await handleScheduled(env as never, BACKUP_NOW_CRON)
  assert.equal(files.size, 1)
  assert.ok(!seen.some(sql => sql.includes('alerts_enabled')))
  at('2026-12-30T16:17:00Z'); await handleScheduled(env as never, BACKUP_NOW_CRON)
  assert.equal(files.size, 2)
  // Sharing a minute with the daily trigger could stop the daily run.
  assert.match(BACKUP_NOW_CRON, /^7-59\/10 /)
  assert.ok(readFileSync('docs/runbook.md', 'utf8').includes(`\`${BACKUP_NOW_CRON}\``))
})

test('production configs bind the private bucket, with no copy for wrangler dev --remote', () => {
  for (const path of ['wrangler.toml', 'wrangler-noroutesdeploy.toml']) {
    const { r2_buckets } = unstable_readConfig({ config: path })
    assert.deepEqual(r2_buckets, [{ binding: 'BACKUPS', bucket_name: 'beam-backups' }], path)
  }
})
