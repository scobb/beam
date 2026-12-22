import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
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
  assert.match(check('name = "beam-staging"', 'name = "beam"'), /Worker name/)
  assert.match(check('crons = []', 'crons = ["0 9 * * *"]'), /crons/)
  assert.match(check('crons = []', ''), /crons/)
  assert.match(check('beam-staging.invalid', 'beam-privacy.com'), /PUBLIC_BASE_URL/)
  assert.match(check('ENVIRONMENT = "staging"', 'ENVIRONMENT = "production"'), /ENVIRONMENT/)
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
