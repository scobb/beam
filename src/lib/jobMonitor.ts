import { captureException, withIsolationScope, withMonitor } from '@sentry/cloudflare'
import type { Env } from '../types'

/** The only cron trigger; must match `crons` in every production wrangler config (test/self-monitoring.test.ts). */
export const DAILY_CRON = '0 9 * * *'

/**
 * One Sentry cron monitor covers the whole daily run, because every Sentry plan
 * includes one and charges for more. It alerts when the run is missing, late,
 * hangs, or when any job in it fails (runJobs rethrows). Sentry creates and
 * updates it from this config at the start of each run.
 *
 * A second cron trigger would need its own monitor: see DAILY_CRON's history in
 * scheduled.ts.
 */
export const DAILY_MONITOR_SLUG = 'beam-daily-jobs'
const DAILY_MONITOR = {
  schedule: { type: 'crontab' as const, value: DAILY_CRON },
  timezone: 'Etc/UTC',
  checkinMargin: 30, // minutes late before it counts as missed
  maxRuntime: 15, // minutes; Cloudflare stops a cron run at 15
  failureIssueThreshold: 1,
  recoveryThreshold: 1,
}

/** Checks in only from production, so a local or test run can't stand in for the real one. */
export async function monitorDailyRun(env: Env, run: () => Promise<void>): Promise<void> {
  if (env.ENVIRONMENT !== 'production') return run()
  return withMonitor(DAILY_MONITOR_SLUG, run, DAILY_MONITOR)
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

/**
 * Runs every job even if others fail. Each failure is reported on its own,
 * tagged with the job; the first is then rethrown, which fails the check-in.
 */
export async function runJobs(jobs: Array<[name: string, run: () => Promise<unknown>]>): Promise<void> {
  const failures: Error[] = []
  for (const [name, run] of jobs) {
    try {
      await run()
    } catch (err) {
      const safe = sanitizeJobError(name, err)
      failures.push(safe)
      console.error(`[scheduled] ${safe.message}`)
      withoutBreadcrumbs(() => captureException(safe, { tags: { job: name } }))
    }
  }
  if (failures.length > 0) throw failures[0]
}
