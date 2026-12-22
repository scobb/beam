import type { AuthUser, Env } from '../types'

/**
 * Whether this user runs Beam, as opposed to being a customer of it. Owners are
 * listed by login email in OWNER_EMAILS (comma-separated). Unset means nobody.
 *
 * Signup does not verify email addresses, so only list one that already has an
 * account: anyone could register an unclaimed one and become an owner.
 */
export function isOwner(env: Pick<Env, 'OWNER_EMAILS'>, user: Pick<AuthUser, 'email'>): boolean {
  const email = user.email?.trim().toLowerCase()
  if (!email) return false
  return (env.OWNER_EMAILS ?? '').split(',').some(owner => owner.trim().toLowerCase() === email)
}
