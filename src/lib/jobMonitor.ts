import { captureException, flush, withIsolationScope, withMonitor } from '@sentry/cloudflare'
import type { Env } from '../types'

/** The only cron trigger; must match `crons` in every production wrangler config (test/self-monitoring.test.ts). */
export const DAILY_CRON = '0 9 * * *'

/**
 * One Sentry cron monitor covers the whole daily run, because every Sentry plan
 * includes one and charges for more. Sentry creates and updates it from this
 * config at the start of each run. What it shows:
 * - "missed": no start by 09:30 UTC, because Cloudflare didn't run the job or
 *   the run couldn't reach Sentry.
 * - "error": a job failed, or was stuck and hit its time limit (see runJobs). A
 *   separate issue names the job.
 * - "timed out": the run started and never reported back, so Cloudflare
 *   probably killed it. Nothing names the job.
 *
 * A second cron trigger would need its own monitor: see DAILY_CRON's history in
 * scheduled.ts.
 */
export const DAILY_MONITOR_SLUG = 'beam-daily-jobs'
const DAILY_MONITOR = {
  schedule: { type: 'crontab' as const, value: DAILY_CRON },
  timezone: 'Etc/UTC',
  checkinMargin: 30, // minutes late before it counts as missed
  maxRuntime: 15, // minutes, the longest Cloudflare allows
  failureIssueThreshold: 1,
  recoveryThreshold: 1,
}

/** Checks in only from production, so a local or test run can't stand in for the real one. */
export async function monitorDailyRun(env: Env, run: () => Promise<void>): Promise<void> {
  if (env.ENVIRONMENT !== 'production') return run()
  return withMonitor(DAILY_MONITOR_SLUG, async () => {
    // In a Worker the SDK holds everything until the handler ends. Send the
    // "started" check-in now: otherwise a killed run looks like a missed one,
    // and "ok" could reach Sentry before the "started" that creates the monitor.
    await flush(1000)
    await run()
  }, DAILY_MONITOR)
}

/** Sends to Sentry without the console and fetch history, which is not checked for customer details. */
export function withoutBreadcrumbs(send: () => void): void {
  withIsolationScope(scope => {
    scope.clearBreadcrumbs()
    send()
  })
}

/**
 * An error safe to send to Sentry: same type and stack, but with quoted text,
 * email addresses and domains removed from the message. JSON.parse, for one,
 * quotes the text it failed on, which can be a customer's data.
 */
export function sanitizeJobError(job: string, err: unknown): Error {
  const message = (err instanceof Error ? err.message : String(err))
    .replace(/\bhttps?:\/\/\S+/gi, '[url]')
    .replace(/(["'`])[\s\S]*\1/g, '[text]')
    .replace(/\S+@\S+/g, '[email]')
    .replace(/\b(?:[a-z0-9-]+\.)+[a-z]{2,}\b/gi, '[domain]')
    .slice(0, 300)
  const safe = new Error(`${job}: ${message}`)
  safe.name = err instanceof Error ? err.name : 'Error'
  const origin = err instanceof Error && err.cause instanceof Error ? err.cause : err
  const frames = origin instanceof Error ? origin.stack?.split('\n').filter(line => /^\s+at /.test(line)) : undefined
  if (frames?.length) safe.stack = `${safe.name}: ${safe.message}\n${frames.join('\n')}`
  return safe
}

export type Job = [name: string, run: () => Promise<unknown>, limitMinutes?: number]

/** All limits together, plus a minute to spare, must stay under Cloudflare's 15 minutes per run. */
const DEFAULT_LIMIT_MINUTES = 2

/** Rejects when `run` takes too long. The job itself can't be cancelled, but the rest of the run goes on. */
async function withTimeLimit(run: () => Promise<unknown>, minutes: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | null = null
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`stopped waiting after ${minutes} minutes`)), minutes * 60_000)
  })
  try {
    await Promise.race([run(), limit])
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Runs the jobs in order, each with a time limit, even if others fail. Each
 * failure is reported on its own, tagged with the job; the first is then
 * rethrown, which fails the check-in.
 */
export async function runJobs(jobs: Job[]): Promise<void> {
  const failures: Error[] = []
  for (const [name, run, limitMinutes = DEFAULT_LIMIT_MINUTES] of jobs) {
    try {
      await withTimeLimit(run, limitMinutes)
    } catch (err) {
      const safe = sanitizeJobError(name, err)
      failures.push(safe)
      console.error(`[scheduled] ${safe.message}`)
      withoutBreadcrumbs(() => captureException(safe, {
        tags: { job: name },
        // Sentry emails about new issues, not repeats. The date makes a job that
        // keeps failing a new issue, and so a new email, each day.
        fingerprint: ['{{ default }}', name, new Date().toISOString().slice(0, 10)],
      }))
    }
  }
  if (failures.length > 0) throw failures[0]
}
