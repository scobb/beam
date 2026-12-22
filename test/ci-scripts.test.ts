import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { reportMainRun, TITLE, type Run } from '../scripts/report-main-run'

// ── scripts/check-migrations.ts ─────────────────────────────────────────────

const LOCAL = readdirSync('migrations').filter(name => name.endsWith('.sql'))
// Recorded in production but absent here, with numbers main also uses.
const EXTRA = ['0017_not_in_this_checkout.sql', '0018_not_in_this_checkout.sql']

/** Runs the real script against a stand-in for the Cloudflare API. */
async function checkMigrations(replies: { status: number; body: unknown }[]) {
  const requests: { url: string; sql: string }[] = []
  const server = createServer((req, res) => {
    let data = ''
    req.on('data', chunk => { data += chunk })
    req.on('end', () => {
      const reply = replies[Math.min(requests.length, replies.length - 1)]!
      requests.push({ url: req.url ?? '', sql: JSON.parse(data).sql })
      res.writeHead(reply.status, { 'Content-Type': 'application/json' }).end(JSON.stringify(reply.body))
    })
  })
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done))
  const child = spawn('npx', ['tsx', 'scripts/check-migrations.ts'], {
    env: {
      ...process.env, CLOUDFLARE_API_TOKEN: 'test-token', CLOUDFLARE_ACCOUNT_ID: 'test-account',
      CLOUDFLARE_API_BASE_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    },
  })
  let output = ''
  child.stdout.on('data', chunk => { output += chunk })
  child.stderr.on('data', chunk => { output += chunk })
  const code = await new Promise(done => child.on('close', done))
  server.close()
  return { code, output, requests }
}

const applied = (names: string[]) => ({
  status: 200, body: { success: true, errors: [], result: [{ success: true, results: names.map(name => ({ name })) }] },
})

test('migration check passes when all are applied, ignoring extra ones in production', async () => {
  const { code, output, requests } = await checkMigrations([applied([...LOCAL, ...EXTRA])])
  assert.equal(code, 0, output)
  assert.deepEqual(requests, [{
    url: '/accounts/test-account/d1/database/62c68903-0c63-447d-9236-c1221c1aa575/query',
    sql: 'SELECT name FROM d1_migrations',
  }])
})

test('migration check names a pending migration even when production has another with its number', async () => {
  const missing = '0018_add_visitor_id.sql'
  const { code, output } = await checkMigrations([applied([...LOCAL.filter(n => n !== missing), ...EXTRA])])
  assert.equal(code, 1, output)
  assert.match(output, /^::error title=Deploy stopped: migrations not applied to production::/m)
  assert.ok(output.includes(missing))
  assert.ok(!output.includes('0019_'))
})

test('migration check tells a refused token apart from pending migrations', async () => {
  for (const status of [401, 403]) {
    const { code, output, requests } = await checkMigrations([
      { status, body: { success: false, result: null, errors: [{ code: 10000, message: 'Authentication error' }] } },
    ])
    assert.equal(code, 2, output)
    assert.match(output, /token needs D1 Read::.*Account > D1 > Read/)
    assert.equal(requests.length, 1)
  }
})

test('migration check retries API errors, then stops without printing their text', async () => {
  const broken = { status: 500, body: { success: false, errors: [{ code: 7500, message: 'private detail' }] } }
  const recovered = await checkMigrations([broken, applied(LOCAL)])
  assert.equal(recovered.code, 0, recovered.output)

  const failed = await checkMigrations([broken])
  assert.equal(failed.code, 2)
  assert.match(failed.output, /Cloudflare API error::.*HTTP 500, error code 7500/)
  assert.ok(!failed.output.includes('private detail'))
})

// ── scripts/warn-new-migrations.sh ──────────────────────────────────────────

test('new migrations in a pull request get a warning; edits and other files do not', () => {
  const dir = mkdtempSync(join(tmpdir(), 'beam-warn-'))
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd: dir })
  const warn = () => execFileSync('bash', [resolve('scripts/warn-new-migrations.sh'), 'HEAD^1'], {
    cwd: dir, encoding: 'utf8', env: { ...process.env, GITHUB_STEP_SUMMARY: join(dir, 'summary.md') },
  })
  git('init', '-q')
  mkdirSync(join(dir, 'migrations'))
  writeFileSync(join(dir, 'migrations/0001_a.sql'), 'SELECT 1;')
  git('add', '.'); git('commit', '-qm', 'base')

  writeFileSync(join(dir, 'migrations/0001_a.sql'), 'SELECT 2;')
  writeFileSync(join(dir, 'other.sql'), 'SELECT 1;')
  git('add', '.'); git('commit', '-qm', 'no new migration')
  assert.equal(warn(), 'No new migrations.\n')

  writeFileSync(join(dir, 'migrations/0002_b.sql'), 'SELECT 1;')
  git('add', '.'); git('commit', '-qm', 'new migration')
  assert.match(warn(), /^::warning file=migrations\/0002_b\.sql,/)
  assert.match(readFileSync(join(dir, 'summary.md'), 'utf8'), /0002_b\.sql/)
})

// ── scripts/report-main-run.ts ──────────────────────────────────────────────

interface FakeIssue { number: number; title: string; body: string; state: string; user: { login: string }; comments: string[] }

/** An in-memory GitHub, so consecutive runs see each other's issues. */
function fakeGitHub(jobs: unknown[] | null) {
  const issues: FakeIssue[] = []
  const fetchFn = (async (input: string, init: RequestInit) => {
    const path = new URL(input).pathname.replace('/repos/o/r', '')
    const body = init.body ? JSON.parse(String(init.body)) : {}
    const issue = issues.find(i => path.startsWith(`/issues/${i.number}`))
    if (path.startsWith('/actions/')) return jobs ? Response.json({ jobs }) : new Response('', { status: 500 })
    if (init.method === 'GET') return Response.json(issues.filter(i => i.state === 'open'))
    if (issue && path.endsWith('/comments')) { issue.comments.push(body.body); return Response.json({}) }
    if (issue) return Response.json(Object.assign(issue, body))
    issues.push({ number: issues.length + 1, state: 'open', user: { login: 'github-actions[bot]' }, comments: [], ...body })
    return Response.json(issues.at(-1))
  }) as unknown as typeof fetch
  return { issues, fetchFn }
}

const run = (runNumber: number, deploy = 'success'): Run => ({
  api: 'https://api.test', server: 'https://github.test', repo: 'o/r', owner: 'o', token: 't',
  runId: `9${runNumber}`, runNumber, sha: 'abc123',
  needs: { check: { result: 'success' }, deploy: { result: deploy }, 'smoke-prod': { result: deploy === 'success' ? 'success' : 'skipped' } },
})
const deployJob = (deployStep: string, lastStep: string) => [{
  name: 'Deploy to Cloudflare Workers', conclusion: 'failure',
  steps: [{ name: 'Deploy', conclusion: deployStep }, { name: 'Upload source maps to Sentry', conclusion: lastStep }],
}]

test('repeated failures on main share one issue, and the next good run closes it', async () => {
  const { issues, fetchFn } = fakeGitHub(deployJob('failure', 'skipped'))
  await reportMainRun(run(1), fetchFn)
  assert.equal(issues.length, 0)

  await reportMainRun(run(2, 'failure'), fetchFn)
  await reportMainRun(run(3, 'failure'), fetchFn)
  assert.equal(issues.length, 1)
  assert.equal(issues[0]!.title, TITLE)
  assert.equal(issues[0]!.comments.length, 1)
  assert.match(issues[0]!.body, /was not deployed[^]*failure at step "Deploy"/)

  // Run 1 finishing late must not hide run 3's failure.
  await reportMainRun(run(1), fetchFn)
  assert.equal(issues[0]!.state, 'open')

  await reportMainRun(run(4), fetchFn)
  assert.equal(issues[0]!.state, 'closed')

  await reportMainRun(run(5, 'cancelled'), fetchFn)
  assert.equal(issues.length, 2)
})

test('the issue says so when the failure came after the deploy', async () => {
  const { issues, fetchFn } = fakeGitHub(deployJob('success', 'failure'))
  await reportMainRun(run(1, 'failure'), fetchFn)
  assert.match(issues[0]!.body, /\*\*was deployed\*\*/)
})

test('a failure is still reported when job details are unavailable', async () => {
  const { issues, fetchFn } = fakeGitHub(null)
  await reportMainRun(run(1, 'failure'), fetchFn)
  assert.match(issues[0]!.body, /\*\*deploy\*\*: failure/)
})

test('an issue opened by someone else with the same title is left alone', async () => {
  const { issues, fetchFn } = fakeGitHub([])
  issues.push({ number: 1, title: TITLE, body: '', state: 'open', user: { login: 'stranger' }, comments: [] })
  await reportMainRun(run(1), fetchFn)
  assert.equal(issues[0]!.state, 'open')
  await reportMainRun(run(2, 'failure'), fetchFn)
  assert.equal(issues.length, 2)
  assert.equal(issues[0]!.comments.length, 0)
})

test('the step the report looks for exists in the workflow', () => {
  assert.match(readFileSync('.github/workflows/ci.yml', 'utf8'), /^ {6}- name: Deploy$/m)
})
