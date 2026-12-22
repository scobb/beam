import type { AuthUser, Env } from '../types'

/**
 * Whether this user runs Beam, as opposed to being a customer of it. Owners are
 * listed by login email in OWNER_EMAILS (comma-separated). Unset means nobody.
 *
 * The comparison is exact, including letter case. Signup does not verify
 * addresses, and older accounts can differ only by case, so a looser match could
 * make somebody else's variant an owner. For the same reason, only list an
 * address that already has an account, spelled as it was registered.
 */
export function isOwner(env: Pick<Env, 'OWNER_EMAILS'>, user: Pick<AuthUser, 'email'>): boolean {
  if (!user.email) return false
  return (env.OWNER_EMAILS ?? '').split(',').some(owner => owner.trim() === user.email)
}
