/**
 * Trims an address and lowercases A-Z. Only A-Z, to match SQLite's LOWER():
 * toLowerCase() also folds characters such as the Kelvin sign into ASCII
 * letters, which would make two different addresses look like one account.
 */
export function normalizeEmail(email: unknown): string {
  if (typeof email !== 'string') return ''
  return email.trim().replace(/[A-Z]/g, letter => letter.toLowerCase())
}

/**
 * Accounts registered under this address in any letter case, the exact spelling
 * first. Signup now stores addresses lowercased and refuses variants, but it
 * used to do neither, so older accounts can be in mixed case and more than one
 * can match. The limit bounds the password hashing one login can cause.
 */
export async function findUsersByEmail<T>(db: D1Database, email: string): Promise<T[]> {
  const typed = email.trim()
  const { results } = await db.prepare(
    'SELECT * FROM users WHERE LOWER(email) = LOWER(?) ORDER BY email = ? DESC, created_at, id LIMIT 5'
  ).bind(typed, typed).all<T>()
  return results
}
