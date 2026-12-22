// Keeps one GitHub issue open while main's CI is failing, so a failed deploy
// cannot go unnoticed. A failed run opens the issue or comments on it; the next
// fully successful run closes it. Run by CI as the last job on main.
//
// The repo is public: write only job names, step names and links here, never
// logs or error text.

import { pathToFileURL } from 'node:url'

export const TITLE = 'CI is failing on main: check whether production was deployed'
const BOT = 'github-actions[bot]'
const ATTEMPTS = 4

export interface Run {
  api: string
  server: string
  repo: string
  owner: string
  token: string
  runId: string
  runNumber: number
  sha: string
  /** The `needs` context: every earlier job and its result. */
  needs: Record<string, { result: string }>
}

interface Job { name: string; conclusion: string | null; steps?: { name: string; conclusion: string | null }[] }
interface Issue { number: number; title: string; body: string | null; user: { login: string }; pull_request?: unknown }

/** The newest failed run recorded in an issue this script wrote. */
function failedRunOf(issue: Issue): number {
  return Number(/<!-- failed-run:(\d+) -->/.exec(issue.body ?? '')?.[1] ?? 0)
}

export async function reportMainRun(run: Run, fetchFn: typeof fetch = fetch, retryMs = 2000): Promise<string> {
  async function github<T>(method: string, path: string, body?: unknown): Promise<T> {
    // Retried because one bad response must not lose the alert. A retried write
    // can leave a duplicate if the first one got through, which is harmless.
    for (let attempt = 1; ; attempt++) {
      const res = await fetchFn(`${run.api}/repos/${run.repo}${path}`, {
        method,
        headers: { Authorization: `Bearer ${run.token}`, Accept: 'application/vnd.github+json' },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(15_000),
      }).catch(() => null)
      if (res?.ok) return await res.json() as T
      const retryable = !res || res.status >= 500 || res.status === 429
      if (!retryable || attempt === ATTEMPTS) throw new Error(`${method} ${path}: ${res ? `HTTP ${res.status}` : 'no response'}`)
      await new Promise(resolve => setTimeout(resolve, attempt * retryMs))
    }
  }

  // Anyone can open an issue with this title, so trust only the bot's own.
  const open = (await github<Issue[]>('GET', `/issues?state=open&per_page=100&creator=${encodeURIComponent(BOT)}`))
    .filter(issue => issue.title === TITLE && issue.user.login === BOT && !issue.pull_request)
  const runLink = `[run ${run.runNumber}](${run.server}/${run.repo}/actions/runs/${run.runId})`

  // A cancelled or skipped job did not deploy either, so only success counts.
  const notOk = Object.entries(run.needs).filter(([, job]) => job.result !== 'success')
  if (notOk.length === 0) {
    let closed = 0
    for (const issue of open) {
      // Runs can overlap: an older run finishing late must not hide a newer failure.
      if (failedRunOf(issue) > run.runNumber) continue
      await github('POST', `/issues/${issue.number}/comments`, { body: `Fixed: every job passed in ${runLink}, including the deploy.` })
      await github('PATCH', `/issues/${issue.number}`, { state: 'closed', state_reason: 'completed' })
      closed++
    }
    return `main is healthy; closed ${closed} issue(s)`
  }

  // Extra detail only: if this lookup fails, still report.
  const jobs = await github<{ jobs: Job[] }>('GET', `/actions/runs/${run.runId}/jobs?per_page=100`)
    .then(res => res.jobs, () => [] as Job[])
  // wrangler uploads the new version before it finishes, so a Deploy step that
  // started and then failed may still have changed production.
  const deployStep = jobs.flatMap(job => job.steps ?? []).find(step => step.name === 'Deploy')
  const notDeployed = jobs.length > 0 && (!deployStep || deployStep.conclusion === 'skipped')

  // Out of date if a newer run has passed, but only when this run certainly did
  // not deploy: otherwise it may have put older code live after that run. If
  // either lookup fails, report.
  const newestPass = await github<{ workflow_runs: { run_number: number }[] }>('GET',
    '/actions/workflows/ci.yml/runs?branch=main&event=push&status=success&per_page=10')
    .then(res => Math.max(0, ...res.workflow_runs.map(r => r.run_number)), () => 0)
  if (notDeployed && newestPass > run.runNumber) return `not reported: run ${newestPass} is newer and passed`

  const failed = jobs.flatMap(job => {
    if (!job.conclusion || job.conclusion === 'success' || job.conclusion === 'skipped') return []
    const step = job.steps?.find(s => s.conclusion === 'failure' || s.conclusion === 'cancelled')
    return [`- **${job.name}**: ${job.conclusion}${step ? ` at step "${step.name}"` : ''}`]
  })
  const status = deployStep?.conclusion === 'success'
    ? 'This commit **was deployed**, but something after the deploy failed.'
    : notDeployed
      ? 'This commit **was not deployed**.'
      : 'This commit **may have been deployed**. Check which version is live in the Cloudflare dashboard.'
  const report = [
    `CI failed on main for ${run.sha} in ${runLink}.`, status,
    (failed.length > 0 ? failed : notOk.map(([id, job]) => `- **${id}**: ${job.result}`)).join('\n'),
  ].join('\n\n')
  const body = `${report}\n\nLater failures are added as comments. This issue closes itself when a run on main passes.\n\n<!-- failed-run:${run.runNumber} -->`

  const issue = open[0]
  if (!issue) {
    const created = await github<Issue>('POST', '/issues', { title: TITLE, body, assignees: [run.owner] })
    return `opened issue #${created.number}`
  }
  // The comment is what notifies people. The body shows the newest failed run,
  // so an older run finishing late must not replace it.
  await github('POST', `/issues/${issue.number}/comments`, { body: report })
  if (run.runNumber >= failedRunOf(issue)) await github('PATCH', `/issues/${issue.number}`, { body })
  return `updated issue #${issue.number}`
}

export function runFromEnv(env: NodeJS.ProcessEnv = process.env): Run {
  const get = (name: string): string => {
    const value = env[name]
    if (!value) throw new Error(`${name} is not set`)
    return value
  }
  return {
    api: get('GITHUB_API_URL'), server: get('GITHUB_SERVER_URL'), repo: get('GITHUB_REPOSITORY'),
    owner: get('GITHUB_REPOSITORY_OWNER'), token: get('GITHUB_TOKEN'), runId: get('GITHUB_RUN_ID'),
    runNumber: Number(get('GITHUB_RUN_NUMBER')), sha: get('GITHUB_SHA'), needs: JSON.parse(get('NEEDS')),
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  // An error rejects and fails the job. No top-level await: the tests load this as CommonJS.
  void reportMainRun(runFromEnv()).then(result => console.log(result))
}
