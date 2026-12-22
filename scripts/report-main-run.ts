// Keeps one GitHub issue open while main's CI is failing, so a failed deploy
// cannot go unnoticed. A failed run opens the issue or comments on it; the next
// fully successful run closes it. Run by CI as the last job on main.
//
// The repo is public: write only job names, step names and links here, never
// logs or error text.

import { pathToFileURL } from 'node:url'

export const TITLE = 'CI is failing on main: check whether production was deployed'
const BOT = 'github-actions[bot]'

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

export async function reportMainRun(run: Run, fetchFn: typeof fetch = fetch): Promise<string> {
  async function github<T>(method: string, path: string, body?: unknown): Promise<T> {
    const res = await fetchFn(`${run.api}/repos/${run.repo}${path}`, {
      method,
      headers: { Authorization: `Bearer ${run.token}`, Accept: 'application/vnd.github+json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    })
    if (!res.ok) throw new Error(`${method} ${path}: HTTP ${res.status}`)
    return await res.json() as T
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
      const failedRun = Number(/<!-- failed-run:(\d+) -->/.exec(issue.body ?? '')?.[1] ?? 0)
      if (failedRun > run.runNumber) continue
      await github('POST', `/issues/${issue.number}/comments`, { body: `Fixed: every job passed in ${runLink}, including the deploy.` })
      await github('PATCH', `/issues/${issue.number}`, { state: 'closed', state_reason: 'completed' })
      closed++
    }
    return `main is healthy; closed ${closed} issue(s)`
  }

  // Extra detail only: if this lookup fails, still report.
  const jobs = await github<{ jobs: Job[] }>('GET', `/actions/runs/${run.runId}/jobs?per_page=100`)
    .then(res => res.jobs, () => [] as Job[])
  const failed = jobs.flatMap(job => {
    if (!job.conclusion || job.conclusion === 'success' || job.conclusion === 'skipped') return []
    const step = job.steps?.find(s => s.conclusion === 'failure' || s.conclusion === 'cancelled')
    return [`- **${job.name}**: ${job.conclusion}${step ? ` at step "${step.name}"` : ''}`]
  })
  const deployed = jobs.some(job => job.steps?.some(s => s.name === 'Deploy' && s.conclusion === 'success'))
  const status = deployed
    ? 'This commit **was deployed**, but something after the deploy failed.'
    : jobs.length > 0
      ? 'This commit **was not deployed**. Production is still running an earlier version.'
      : 'Check the run to see whether this commit was deployed.'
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
  // The body shows the latest failure; the comment is what notifies people.
  await github('POST', `/issues/${issue.number}/comments`, { body: report })
  await github('PATCH', `/issues/${issue.number}`, { body })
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
