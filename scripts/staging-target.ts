// Refuses any staging config that could touch production, then prints the
// staging address. Used by `npm run deploy:staging` and `npm run smoke:staging`.
//
//   tsx scripts/staging-target.ts [config file]

import { existsSync, readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { unstable_readConfig } from 'wrangler'
import { LIVE_PRICE_IDS } from '../src/lib/pricing'

export const STAGING_CONFIG = 'wrangler.staging.toml'
const STAGING_D1 = '121c2d4a-89ad-4237-94e0-43810eb51f76'
const STAGING_KV = 'fc6960cc89ae497fb6040bdb55704f46'
// Datasets have names, not ids, and are created on first write.
const STAGING_DATASET = 'beam_collect_bots_staging'
const PRODUCTION_IDS = {
  "production's D1 database": '62c68903-0c63-447d-9236-c1221c1aa575',
  "production's KV namespace": 'eda926e0122f42daaec2772b2d552d04',
}

// Anything else is refused: RESEND_API_KEY would email real people, SENTRY_DSN
// would raise production alerts, and vars reach the Worker just as secrets do.
const ALLOWED_VARS = [
  'ENVIRONMENT', 'PUBLIC_BASE_URL', 'BEAM_SELF_SITE_ID', 'OWNER_EMAILS', 'SIGNUP_LIMIT_PER_HOUR',
  'COLLECT_BOT_FILTER',
  'STRIPE_PRO_MONTHLY_PRICE_ID', 'STRIPE_PRO_ANNUAL_PRICE_ID',
]

/** Everything wrong with using this config file as staging. Empty means safe. */
export function stagingProblems(path: string): string[] {
  const text = readFileSync(path, 'utf8')
  const config = unstable_readConfig({ config: path })
  const problems: string[] = []

  // The whole file, so ids in [env] blocks or preview settings count too.
  for (const [what, id] of Object.entries(PRODUCTION_IDS)) {
    if (text.toLowerCase().includes(id)) problems.push(`it contains the id of ${what}`)
  }
  if (config.name !== 'beam-staging') problems.push(`Worker name is ${config.name}, not beam-staging`)
  const d1 = config.d1_databases.map(db => `${db.database_name} ${db.database_id}`).join(', ')
  if (d1 !== `beam-db-staging ${STAGING_D1}`) problems.push(`D1 is not the staging database: ${d1}`)
  const kv = config.kv_namespaces.map(ns => ns.id).join(', ')
  if (kv !== STAGING_KV) problems.push(`KV is not the staging namespace: ${kv}`)
  // The whole file again; the production name is the start of the staging one.
  if (/beam_collect_bots(?!_staging\b)/i.test(text)) problems.push("it names production's Analytics Engine dataset")
  const datasets = config.analytics_engine_datasets.map(d => `${d.binding} ${d.dataset}`).join(', ')
  if (datasets !== `COLLECT_BOTS ${STAGING_DATASET}`) problems.push(`Analytics Engine is not the staging dataset: ${datasets}`)
  // Staging makes no backups. The whole file, so [env] blocks count too.
  if (config.r2_buckets.length > 0 || /beam-backups/i.test(text)) problems.push('it has an R2 bucket; backups are production only')
  if (config.route || config.routes?.length) problems.push('it has routes; staging uses workers.dev only')
  if (config.triggers.crons?.length !== 0) problems.push('triggers.crons must be an empty list')
  const extraVars = Object.keys(config.vars).filter(name => !ALLOWED_VARS.includes(name))
  if (extraVars.length > 0) problems.push(`these vars are not allowed on staging: ${extraVars.join(', ')}`)
  if (Object.values(config.vars).some(value => Object.values(LIVE_PRICE_IDS).includes(String(value)))) problems.push('it uses a live Stripe price id')
  // Bindings could reach production's Worker; keep_vars would keep dashboard vars this file never shows.
  if (config.services?.length) problems.push('it has service bindings')
  if (config.keep_vars) problems.push('keep_vars must stay off')
  if (config.vars.ENVIRONMENT !== 'staging') problems.push('ENVIRONMENT is not "staging"')
  if (config.vars.PUBLIC_BASE_URL !== 'https://beam-staging.invalid') {
    problems.push('PUBLIC_BASE_URL must stay the .invalid placeholder; the real address comes from BEAM_STAGING_URL')
  }
  return problems
}

/**
 * BEAM_STAGING_URL from the shell or the gitignored .env. It is not in the
 * repo because the account's workers.dev name is private.
 */
export function stagingUrlFrom(envValue: string | undefined, dotEnv: string): string | null {
  const url = envValue || /^BEAM_STAGING_URL=["']?([^"'\s]+)/m.exec(dotEnv)?.[1] || ''
  return /^https:\/\/beam-staging\.[a-z0-9-]+\.workers\.dev$/.test(url) ? url : null
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const path = process.argv[2] ?? STAGING_CONFIG
  const problems = stagingProblems(path)
  if (problems.length > 0) {
    console.error(`REFUSING to use ${path} as staging:\n${problems.map(p => `  - ${p}`).join('\n')}`)
    process.exit(1)
  }
  const url = stagingUrlFrom(process.env.BEAM_STAGING_URL, existsSync('.env') ? readFileSync('.env', 'utf8') : '')
  if (!url) {
    console.error('Set BEAM_STAGING_URL=https://beam-staging.<account subdomain>.workers.dev in .env (Cloudflare dashboard: Workers > beam-staging).')
    process.exit(1)
  }
  console.log(url)
}
