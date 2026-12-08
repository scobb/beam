import test from 'node:test'
import assert from 'node:assert/strict'
import { composeInsightSentences } from '../src/lib/insights'

test('composeInsightSentences returns 3-5 prioritized rule-based insights', () => {
  const insights = composeInsightSentences({
    range: '7d',
    rangeLabel: 'Last 7 Days',
    isHourly: false,
    currentPageviews: 520,
    previousPageviews: 340,
    currentUniqueVisitors: 220,
    previousUniqueVisitors: 180,
    sourcesCurrent: new Map([
      ['https://google.com/search', 120],
      ['Direct', 70],
      ['https://news.ycombinator.com', 35],
    ]),
    sourcesPrevious: new Map([
      ['https://google.com/search', 70],
      ['Direct', 82],
    ]),
    pagesCurrent: new Map([
      ['/pricing', 180],
      ['/blog/privacy', 90],
      ['/docs', 60],
    ]),
    pagesPrevious: new Map([
      ['/pricing', 95],
      ['/blog/privacy', 105],
      ['/docs', 55],
    ]),
    devicesCurrent: new Map([
      ['Mobile', 300],
      ['Desktop', 180],
    ]),
    devicesPrevious: new Map([
      ['Mobile', 150],
      ['Desktop', 190],
    ]),
    peak: { key: '2026-04-01', count: 110 },
    goalComparisons: [
      { name: 'Signup Complete', currentConverters: 34, previousConverters: 20 },
    ],
  })

  assert.ok(insights.length >= 3)
  assert.ok(insights.length <= 5)
  assert.ok(insights.some((line) => line.includes('Google') || line.includes('google')))
  assert.ok(insights.some((line) => line.includes('/pricing')))
  assert.ok(insights.some((line) => line.includes('Goal "Signup Complete"')))
})

test('composeInsightSentences provides stable fallback copy when trend candidates are sparse', () => {
  const insights = composeInsightSentences({
    range: '30d',
    rangeLabel: 'Last 30 Days',
    isHourly: false,
    currentPageviews: 0,
    previousPageviews: 0,
    currentUniqueVisitors: 0,
    previousUniqueVisitors: 0,
    sourcesCurrent: new Map(),
    sourcesPrevious: new Map(),
    pagesCurrent: new Map(),
    pagesPrevious: new Map(),
    devicesCurrent: new Map(),
    devicesPrevious: new Map(),
    peak: null,
    goalComparisons: [],
  })

  assert.equal(insights.length, 3)
  assert.match(insights[0], /Traffic stayed flat/)
})

/**
 * Strict mode is what the weekly digest uses. The first previews (2026-12-07)
 * padded a 4-pageview site to five lines ("Unique visitors increased by 0%
 * (3 to 3)", "No major source mix shifts were detected") and told a 29-pageview
 * site about "www.google.com (1 visitors)".
 */
const quietWeek = {
  range: '7d' as const,
  rangeLabel: 'Last 7 Days',
  isHourly: false,
  currentPageviews: 4,
  previousPageviews: 3,
  currentUniqueVisitors: 3,
  previousUniqueVisitors: 3,
  sourcesCurrent: new Map([['Direct', 3]]),
  sourcesPrevious: new Map([['Direct', 3]]),
  pagesCurrent: new Map([['/', 4]]),
  pagesPrevious: new Map([['/', 3]]),
  devicesCurrent: new Map([['Desktop', 4]]),
  devicesPrevious: new Map([['Desktop', 3]]),
  peak: { key: '2026-12-06', count: 2 },
}

test('strict insights say nothing about a week with no real change', () => {
  assert.deepEqual(composeInsightSentences(quietWeek, { strict: true }), [])
  // The dashboard keeps its padded 3-5 lines.
  assert.ok(composeInsightSentences(quietWeek).length >= 3)
})

test('strict insights keep real changes, cap at 3, and skip percentages on small baselines', () => {
  const insights = composeInsightSentences({
    ...quietWeek,
    currentPageviews: 29,
    previousPageviews: 54,
    currentUniqueVisitors: 21,
    previousUniqueVisitors: 28,
    sourcesCurrent: new Map([['Direct', 17], ['https://www.google.com/', 1]]),
    sourcesPrevious: new Map([['Direct', 25]]),
    pagesCurrent: new Map([['/', 13], ['/welkom', 2]]),
    pagesPrevious: new Map([['/', 14], ['/welkom', 12]]),
    devicesCurrent: new Map([['Desktop', 28], ['Mobile', 1]]),
    devicesPrevious: new Map([['Desktop', 49], ['Mobile', 5]]),
    peak: { key: '2026-12-01', count: 6 },
  }, { strict: true })

  assert.ok(insights.length <= 3)
  assert.ok(insights.some(line => /\/welkom/.test(line)), 'a 12 to 2 page drop is worth a line')
  assert.ok(insights.some(line => /Direct traffic/.test(line)), 'an 8-visitor source drop is worth a line')
  for (const line of insights) {
    assert.doesNotMatch(line, /\b1 visitors\b|\b1 pageviews\b/, line)
    assert.doesNotMatch(line, /by 0%|No major|stayed broadly|busiest day/, line)
    assert.doesNotMatch(line, /google/i, 'one visit from a new referrer is not news')
  }
  // Below a baseline of 20, raw counts instead of "down 83%".
  assert.ok(insights.some(line => /from 12 to 2 pageviews/.test(line)), insights.join(' | '))
})

test('singular counts read naturally in every mode', () => {
  const insights = composeInsightSentences({
    ...quietWeek,
    sourcesCurrent: new Map([['Direct', 3], ['https://news.ycombinator.com/', 1]]),
    pagesCurrent: new Map([['/', 3], ['/new', 1]]),
    pagesPrevious: new Map([['/', 3]]),
    peak: { key: '2026-12-06', count: 1 },
  })
  assert.ok(insights.length > 0)
  for (const line of insights) assert.doesNotMatch(line, /\b1 (visitors|pageviews)\b/, line)
})

test('strict insights stop at 3 even when every kind clears its threshold', () => {
  const insights = composeInsightSentences({
    ...quietWeek,
    currentPageviews: 900, previousPageviews: 500,
    currentUniqueVisitors: 400, previousUniqueVisitors: 250,
    sourcesCurrent: new Map([['Direct', 200], ['https://news.ycombinator.com/', 150]]),
    sourcesPrevious: new Map([['Direct', 180]]),
    pagesCurrent: new Map([['/launch', 300], ['/', 200]]),
    pagesPrevious: new Map([['/launch', 20], ['/', 190]]),
    devicesCurrent: new Map([['Mobile', 600], ['Desktop', 300]]),
    devicesPrevious: new Map([['Mobile', 200], ['Desktop', 300]]),
    peak: { key: '2026-12-03', count: 400 },
    goalComparisons: [{ name: 'Signup', currentConverters: 40, previousConverters: 10 }],
  }, { strict: true })
  assert.equal(insights.length, 3)
})

test('dashboard fallback lines use singular counts', () => {
  const insights = composeInsightSentences({
    ...quietWeek,
    currentPageviews: 1, previousPageviews: 0,
    currentUniqueVisitors: 1, previousUniqueVisitors: 0,
    sourcesCurrent: new Map(), sourcesPrevious: new Map(),
    pagesCurrent: new Map(), pagesPrevious: new Map(),
    devicesCurrent: new Map(), devicesPrevious: new Map(),
    peak: null,
  })
  assert.ok(insights.some(line => /recorded 1 pageview /.test(line)), insights.join(' | '))
  assert.ok(insights.some(line => /had 1 unique visitor /.test(line)), insights.join(' | '))
})
