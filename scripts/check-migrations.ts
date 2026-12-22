// Stops a deploy when production's D1 is missing a migration from this checkout.
// Run by CI before `wrangler deploy`. It only reads: it never applies anything.
//
//   tsx scripts/check-migrations.ts
//
// Exit codes: 0 all applied, 1 migrations pending, 2 could not find out.
// Both 1 and 2 stop the deploy. The version already live keeps running, which
// is safer than putting code on a schema nobody has confirmed.
//
// It queries the API directly because `wrangler d1 migrations list` first runs
// CREATE TABLE, so it would need write access to production's database.
// Needs CLOUDFLARE_ACCOUNT_ID, and CLOUDFLARE_API_TOKEN with Account > D1 > Read.

import { readdirSync } from 'node:fs'
import { unstable_readConfig } from 'wrangler'

// The config CI deploys with, so this checks the database the Worker will use.
const CONFIG = 'wrangler-noroutesdeploy.toml'
const ATTEMPTS = 3

class CannotCheck extends Error {
  constructor(readonly title: string, message: string) { super(message) }
}

async function appliedMigrations(databaseId: string): Promise<Set<string>> {
  const { CLOUDFLARE_API_TOKEN: token, CLOUDFLARE_ACCOUNT_ID: account } = process.env
  if (!token || !account) {
    throw new CannotCheck('Cannot check migrations: secret missing',
      'CLOUDFLARE_API_TOKEN or CLOUDFLARE_ACCOUNT_ID is not set.')
  }
  const api = process.env.CLOUDFLARE_API_BASE_URL ?? 'https://api.cloudflare.com/client/v4'

  let problem = ''
  for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
    if (attempt > 1) await new Promise(resolve => setTimeout(resolve, attempt * 1000))
    let status: number
    let body: any
    try {
      const res = await fetch(`${api}/accounts/${account}/d1/database/${databaseId}/query`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ sql: 'SELECT name FROM d1_migrations' }),
        signal: AbortSignal.timeout(15_000),
      })
      status = res.status
      body = await res.json().catch(() => null)
    } catch {
      problem = 'no response from the Cloudflare API'
      continue
    }

    if (status === 401 || status === 403) {
      throw new CannotCheck('Cannot check migrations: token needs D1 Read',
        `Cloudflare refused the token (HTTP ${status}). This does NOT mean migrations are pending. ` +
        'In the Cloudflare dashboard, edit the API token stored as CLOUDFLARE_API_TOKEN and add the permission ' +
        'Account > D1 > Read. Editing keeps the token value, so the GitHub secret stays the same. ' +
        'If it already has that permission, the token is expired or revoked.')
    }
    const rows = body?.result?.[0]?.results
    if (status === 200 && body?.success === true && Array.isArray(rows)) {
      return new Set(rows.map((row: { name: string }) => row.name))
    }
    // Status and codes only: these logs are public.
    const codes = (body?.errors ?? []).map((e: { code: number }) => e.code).join(', ')
    problem = `HTTP ${status}${codes && `, error code ${codes}`}`
  }
  throw new CannotCheck('Cannot check migrations: Cloudflare API error',
    `Could not read production's migration list (${problem}). This does NOT mean migrations are pending. ` +
    'Re-run the failed job; if it keeps failing, check Cloudflare status.')
}

function fail(title: string, message: string, code: number): never {
  console.log(`::error title=${title}::${message.replaceAll('%', '%25').replaceAll('\n', '%0A')}`)
  process.exit(code)
}

async function main(): Promise<void> {
  const db = unstable_readConfig({ config: CONFIG }).d1_databases.find(d => d.binding === 'DB')
  if (!db?.database_id) throw new CannotCheck('Cannot check migrations: no database', `${CONFIG} has no DB binding.`)
  const local = readdirSync(db.migrations_dir ?? 'migrations').filter(name => name.endsWith('.sql')).sort()
  if (local.length === 0) throw new CannotCheck('Cannot check migrations: none found', 'No migration files in this checkout.')

  // Compare whole filenames. Numbers are not unique (there is more than one
  // 0017), and production may list migrations this checkout does not have.
  const applied = await appliedMigrations(db.database_id)
  const pending = local.filter(name => !applied.has(name))
  if (pending.length > 0) {
    fail('Deploy stopped: migrations not applied to production',
      `Production's database is missing:\n${pending.map(name => `  ${name}`).join('\n')}\n` +
      'Nothing was deployed. With the owner\'s go-ahead, apply them from an up-to-date main, then re-run this job:\n' +
      `  npx wrangler d1 migrations apply ${db.database_name} --remote`, 1)
  }
  console.log(`All ${local.length} migrations in this checkout are applied to production.`)
}

main().catch((error: unknown) => {
  if (error instanceof CannotCheck) fail(error.title, `Deploy stopped. ${error.message}`, 2)
  fail('Cannot check migrations: unexpected error', `Deploy stopped. ${(error as Error).name}`, 2)
})
