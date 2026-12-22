import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { unstable_readConfig } from 'wrangler'
import { app } from '../src/index'
import { STAGING_CONFIG, stagingProblems, stagingUrlFrom } from '../scripts/staging-target'
import { createSqliteD1 } from './helpers/sqliteD1'

const PATHS = ['/', '/signup', '/robots.txt', '/health', '/favicon.ico', '/dashboard', '/no-such-page']

function createEnv(vars: Record<string, string>) {
  const store = new Map<string, string>()
  const KV = {
    get: async (key: string) => store.get(key) ?? null,
    put: async (key: string, value: string) => { store.set(key, value) },
  }
  return { DB: createSqliteD1().d1, KV, BEAM_JWT_SECRET: 'jwt_test', ...vars }
}

test('staging tells search engines not to index any response', async () => {
  const env = createEnv({ ENVIRONMENT: 'staging' })
  for (const path of PATHS) {
    const res = await app.request(`https://staging.example${path}`, {}, env)
    assert.equal(res.headers.get('x-robots-tag'), 'noindex, nofollow', path)
  }
})

test('production and unset environments send no X-Robots-Tag', async () => {
  for (const vars of [{ ENVIRONMENT: 'production' }, {}]) {
    const env = createEnv(vars as Record<string, string>)
    for (const path of PATHS) {
      const res = await app.request(`https://beam-privacy.com${path}`, {}, env)
      assert.equal(res.headers.get('x-robots-tag'), null, path)
    }
  }
})

async function acceptedSignups(vars: Record<string, string>, attempts: number): Promise<number> {
  const env = createEnv(vars)
  let accepted = 0
  for (let i = 0; i < attempts; i++) {
    // An incomplete body still counts towards the limit, and skips slow hashing.
    const res = await app.request('https://beam.example/api/auth/signup', {
      method: 'POST', body: '{}', headers: { 'cf-connecting-ip': '203.0.113.9' },
    }, env)
    if (res.status !== 429) accepted++
  }
  return accepted
}

test('signup limit is 10 per IP unless SIGNUP_LIMIT_PER_HOUR raises it', async () => {
  assert.equal(await acceptedSignups({ ENVIRONMENT: 'production' }, 12), 10)
  assert.equal(await acceptedSignups({ SIGNUP_LIMIT_PER_HOUR: 'junk' }, 12), 10)
  assert.equal(await acceptedSignups({ SIGNUP_LIMIT_PER_HOUR: '11' }, 12), 11)
})

test('the staging config is safe to deploy', () => {
  assert.deepEqual(stagingProblems(STAGING_CONFIG), [])
})

test('the staging guard rejects production configs and production ids', () => {
  for (const path of ['wrangler.toml', 'wrangler-noroutesdeploy.toml']) {
    const problems = stagingProblems(path).join('\n')
    assert.match(problems, /production's D1/, path)
    assert.match(problems, /production's KV/, path)
    assert.match(problems, /production's Analytics Engine/, path)
    assert.match(problems, /R2 bucket/, path)
  }

  const staging = readFileSync(STAGING_CONFIG, 'utf8')
  const dir = mkdtempSync(join(tmpdir(), 'beam-staging-'))
  const check = (from: string, to: string) => {
    assert.ok(staging.includes(from), from)
    const path = join(dir, 'wrangler.toml')
    writeFileSync(path, staging.replace(from, to))
    return stagingProblems(path).join('\n')
  }
  assert.match(check('121c2d4a-89ad-4237-94e0-43810eb51f76', '62c68903-0c63-447d-9236-c1221c1aa575'), /production's D1/)
  assert.match(check('fc6960cc89ae497fb6040bdb55704f46', 'eda926e0122f42daaec2772b2d552d04'), /production's KV/)
  assert.match(check('beam_collect_bots_staging', 'beam_collect_bots'), /production's Analytics Engine/)
  assert.match(check('beam_collect_bots_staging', 'something_else'), /not the staging dataset/)
  // In an [env] block too, which the top-level check does not see.
  assert.match(check('[triggers]', '[[env.x.analytics_engine_datasets]]\nbinding = "B"\ndataset = "beam_collect_bots"\n\n[triggers]'), /production's Analytics Engine/)
  for (const bucket of ['beam-backups', 'something-else']) {
    assert.match(check('[triggers]', `[[r2_buckets]]\nbinding = "BACKUPS"\nbucket_name = "${bucket}"\n\n[triggers]`), /R2 bucket/)
  }
  assert.match(check('[triggers]', '[[env.x.r2_buckets]]\nbinding = "BACKUPS"\nbucket_name = "beam-backups"\n\n[triggers]'), /R2 bucket/)
  assert.equal(check('ENVIRONMENT = "staging"', 'ENVIRONMENT = "staging"\nCOLLECT_BOT_FILTER = "enforce"'), '')
  assert.match(check('name = "beam-staging"', 'name = "beam"'), /Worker name/)
  assert.match(check('crons = []', 'crons = ["0 9 * * *"]'), /crons/)
  assert.match(check('crons = []', ''), /crons/)
  assert.match(check('beam-staging.invalid', 'beam-privacy.com'), /PUBLIC_BASE_URL/)
  assert.match(check('ENVIRONMENT = "staging"', 'ENVIRONMENT = "production"'), /ENVIRONMENT/)
  assert.match(check('ENVIRONMENT = "staging"', 'ENVIRONMENT = "staging"\nRESEND_API_KEY = "x"'), /not allowed on staging: RESEND_API_KEY/)
  assert.match(check('price_1UpJcCRhEblTFzox9t6prhNc', 'price_1UpHVBRhEblTFzoxXJsYDebb'), /live Stripe price/)
  assert.match(check('workers_dev = true', 'workers_dev = true\nkeep_vars = true'), /keep_vars/)
  assert.match(check('[triggers]', '[[services]]\nbinding = "PROD"\nservice = "beam"\n\n[triggers]'), /service bindings/)
})

test('the staging address must be the beam-staging workers.dev address', () => {
  const url = 'https://beam-staging.acct.workers.dev'
  assert.equal(stagingUrlFrom(url, ''), url)
  assert.equal(stagingUrlFrom(undefined, `A=1\nBEAM_STAGING_URL=${url}\n`), url)
  for (const bad of ['https://beam-privacy.com', 'https://beam.acct.workers.dev', `${url}'; DROP TABLE users`]) {
    assert.equal(stagingUrlFrom(bad, ''), null, bad)
  }
  assert.equal(stagingUrlFrom(undefined, ''), null)
})

test('production configs carry no staging settings', () => {
  for (const path of ['wrangler.toml', 'wrangler-noroutesdeploy.toml']) {
    const { name, vars } = unstable_readConfig({ config: path })
    assert.equal(name, 'beam', path)
    assert.equal(vars.ENVIRONMENT, 'production', path)
    assert.equal(vars.SIGNUP_LIMIT_PER_HOUR, undefined, path)
    const { analytics_engine_datasets } = unstable_readConfig({ config: path })
    assert.deepEqual(analytics_engine_datasets, [{ binding: 'COLLECT_BOTS', dataset: 'beam_collect_bots' }], path)
  }
})

/** Runs the real deploy-staging.sh with wrangler, npm and curl replaced by recorders. */
function runDeployScript(secrets: string[], env: Record<string, string> = {}) {
  const bin = mkdtempSync(join(tmpdir(), 'beam-staging-bin-'))
  const log = join(bin, 'wrangler.log')
  const stub = (name: string, body: string) => writeFileSync(join(bin, name), `#!/usr/bin/env bash\n${body}\n`, { mode: 0o755 })
  stub('npx', `
if [ "$1" = tsx ]; then shift; exec node_modules/.bin/tsx "$@"; fi
[ "$1" = wrangler ] || exit 97
echo "name=$WRANGLER_CI_OVERRIDE_NAME env=$CLOUDFLARE_ENV $*" >> "${log}"
if [ "$2 $3" = "secret list" ]; then echo '${JSON.stringify(secrets.map(name => ({ name })))}'; fi`)
  stub('npm', 'exit 0')
  stub('curl', 'exit 0')
  const result = spawnSync('bash', ['deploy-staging.sh'], {
    encoding: 'utf8',
    env: { ...process.env, BEAM_STAGING_URL: 'https://beam-staging.acct.workers.dev', ...env, PATH: `${bin}:${process.env.PATH}` },
  })
  const calls = existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : []
  return { status: result.status, stderr: result.stderr, calls }
}

test('every wrangler call in the staging deploy targets staging, whatever the shell sets', () => {
  const { status, stderr, calls } = runDeployScript(['BEAM_JWT_SECRET'], { WRANGLER_CI_OVERRIDE_NAME: 'beam', CLOUDFLARE_ENV: 'production' })
  assert.equal(status, 0, stderr)
  assert.equal(calls.length, 4)
  for (const call of calls) {
    assert.match(call, /^name=beam-staging env= wrangler /)
    assert.match(call, /--config wrangler\.staging\.toml/)
  }
  assert.match(calls[3], / deploy /)
})

test('the staging deploy stops before changing anything when a check fails', () => {
  const email = runDeployScript(['BEAM_JWT_SECRET', 'RESEND_API_KEY'])
  assert.notEqual(email.status, 0)
  assert.match(email.stderr, /remove these secrets from staging: RESEND_API_KEY/)
  assert.equal(email.calls.length, 1)

  const wrongAddress = runDeployScript(['BEAM_JWT_SECRET'], { BEAM_STAGING_URL: 'https://beam-privacy.com' })
  assert.notEqual(wrongAddress.status, 0)
  assert.equal(wrongAddress.calls.length, 0)
})
