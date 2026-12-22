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
async function checkMigrations(replies: { status: number; body: unknown }[], env: Record<string, string> = {}) {
  const requests: { url: string; sql: string }[] = []
  const server = createServer((req, res) => {
    let data = ''
    req.on('data', chunk => { data += chunk })
    req.on('end', () => {
      const reply = replies[Math.min(requests.length, replies.length - 1)]!
      requests.push({ url: req.url ?? '', sql: JSON.parse(data).sql })
      res.writeHead(reply.status, { 'Content-Type': 'application/json' }).end(typeof reply.body === 'string' ? reply.body : JSON.stringify(reply.body))
    })
  })
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done))
  const child = spawn('npx', ['tsx', 'scripts/check-migrations.ts'], {
    env: {
      ...process.env, CLOUDFLARE_API_TOKEN: 'test-token', CLOUDFLARE_ACCOUNT_ID: 'test-account',
      CLOUDFLARE_API_BASE_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      ...env,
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

test('migration check stops the deploy on every reply it cannot trust', async () => {
  const ok = applied(LOCAL)
  const [unsuccessful, malformed, htmlThenOk] = await Promise.all([
    // Complete rows, but the API says the query failed.
    checkMigrations([{ status: 200, body: { ...ok.body, success: false } }]),
    // Throws somewhere unplanned: must still not exit 0.
    checkMigrations([{ status: 200, body: { success: true, result: [{ results: [null] }] } }]),
    checkMigrations([{ status: 200, body: '<html>' }, ok]),
  ])
  assert.equal(unsuccessful.code, 2, unsuccessful.output)
  assert.equal(malformed.code, 2, malformed.output)
  assert.match(malformed.output, /unexpected error/)
  assert.equal(htmlThenOk.code, 0, htmlThenOk.output)
  assert.equal(htmlThenOk.requests.length, 2)
})

test('migration check stops the deploy when a secret is missing', async () => {
  for (const name of ['CLOUDFLARE_API_TOKEN', 'CLOUDFLARE_ACCOUNT_ID']) {
    const { code, output, requests } = await checkMigrations([applied(LOCAL)], { [name]: '' })
    assert.equal(code, 2, output)
    assert.match(output, /secret missing/)
    assert.equal(requests.length, 0)
  }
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
function fakeGitHub(jobs: unknown[] | null, passedRuns: number[] = []) {
  const issues: FakeIssue[] = []
  const fetchFn = (async (input: string, init: RequestInit) => {
    const path = new URL(input).pathname.replace('/repos/o/r', '')
    const body = init.body ? JSON.parse(String(init.body)) : {}
    const issue = issues.find(i => path.startsWith(`/issues/${i.number}`))
    if (path.startsWith('/actions/workflows/')) {
      return jobs ? Response.json({ workflow_runs: passedRuns.map(run_number => ({ run_number })) }) : new Response('', { status: 500 })
    }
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
  const { issues, fetchFn } = fakeGitHub(deployJob('skipped', 'skipped'))
  await reportMainRun(run(1), fetchFn, 0)
  assert.equal(issues.length, 0)

  await reportMainRun(run(2, 'failure'), fetchFn, 0)
  await reportMainRun(run(3, 'failure'), fetchFn, 0)
  assert.equal(issues.length, 1)
  assert.equal(issues[0]!.title, TITLE)
  assert.equal(issues[0]!.comments.length, 1)
  assert.match(issues[0]!.body, /was not deployed/)

  // Run 2 failing again late comments, but run 3 stays the one on record.
  await reportMainRun(run(2, 'failure'), fetchFn, 0)
  assert.equal(issues[0]!.comments.length, 2)
  assert.match(issues[0]!.body, /<!-- failed-run:3 -->/)

  // Run 1 finishing late must not hide run 3's failure.
  await reportMainRun(run(1), fetchFn, 0)
  assert.equal(issues[0]!.state, 'open')

  await reportMainRun(run(4), fetchFn, 0)
  assert.equal(issues[0]!.state, 'closed')

  await reportMainRun(run(5, 'cancelled'), fetchFn, 0)
  assert.equal(issues.length, 2)
})

test('the issue says so when the failure came after the deploy', async () => {
  const { issues, fetchFn } = fakeGitHub(deployJob('success', 'failure'))
  await reportMainRun(run(1, 'failure'), fetchFn, 0)
  assert.match(issues[0]!.body, /\*\*was deployed\*\*/)
})

test('the issue claims "not deployed" only when the Deploy step never started', async () => {
  const status = async (jobs: unknown[]) => {
    const { issues, fetchFn } = fakeGitHub(jobs)
    await reportMainRun(run(1, 'failure'), fetchFn, 0)
    return /\*\*(was deployed|was not deployed|may have been deployed)\*\*/.exec(issues[0]!.body)?.[1]
  }
  assert.equal(await status(deployJob('failure', 'skipped')), 'may have been deployed')
  assert.equal(await status(deployJob('cancelled', 'skipped')), 'may have been deployed')
  assert.equal(await status(deployJob('skipped', 'skipped')), 'was not deployed')
  assert.equal(await status([{ name: 'Typecheck & Test', conclusion: 'failure', steps: [] }]), 'was not deployed')
})

test('a failure older than the newest passing run is dropped only if it never deployed', async () => {
  const report = async (runNumber: number, jobs: unknown[]) => {
    const { issues, fetchFn } = fakeGitHub(jobs, [4, 6])
    await reportMainRun(run(runNumber, 'failure'), fetchFn, 0)
    return issues.length
  }
  assert.equal(await report(5, deployJob('skipped', 'skipped')), 0)
  assert.equal(await report(7, deployJob('skipped', 'skipped')), 1)
  // Older, but its code may be what is live now.
  assert.equal(await report(5, deployJob('success', 'failure')), 1)
  assert.equal(await report(5, deployJob('failure', 'skipped')), 1)
  // The jobs lookup worked but told us nothing.
  assert.equal(await report(5, []), 1)
})

test('GitHub errors are retried, so one bad response does not lose the alert', async () => {
  const { issues, fetchFn } = fakeGitHub(deployJob('failure', 'skipped'))
  // Every request fails twice first: once with a 502, once with no response.
  const seen = new Map<string, number>()
  const flaky = (async (input: string, init: RequestInit) => {
    const key = `${init.method} ${input}`
    const count = (seen.get(key) ?? 0) + 1
    seen.set(key, count)
    if (count === 1) return new Response('', { status: 502 })
    if (count === 2) throw new TypeError('fetch failed')
    return fetchFn(input, init)
  }) as unknown as typeof fetch
  await reportMainRun(run(1, 'failure'), flaky, 0)
  assert.equal(issues.length, 1)
  assert.match(issues[0]!.body, /may have been deployed/)

  let calls = 0
  const down = (async () => { calls++; return new Response('', { status: 502 }) }) as unknown as typeof fetch
  await assert.rejects(reportMainRun(run(2, 'failure'), down, 0), /HTTP 502/)
  assert.equal(calls, 4)
})

test('a failure is still reported when job details are unavailable', async () => {
  const { issues, fetchFn } = fakeGitHub(null)
  await reportMainRun(run(1, 'failure'), fetchFn, 0)
  assert.match(issues[0]!.body, /\*\*deploy\*\*: failure/)
})

test('an issue opened by someone else with the same title is left alone', async () => {
  const { issues, fetchFn } = fakeGitHub([])
  issues.push({ number: 1, title: TITLE, body: '', state: 'open', user: { login: 'stranger' }, comments: [] })
  await reportMainRun(run(1), fetchFn, 0)
  assert.equal(issues[0]!.state, 'open')
  await reportMainRun(run(2, 'failure'), fetchFn, 0)
  assert.equal(issues.length, 2)
  assert.equal(issues[0]!.comments.length, 0)
})

// ── .github/workflows/ci.yml ────────────────────────────────────────────────
// Edits that would quietly switch off the check or the alert.

/** The lines of one job, without comments. */
function job(id: string): string {
  const workflow = readFileSync('.github/workflows/ci.yml', 'utf8').replace(/^ *#.*\n/gm, '')
  const text = new RegExp(`^  ${id}:\\n((?: {4}.*\\n|\\n)+)`, 'm').exec(workflow)?.[1]
  assert.ok(text, `no job ${id}`)
  return text
}

test('the deploy job cannot reach Deploy without passing the migration check', () => {
  const deploy = job('deploy')
  const steps = deploy.split(/^ {6}- /m).slice(1)
  const check = steps.findIndex(step => /^ {8}run: npx tsx scripts\/check-migrations\.ts$/m.test(step))
  const publish = steps.findIndex(step => step.startsWith('name: Deploy\n'))
  assert.ok(check >= 0 && publish > check)
  assert.equal(steps.findIndex(step => step.includes('wrangler deploy')), publish)
  assert.doesNotMatch(deploy, /continue-on-error/)
  // An `if:` could skip the check, or run Deploy after the check failed.
  assert.doesNotMatch(steps[check]!, /^(?: {8})?if:/m)
  assert.doesNotMatch(steps[publish]!, /^(?: {8})?if:/m)
})

test('main failures are always reported', () => {
  const report = job('report-main')
  assert.match(report, /^ {4}if: always\(\) && github\.ref == 'refs\/heads\/main' && github\.event_name == 'push'$/m)
  assert.match(report, /^ {4}needs: \[check, deploy, smoke-prod\]$/m)
  assert.match(report, /^ {6}issues: write$/m)
  assert.match(report, /^ {8}run: node scripts\/report-main-run\.ts$/m)
  assert.doesNotMatch(report, /continue-on-error/)
})
