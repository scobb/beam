import test from 'node:test'
import assert from 'node:assert/strict'
import { createSqliteD1 } from './helpers/sqliteD1'
import { findCollectionProblems, HEALTH_SQL, HISTORY_DAYS, isBrowserLost, isTotalLow, problemAge } from '../src/lib/collectionHealth'

/**
 * Synthetic low-volume traffic with quieter weekends, day-to-day swings and bot
 * bursts. The asserted rates are the reason for the thresholds in
 * lib/collectionHealth.ts; print them all with PRINT_RATES=1.
 */
const MIX = { Chrome: 0.55, Safari: 0.22, Edge: 0.08, Firefox: 0.06, Other: 0.09 }
type Browser = keyof typeof MIX
interface Shape { swing: number; weekend: number; burstChance: number }
const CALM: Shape = { swing: 0.25, weekend: 0.7, burstChance: 0.05 }
const SPIKY: Shape = { swing: 0.4, weekend: 0.6, burstChance: 0.1 }

function random(seed: number): () => number {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/** Pageviews per day; `kept` is the share of a browser's pageviews recorded on a day. */
function traffic(days: number, seed: number, shape: Shape, kept: (browser: Browser, day: number) => number = () => 1) {
  const rand = random(seed)
  const normal = () => Math.sqrt(-2 * Math.log(1 - rand())) * Math.cos(2 * Math.PI * rand())
  const around = (mean: number) => Math.max(0, Math.round(mean + Math.sqrt(mean) * normal()))
  const total: number[] = []
  const byBrowser = new Map<string, number[]>(Object.keys(MIX).map(b => [b, []]))
  for (let day = 0; day < days; day++) {
    const mean = 200 * (day % 7 > 4 ? shape.weekend : 1) * Math.exp(shape.swing * normal() - shape.swing ** 2 / 2)
    const burst = rand() < shape.burstChance ? 50 + rand() * 350 : 0
    let sum = 0
    for (const browser of Object.keys(MIX) as Browser[]) {
      const sent = around(mean * MIX[browser] * Math.exp(0.2 * normal())) + (browser === 'Chrome' ? around(burst) : 0)
      const recorded = Math.round(sent * kept(browser, day))
      byBrowser.get(browser)!.push(recorded)
      if (browser !== 'Other') sum += recorded // as the daily job counts
    }
    total.push(sum)
  }
  return { total, byBrowser }
}

const RUNS = 200
const HISTORY = 55 // days before the first that can be judged
const START = 56

/** Separate false alarms per year of normal traffic. */
function falseAlarmsPerYear(shape: Shape, pick: (t: ReturnType<typeof traffic>) => number[], isLow: typeof isTotalLow): number {
  let alarms = 0
  for (let seed = 1; seed <= RUNS; seed++) {
    const daily = pick(traffic(365 + HISTORY, seed, shape))
    let last = -99
    for (let i = HISTORY; i < daily.length; i++) {
      if (!isLow(daily, i)) continue
      if (i - last > 4) alarms++
      last = i
    }
  }
  return alarms / RUNS
}

/** Share of simulated losses noticed within `days` days, starting on each weekday in turn. */
function caughtWithin(days: number, shape: Shape, kept: (b: Browser) => number, pick: (t: ReturnType<typeof traffic>) => number[], isLow: typeof isTotalLow): number {
  let caught = 0
  for (let run = 0; run < RUNS; run++) {
    const start = START + run % 7
    const daily = pick(traffic(start + days, 9000 + run, shape, (b, day) => day < start ? 1 : kept(b)))
    for (let i = start; i < start + days; i++) if (isLow(daily, i)) { caught++; break }
  }
  return caught / RUNS
}

const all = (t: ReturnType<typeof traffic>) => t.total
const only = (browser: Browser) => (t: ReturnType<typeof traffic>) => t.byBrowser.get(browser)!
const report = (label: string, value: number) => { if (process.env.PRINT_RATES) console.log(`${label}: ${value}`); return value }

test('normal spiky traffic hardly ever raises a false alarm', () => {
  assert.ok(report('false alarms a year, calm', falseAlarmsPerYear(CALM, all, isTotalLow)) <= 0.02)
  assert.ok(report('false alarms a year, spiky', falseAlarmsPerYear(SPIKY, all, isTotalLow)) <= 0.1)
  for (const browser of ['Chrome', 'Safari', 'Edge', 'Firefox'] as const) {
    assert.ok(report(`false alarms a year, ${browser} spiky`, falseAlarmsPerYear(SPIKY, only(browser), isBrowserLost)) <= 0.02)
  }
})

test('a full stop is caught by the first run after a whole day of it; partial losses take weeks', () => {
  for (const [name, shape] of [['calm', CALM], ['spiky', SPIKY]] as const) {
    const caught = (days: number, lost: number) =>
      report(`${lost * 100}% lost in ${days} days, ${name}`, caughtWithin(days, shape, () => 1 - lost, all, isTotalLow))
    assert.equal(caught(1, 1), 1)
    caught(7, 0.75)
    assert.ok(caught(14, 0.75) >= 0.97)
    caught(14, 0.6)
    assert.ok(caught(21, 0.6) >= 0.85)
    caught(21, 0.5)
    assert.ok(caught(28, 0.5) >= 0.7)
    caught(42, 0.5)
  }
})

test('two quiet holiday weeks at 55% of normal rarely raise an alert', () => {
  for (const [name, shape, most] of [['calm', CALM, 0.05], ['spiky', SPIKY, 0.2]] as const) {
    let alarms = 0
    for (let run = 0; run < RUNS; run++) {
      const start = START + run % 7
      const daily = traffic(start + 42, 5000 + run, shape, (_, day) => day >= start && day < start + 14 ? 0.55 : 1).total
      for (let i = start; i < daily.length; i++) if (isTotalLow(daily, i)) { alarms++; break }
    }
    assert.ok(report(`holiday false alarms, ${name}`, alarms / RUNS) <= most)
  }
})

test('a stop is caught again soon after an earlier one', () => {
  const daily = Array.from({ length: 80 }, () => 200)
  daily[40] = 0
  daily[79] = 0
  assert.equal(isTotalLow(daily, 78), false)
  assert.equal(isTotalLow(daily, 79), true)
})

test('one browser disappearing is caught in a week; half of one is not judged', () => {
  const lose = (lost: Browser, share: number) => (b: Browser) => b === lost ? 1 - share : 1
  for (const browser of ['Chrome', 'Safari', 'Edge', 'Firefox'] as const) {
    report(`${browser} gone in 7 days, spiky`, caughtWithin(7, SPIKY, lose(browser, 1), only(browser), isBrowserLost))
  }
  assert.ok(caughtWithin(7, SPIKY, lose('Safari', 1), only('Safari'), isBrowserLost) >= 0.99)
  // The big one shows in the total long before then; a small one is noise.
  assert.equal(report('Safari halved in 28 days, spiky', caughtWithin(28, SPIKY, lose('Safari', 0.5), only('Safari'), isBrowserLost)), 0)
})

test('a bot burst that ends is not a drop', () => {
  const daily = Array.from({ length: 90 }, () => 200)
  daily.fill(1200, 60, 70) // ten days of bots, then back to normal
  for (let i = HISTORY; i < daily.length; i++) assert.equal(isTotalLow(daily, i), false, `day ${i}`)
})

test('a problem keeps one start date while it lasts, through short recoveries', () => {
  const daily = Array.from({ length: HISTORY_DAYS + 40 }, (_, day) => day >= HISTORY_DAYS ? 0 : 200)
  daily[HISTORY_DAYS + 3] = 200
  for (let age = 0; age < 28; age++) {
    if (age === 3) continue
    const window = daily.slice(age + 1, age + 1 + HISTORY_DAYS)
    assert.equal(problemAge(window, isTotalLow), age, `day ${age}`)
  }
})

test('when everything is down there is one alert, not one per browser', () => {
  const gone = (normal: number) => Array.from({ length: HISTORY_DAYS }, (_, i) => i < HISTORY_DAYS - 8 ? normal : 0)
  const steady = Array.from({ length: HISTORY_DAYS }, () => 100)
  const browsers = new Map([['Chrome', gone(80)], ['Safari', gone(40)], ['Other', gone(50)]])
  assert.deepEqual(findCollectionProblems(gone(120), browsers).map(p => p.scope), ['all'])
  assert.deepEqual(findCollectionProblems(steady, new Map([['Safari', gone(20)], ['Other', gone(20)], ['Edge', gone(3)]])).map(p => p.scope), ['Safari'])
})

test('no history, or a new install, raises nothing', () => {
  const zeros = new Array<number>(HISTORY_DAYS).fill(0)
  assert.deepEqual(findCollectionProblems(zeros, new Map()), [])
})

test('the query reads only rows inside its time window, through the index', () => {
  const { db } = createSqliteD1()
  const plan = (db.prepare(`EXPLAIN QUERY PLAN ${HEALTH_SQL}`).all(0, '2026-10-01', '2026-12-17') as Array<{ detail: string }>).map(r => r.detail).join('\n')
  assert.match(plan, /SEARCH p USING INDEX idx_pageviews_site_timestamp \(site_id=\? AND timestamp>\? AND timestamp<\?\)/)
  assert.doesNotMatch(plan, /SCAN p\b/)
})
