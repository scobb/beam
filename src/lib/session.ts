import type { Context } from 'hono'
import { setCookie } from 'hono/cookie'
import { createJWT } from '../auth'
import type { AuthUser, Env } from '../types'
import { getPublicBaseUrl } from './publicUrl'

// In a public repo, so anyone can sign tokens with it. Local development only.
const LOCAL_SECRET = 'dev-secret-changeme'

/**
 * Local development, judged by configuration only and never by the request.
 * ENVIRONMENT alone is not enough: wrangler.toml sets it to "production" even
 * for `wrangler dev`, while local servers all set PUBLIC_BASE_URL to localhost.
 */
function isLocalDevelopment(env: Env): boolean {
  if (env.ENVIRONMENT === 'development') return true
  return ['localhost', '127.0.0.1', '[::1]'].includes(new URL(getPublicBaseUrl(env)).hostname)
}

/** The secret that signs sessions and unsubscribe links. Throws rather than use a guessable one. */
export function getJwtSecret(env: Env): string {
  const secret = env.BEAM_JWT_SECRET
  if (secret?.trim() && secret !== LOCAL_SECRET) return secret
  if (isLocalDevelopment(env)) return LOCAL_SECRET
  throw new Error('BEAM_JWT_SECRET is not set. For local development use `npm run dev`.')
}

export type SessionUser = {
  id: string
  email: string
  plan: string
  /** Missing until migration 0021 has run. */
  session_version?: number
}

type AppEnv = { Bindings: Env; Variables: { user: AuthUser } }

/** Signs the user in: sets the session cookie and returns its token. */
export async function startSession(c: Context<AppEnv>, user: SessionUser, ttlSeconds: number): Promise<string> {
  const token = await createJWT({
    sub: user.id,
    email: user.email,
    plan: user.plan,
    sv: user.session_version ?? 0,
    exp: Math.floor(Date.now() / 1000) + ttlSeconds,
  }, getJwtSecret(c.env))

  setCookie(c, 'beam_session', token, {
    httpOnly: true,
    secure: c.env.ENVIRONMENT !== 'development',
    sameSite: 'Lax',
    maxAge: ttlSeconds,
    path: '/',
  })
  return token
}

/**
 * What a reset link's KV entry holds: the account, and its session version when
 * the link was made. A reset raises the version, so older links stop matching.
 */
export function resetLinkValue(user: Pick<SessionUser, 'id' | 'session_version'>): string {
  return `${user.id}:${user.session_version ?? 0}`
}

/**
 * Stores a new password hash and ends every session and other reset link the
 * account has. False if the link was overtaken by another reset, or the account
 * is gone.
 */
export async function resetPassword(db: D1Database, linkValue: string, passwordHash: string): Promise<boolean> {
  // Links made before versions were stored hold only the user id: version 0.
  const [userId, version = '0'] = linkValue.split(':')
  const now = new Date().toISOString()
  try {
    const { meta } = await db.prepare(
      'UPDATE users SET password_hash = ?, session_version = session_version + 1, updated_at = ? WHERE id = ? AND session_version = ?'
    ).bind(passwordHash, now, userId, Number(version)).run()
    return meta.changes > 0
  } catch (err) {
    // Before migration 0021 a reset must still work, though it ends nothing.
    if (!/no such column: session_version/i.test(String(err))) throw err
    const { meta } = await db.prepare('UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?')
      .bind(passwordHash, now, userId).run()
    return meta.changes > 0
  }
}
