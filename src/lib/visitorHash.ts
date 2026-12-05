/**
 * Salted-hash visitor ids (docs/visitor-hash-plan.md).
 *
 * visitor_id = first 16 hex of SHA-256(daily salt | site id | IP | User-Agent).
 * The salt is random, one per UTC day, shared by every isolate through the
 * daily_salts table, and deleted once the day is over. The IP and User-Agent
 * are only hashed, never stored, and site_id in the input keeps one person
 * from being linked across sites.
 */

const SALT_BYTES = 32
const VISITOR_ID_HEX_CHARS = 16

// Isolate-local cache: at most one entry, today's salt.
let cachedDay: string | null = null
let cachedSalt: string | null = null

export function resetSaltCacheForTests(): void {
  cachedDay = null
  cachedSalt = null
}

/** UTC calendar day (YYYY-MM-DD), the same day boundary dashboards use. */
export function utcDay(date: Date): string {
  return date.toISOString().slice(0, 10)
}

function toHex(bytes: ArrayBuffer | Uint8Array): string {
  return [...new Uint8Array(bytes)].map(b => b.toString(16).padStart(2, '0')).join('')
}

/**
 * The salt for `day`. The first isolate to ask inserts one; INSERT OR IGNORE
 * plus a read-back means racing isolates all end up with the same salt.
 * Creating a new day's salt also deletes earlier days' salts.
 */
export async function getDailySalt(db: D1Database, day: string): Promise<string> {
  if (cachedDay === day && cachedSalt) return cachedSalt

  const fresh = toHex(crypto.getRandomValues(new Uint8Array(SALT_BYTES)))
  await db.prepare('INSERT OR IGNORE INTO daily_salts (day, salt, created_at) VALUES (?, ?, ?)')
    .bind(day, fresh, new Date().toISOString())
    .run()
  const row = await db.prepare('SELECT salt FROM daily_salts WHERE day = ?').bind(day).first<{ salt: string }>()
  if (!row?.salt) throw new Error(`daily salt missing for ${day}`)
  try {
    await db.prepare('DELETE FROM daily_salts WHERE day < ?').bind(day).run()
  } catch (err) {
    // Today's salt is fine; the daily cron retries the cleanup.
    console.error('[visitorHash] deleting old salts failed', err instanceof Error ? err.message : err)
  }

  // A request that started just before midnight can finish after one that
  // started just after it; never let the older day replace the newer cache.
  if (!cachedDay || day >= cachedDay) {
    cachedDay = day
    cachedSalt = row.salt
  }
  return row.salt
}

/** Deletes salts for days before `now`'s UTC day. Returns how many were removed. */
export async function deleteExpiredSalts(db: D1Database, now: Date = new Date()): Promise<number> {
  const result = await db.prepare('DELETE FROM daily_salts WHERE day < ?').bind(utcDay(now)).run()
  return Number(result.meta?.changes ?? 0)
}

/**
 * The visitor id for one request, or null when there is no IP or the salt
 * cannot be read. Null rows fall back to the legacy visitor key, so a salt
 * problem never blocks collection.
 */
export async function computeVisitorId(params: {
  db: D1Database
  siteId: string
  ip: string | null | undefined
  userAgent: string
  now: Date
}): Promise<string | null> {
  const { db, siteId, ip, userAgent, now } = params
  if (!ip) return null
  try {
    const salt = await getDailySalt(db, utcDay(now))
    const input = new TextEncoder().encode(`${salt}|${siteId}|${ip}|${userAgent}`)
    const digest = await crypto.subtle.digest('SHA-256', input)
    return toHex(digest).slice(0, VISITOR_ID_HEX_CHARS)
  } catch (err) {
    // Collection carries on without a visitor id; log so a broken salt table
    // shows up instead of silently reverting every row to the legacy key.
    console.error('[visitorHash] could not compute visitor id', err instanceof Error ? err.message : err)
    return null
  }
}
