import { createMiddleware } from 'hono/factory'
import { getCookie } from 'hono/cookie'
import { setUser } from '@sentry/cloudflare'
import { verifyJWT } from '../auth'
import { getJwtSecret, type SessionUser } from '../lib/session'
import type { Env, AuthUser } from '../types'

export const authMiddleware = createMiddleware<{
  Bindings: Env
  Variables: { user: AuthUser }
}>(async (c, next) => {
  const token = getCookie(c, 'beam_session')
  if (!token) return c.redirect('/login')

  const payload = await verifyJWT(token, getJwtSecret(c.env)) as AuthUser | null
  if (!payload) return c.redirect('/login')

  // SELECT * because naming session_version fails until migration 0021 has run.
  const account = await c.env.DB.prepare('SELECT * FROM users WHERE id = ?').bind(payload.sub).first<SessionUser>()
  // Tokens from before session versions have no sv, and count as version 0.
  if (!account || (payload.sv ?? 0) !== (account.session_version ?? 0)) return c.redirect('/login')

  // The plan in the token is from login; handlers need the current one.
  c.set('user', { ...payload, plan: account.plan })
  // Tag Sentry errors with user ID (not email) for authenticated routes
  setUser({ id: payload.sub })
  await next()
})
