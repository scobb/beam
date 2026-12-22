import { captureMessage } from '@sentry/cloudflare'
import { withoutBreadcrumbs } from './jobMonitor'

/**
 * Raises a Sentry alert when Beam itself stops recording visits. In mid-2026 a
 * CORS mistake lost about half of all pageviews for weeks and nobody noticed.
 *
 * Traffic is low, spiky and partly bots, so single days prove little. The rules
 * compare medians, which a one-day spike or a bot burst can't move. A partial
 * drop has to last weeks, so that a quiet holiday fortnight passes. They were
 * tuned on synthetic traffic (rates in test/collection-health.test.ts) and
 * replayed over Beam's own history.
 *
 * Counts are per 24 hours ending at the time of the run, newest last, so there
 * are no half-finished days.
 */

const WEEK = 7
/** Four weeks, compared with the four weeks before them. */
const MONTH = 28
/** Days needed before anything can be judged. */
const MIN_DAYS = 2 * MONTH
/** How far back to look for when a problem was first noticed; after about 6 weeks the lower level counts as normal. */
const LOOKBACK_DAYS = 42
export const HISTORY_DAYS = LOOKBACK_DAYS + MIN_DAYS

/**
 * Browsers Beam doesn't recognise. Mostly crawlers, and at times most of all
 * pageviews: counting them hides a real loss, and blocking a crawler looks like one.
 */
const UNRECOGNISED = 'Other'

/** Recording stopped: the last 24 hours are under this share of a normal day. */
const STOP_RATIO = 0.1
/** Most visits lost: the median day of the last week is under this share of a normal day. */
const WEEK_LOSS_RATIO = 0.3
/** About half lost: the same over four weeks, so that two quiet weeks are not enough. */
const MONTH_LOSS_RATIO = 0.55
/** One browser gone: its whole last week is under this share of a normal week. */
const BROWSER_LOSS_RATIO = 0.2
/** Browsers with fewer pageviews than this on a normal day are too small to judge. */
const BROWSER_MIN_DAILY = 5
/** A problem that eases for up to this many days is still the same problem. */
const MAX_CALM_DAYS = 3

export function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2
}

/** The `days` days ending with day `i`. */
function daysTo(daily: number[], i: number, days: number): number[] {
  return daily.slice(i - days + 1, i + 1)
}

/** The four weeks before the last four, so a loss doesn't lower its own baseline at once. */
function baselineFor(daily: number[], i: number): number[] {
  return daysTo(daily, i - MONTH, MONTH)
}

export function isTotalLow(daily: number[], i: number): boolean {
  if (i < MIN_DAYS - 1) return false
  const normal = median(baselineFor(daily, i))
  return daily[i]! < STOP_RATIO * normal
    || median(daysTo(daily, i, WEEK)) < WEEK_LOSS_RATIO * normal
    || median(daysTo(daily, i, MONTH)) < MONTH_LOSS_RATIO * normal
}

/**
 * Only a near-complete loss is reported. A browser with 5-40 pageviews a day
 * halves by chance, or when one bot stops, too often for a partial loss to mean
 * anything; a big one shows in the total instead.
 */
export function isBrowserLost(daily: number[], i: number): boolean {
  if (i < MIN_DAYS - 1) return false
  const normal = median(baselineFor(daily, i))
  if (normal < BROWSER_MIN_DAILY) return false
  const week = daysTo(daily, i, WEEK).reduce((a, b) => a + b, 0)
  return week <= BROWSER_LOSS_RATIO * WEEK * normal
}

/** How many days ago the current problem was first noticeable (0: today), or null when there is none today. */
export function problemAge(daily: number[], isLow: (daily: number[], i: number) => boolean): number | null {
  const last = daily.length - 1
  if (!isLow(daily, last)) return null
  let start = last
  for (let i = last - 1; i >= 0 && start - i <= MAX_CALM_DAYS + 1; i--) {
    if (isLow(daily, i)) start = i
  }
  return last - start
}

export interface CollectionProblem {
  /** 'all' or a browser family. */
  scope: string
  noticedDaysAgo: number
  last24h: number
  lastWeekDailyMedian: number
  last4WeeksDailyMedian: number
  normalDailyMedian: number
}

export function findCollectionProblems(total: number[], byBrowser: Map<string, number[]>): CollectionProblem[] {
  const describe = (scope: string, daily: number[], noticedDaysAgo: number): CollectionProblem => ({
    scope,
    noticedDaysAgo,
    last24h: daily[daily.length - 1]!,
    lastWeekDailyMedian: median(daily.slice(-WEEK)),
    last4WeeksDailyMedian: median(daily.slice(-MONTH)),
    normalDailyMedian: median(baselineFor(daily, daily.length - 1)),
  })

  const age = problemAge(total, isTotalLow)
  // When everything is down, every browser is too: one alert is enough.
  if (age !== null) return [describe('all', total, age)]

  const problems: CollectionProblem[] = []
  for (const [browser, daily] of byBrowser) {
    if (browser === UNRECOGNISED) continue
    const lost = problemAge(daily, isBrowserLost)
    if (lost !== null) problems.push(describe(browser, daily, lost))
  }
  return problems
}

interface HealthRow {
  siteId: string
  browser: string | null
  age: number
  count: number
}

/**
 * CROSS JOIN makes SQLite go site by site, so each site reads only its own
 * rows inside the window from idx_pageviews_site_timestamp. There is no index
 * on timestamp alone: without the join this would read the whole table.
 * Deleted sites drop out of the baseline too, so removing one is no "loss".
 */
export const HEALTH_SQL = `
  SELECT p.site_id AS siteId, p.browser AS browser,
    CAST((CAST(?1 AS INTEGER) - CAST(strftime('%s', p.timestamp) AS INTEGER)) / 86400 AS INTEGER) AS age,
    COUNT(*) AS count
  FROM sites s CROSS JOIN pageviews p
  WHERE p.site_id = s.id AND p.timestamp > ?2 AND p.timestamp <= ?3
  GROUP BY 1, 2, 3`

/** Daily job: checks pageviews from recognised browsers across all sites. Sentry gets counts and browser names, never sites. */
export async function checkCollectionHealth(db: D1Database, now: Date): Promise<void> {
  const start = new Date(now.getTime() - HISTORY_DAYS * 86400_000)
  const { results } = await db.prepare(HEALTH_SQL)
    .bind(Math.floor(now.getTime() / 1000), start.toISOString(), now.toISOString())
    .all<HealthRow>()

  const total = new Array<number>(HISTORY_DAYS).fill(0)
  const byBrowser = new Map<string, number[]>()
  const activeSites = total.map(() => new Set<string>())
  for (const row of results ?? []) {
    const day = HISTORY_DAYS - 1 - row.age
    if (day < 0 || day >= HISTORY_DAYS) continue
    const browser = row.browser ?? UNRECOGNISED
    if (browser !== UNRECOGNISED) {
      total[day]! += row.count
      activeSites[day]!.add(row.siteId)
    }
    if (!byBrowser.has(browser)) byBrowser.set(browser, new Array<number>(HISTORY_DAYS).fill(0))
    byBrowser.get(browser)![day]! += row.count
  }

  const sites = activeSites.map(s => s.size)
  const browsers = Object.fromEntries([...byBrowser].map(([browser, daily]) => [browser, {
    lastWeekDailyMedian: median(daily.slice(-WEEK)),
    last4WeeksDailyMedian: median(daily.slice(-MONTH)),
    normalDailyMedian: median(baselineFor(daily, daily.length - 1)),
  }]))

  for (const problem of findCollectionProblems(total, byBrowser)) {
    const noticed = new Date(now.getTime() - problem.noticedDaysAgo * 86400_000).toISOString().slice(0, 10)
    // A new Sentry issue, and so a new email, when a problem is noticed and again
    // for each further week it lasts; the days between add to the same issue.
    const week = String(Math.floor(problem.noticedDaysAgo / WEEK) + 1)
    const what = problem.scope === 'all' ? 'visits' : `${problem.scope} visits`
    withoutBreadcrumbs(() => captureMessage(`Beam is recording far fewer ${what} than normal (first noticed ${noticed}, week ${week})`, {
      level: 'error', // high priority, which is what Sentry emails about
      fingerprint: ['collection-drop', problem.scope, noticed, week],
      tags: { job: 'collection-health', scope: problem.scope },
      extra: {
        ...problem,
        noticed,
        // Sites with a pageview per day: if this fell too, a customer may simply have left.
        activeSitesLastWeek: median(sites.slice(-WEEK)),
        activeSitesNormally: median(baselineFor(sites, sites.length - 1)),
        ...(problem.scope === 'all' ? { browsers: JSON.stringify(browsers) } : {}),
      },
    }))
  }
}
