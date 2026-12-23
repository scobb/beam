/**
 * Weekly backup of the production database to a private R2 bucket, run last by
 * the daily cron (src/scheduled.ts). Setup, restore and expiry: docs/runbook.md.
 *
 * It reads pages of rows rather than using D1's export, because an export makes
 * the database unavailable while it runs, and visits arriving then are lost.
 * The Worker may be recording visits in the same 128 MB of memory, so the file
 * is uploaded in parts and never held whole.
 */
import type { Env } from '../types'

/** D1 allows 1,000 queries per run, so this covers about 2 million rows. */
const PAGE_ROWS = 2000
/** R2 wants equal parts of at least 5 MiB. Only one is held in memory. */
const PART_BYTES = 8 * 1024 * 1024
/** Gives up here, tidily, a minute before runJobs would stop waiting (BACKUP_LIMIT_MINUTES). */
const MAX_MS = 4 * 60_000
/** With the other jobs' limits this stays under the 15 minutes Cloudflare allows a cron run. */
export const BACKUP_LIMIT_MINUTES = 5
/** D1 refuses statements over 100,000 bytes. */
const MAX_STATEMENT_BYTES = 99_000
/** UTF-16 units per piece of a long value: 6 bytes each at worst, as hex. */
const PIECE_LENGTH = 15_000
/** In a statement that is too long, values longer than this are saved in pieces. */
const LONG_VALUE = 100
/** Exists only while a backup is being restored. */
const PIECES = '"_restore_pieces"'
const HOUR_MS = 3600_000
const DAY_MS = 24 * HOUR_MS
/** The bucket deletes files after 28 days, and can take a day more. /privacy promises 30. */
const EXPIRED_MS = 29.5 * DAY_MS

/**
 * Makes one backup soon, for testing. It is in no config, so only someone
 * signed in to Cloudflare can add it (docs/runbook.md); the next deploy removes
 * it. Never on the hour: of two triggers in one minute Cloudflare fires one,
 * which could cost the daily run.
 */
export const BACKUP_NOW_CRON = '7-59/10 * * * *'

/**
 * Saved empty. The daily salt is the one value that could tie visitor hashes
 * back to an IP address, and Beam makes a new one when it is missing.
 */
const WITHOUT_ROWS = new Set(['daily_salts'])

interface ForeignKey { table: string; from: string; to: string | null }

const quoteName = (name: string): string => `"${name.replaceAll('"', '""')}"`

export function sqlValue(value: unknown): string {
  if (value === null) return 'NULL'
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  if (typeof value === 'string') {
    // A NUL character would end the SQL file early when it is restored.
    if (value.includes('\0')) {
      const hex = [...new TextEncoder().encode(value)].map(b => b.toString(16).padStart(2, '0')).join('')
      return `CAST(X'${hex}' AS TEXT)`
    }
    return `'${value.replaceAll("'", "''")}'`
  }
  throw new Error(`cannot back up a value of type ${typeof value}`)
}

const encoder = new TextEncoder()
const tooLong = (sql: string): boolean =>
  sql.length * 3 > MAX_STATEMENT_BYTES && encoder.encode(sql).length > MAX_STATEMENT_BYTES

/**
 * One INSERT, or several statements when a value is too long for one. Pieces
 * are joined in a table of their own, because a half-finished value in the real
 * one could break a UNIQUE or CHECK rule.
 */
export function insertSql(table: string, row: Record<string, unknown>): string {
  const insert = (values: string[]): string =>
    `INSERT INTO ${quoteName(table)} (${Object.keys(row).map(quoteName).join(',')}) VALUES(${values.join(',')});\n`
  const plain = insert(Object.values(row).map(sqlValue))
  if (!tooLong(plain)) return plain

  let pieces = ''
  const values = Object.values(row).map((value, i) => {
    if (typeof value !== 'string' || value.length <= LONG_VALUE) return sqlValue(value)
    pieces += `INSERT INTO ${PIECES} VALUES(${i},'');\n`
    for (let start = 0; start < value.length;) {
      let end = start + PIECE_LENGTH
      if (/[\uD800-\uDBFF]/.test(value[end - 1] ?? '')) end-- // keep both halves of a character together
      pieces += `UPDATE ${PIECES} SET value = value || ${sqlValue(value.slice(start, end))} WHERE id = ${i};\n`
      start = end
    }
    return `(SELECT value FROM ${PIECES} WHERE id = ${i})`
  })
  const joined = insert(values)
  if (tooLong(joined)) throw new Error(`a row in ${table} is too long to restore`)
  return `${pieces}${joined}DELETE FROM ${PIECES};\n`
}

/** The database as SQL, in the form `wrangler d1 execute --file` accepts. */
export async function* dumpDatabase(db: D1Database, counts: Record<string, number> = {}): AsyncGenerator<string> {
  const { results: schema } = await db.prepare(
    `SELECT type, name, sql FROM sqlite_master
     WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' AND name NOT LIKE '\\_cf\\_%' ESCAPE '\\'
     ORDER BY rowid`
  ).all<{ type: string; name: string; sql: string }>()
  const tables = new Map(schema.filter(s => s.type === 'table').map(s => [s.name, s.sql]))

  const foreignKeys = new Map<string, ForeignKey[]>()
  for (const name of tables.keys()) {
    const { results } = await db.prepare(`PRAGMA foreign_key_list(${quoteName(name)})`).all<ForeignKey>()
    foreignKeys.set(name, results)
  }
  // Parents before children, so every reference exists when a row is restored.
  const order: string[] = []
  const visit = (name: string, path: string[]): void => {
    if (order.includes(name)) return
    if (path.includes(name)) throw new Error(`circular foreign keys at ${name}`)
    for (const fk of foreignKeys.get(name) ?? []) visit(fk.table, [...path, name])
    order.push(name)
  }
  for (const name of tables.keys()) visit(name, [])

  // Values of each referenced column that made it into the backup. The site is
  // live while this runs: rows whose parent was added after the parent table
  // was read are left out, since they would make the restore fail. One race is
  // left: in a table with a UNIQUE column and over PAGE_ROWS rows, a row deleted
  // and added again between two pages could be saved twice.
  const saved = new Map<string, Set<unknown>>()
  const key = (table: string, column: string | null): string => `${table}.${column ?? 'id'}`
  for (const fks of foreignKeys.values()) for (const fk of fks) saved.set(key(fk.table, fk.to), new Set())

  // Nothing to do for these if one is too long, except not to call it a backup.
  for (const s of schema) if (tooLong(s.sql)) throw new Error(`the definition of ${s.name} is too long to restore`)
  yield `PRAGMA defer_foreign_keys=TRUE;\nCREATE TABLE ${PIECES} (id INTEGER PRIMARY KEY, value TEXT);\n`
  for (const name of order) {
    yield `${tables.get(name)};\n`
    counts[name] = 0
    if (WITHOUT_ROWS.has(name)) continue
    let last = Number.MIN_SAFE_INTEGER
    for (;;) {
      const { results } = await db.prepare(
        `SELECT rowid AS _backup_rowid, * FROM ${quoteName(name)} WHERE rowid > ? ORDER BY rowid LIMIT ${PAGE_ROWS}`
      ).bind(last).all<Record<string, unknown>>()
      let sql = ''
      for (const { _backup_rowid, ...row } of results) {
        last = _backup_rowid as number
        const orphan = foreignKeys.get(name)!.some(fk => row[fk.from] !== null && !saved.get(key(fk.table, fk.to))!.has(row[fk.from]))
        if (orphan) continue
        for (const column of Object.keys(row)) saved.get(key(name, column))?.add(row[column])
        sql += insertSql(name, row)
        counts[name]!++
      }
      if (sql) yield sql
      // Lets waiting requests run. Without this, one that lands on the same
      // copy of the Worker waits until the whole backup is done.
      await new Promise(resolve => setTimeout(resolve, 0))
      if (results.length < PAGE_ROWS) break
    }
  }
  yield `DROP TABLE ${PIECES};\n`
  // Indexes last: restoring is faster without them.
  for (const s of schema) if (s.type !== 'table') yield `${s.sql};\n`
}

async function saveBackup(db: D1Database, bucket: R2Bucket, now: Date): Promise<void> {
  const name = `beam-db-${now.toISOString().slice(0, 19).replaceAll(':', '-')}.sql.gz`
  const counts: Record<string, number> = {}
  const deadline = Date.now() + MAX_MS
  const upload = await bucket.createMultipartUpload(name)
  try {
    const gzip = new CompressionStream('gzip')
    const write = async (): Promise<void> => {
      const writer = gzip.writable.getWriter()
      try {
        for await (const sql of dumpDatabase(db, counts)) {
          if (Date.now() > deadline) throw new Error('backup took too long')
          await writer.write(encoder.encode(sql))
        }
        await writer.close()
      } catch (err) {
        writer.abort(err).catch(() => {})
        throw err
      }
    }
    const parts: R2UploadedPart[] = []
    let size = 0
    const send = async (): Promise<void> => {
      let part = new Uint8Array(PART_BYTES)
      let used = 0
      const flush = async (): Promise<void> => {
        parts.push(await upload.uploadPart(parts.length + 1, part.slice(0, used)))
        used = 0
      }
      for await (const chunk of gzip.readable as unknown as AsyncIterable<Uint8Array>) {
        size += chunk.length
        for (let rest = chunk; rest.length > 0;) {
          const take = rest.subarray(0, PART_BYTES - used)
          part.set(take, used)
          used += take.length
          rest = rest.subarray(take.length)
          if (used === PART_BYTES) await flush()
        }
      }
      if (used > 0) await flush()
    }
    await Promise.all([write(), send()])
    // Do not let an empty or wrong database pass for a good backup.
    if (!counts.users || !counts.sites || !counts.pageviews) throw new Error('backup has no users, sites or pageviews')
    const saved = await upload.complete(parts)
    if (saved.size !== size) {
      await bucket.delete(name)
      throw new Error(`backup is ${saved.size} bytes, expected ${size}`)
    }
  } catch (err) {
    await upload.abort().catch(() => {}) // R2 drops unfinished uploads after 7 days anyway
    throw err
  }
  console.log(`[backup] saved ${name}`, JSON.stringify(counts))
}

/**
 * Daily job: backs up when there is no backup from this week, which starts on
 * Monday (UTC). So it runs on Mondays, and after a failed or missed Monday every
 * day until it works. Throws if it cannot, so a missing backup raises an alert
 * daily. `onDemand` is for BACKUP_NOW_CRON.
 */
export async function backupIfDue(env: Env, now: Date, onDemand = false): Promise<void> {
  if (!env.BACKUPS) throw new Error('no BACKUPS bucket in the wrangler config, so nothing is backed up')
  const ages = async (): Promise<number[]> =>
    (await env.BACKUPS!.list({ prefix: 'beam-db-' })).objects.map(o => now.getTime() - o.uploaded.getTime())

  const newest = Math.min(...await ages()) // Infinity when there are none
  // The on-demand trigger repeats until it is removed.
  const sinceMonday = ((now.getUTCDay() + 6) % 7) * DAY_MS + now.getTime() % DAY_MS
  const due = newest > (onDemand ? HOUR_MS : sinceMonday)
  if (due) await saveBackup(env.DB, env.BACKUPS, now)

  if ((await ages()).some(age => age > EXPIRED_MS)) {
    throw new Error('old backups are not being deleted: check the 28-day expiry rule on the bucket')
  }
}
