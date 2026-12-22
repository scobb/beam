/**
 * What public pages say about page counting and Free plan limits.
 *
 * Page counting: the script (src/routes/tracking.ts) sends one pageview per
 * full page load and has no code for later page changes. This is how Beam works,
 * so state it plainly. test/setup-guides.test.ts checks that the script and the
 * pages agree.
 */
export const PAGE_COUNTING_RULE =
  'Beam counts one pageview each time the browser fully loads a page. Page changes that happen without a full reload are not counted.'

export const PAGE_COUNTING_PLAIN_SITES =
  'Ordinary links between pages load each page in full, so every page is counted.'

/** Enforced in src/routes/collect.ts (pageviews, event names) and src/routes/dashboard.ts (goals). */
export const FREE_DAILY_PAGEVIEWS = 5000
export const FREE_EVENT_NAMES = 5
export const FREE_GOALS = 3

export const FREE_LIMITS_SENTENCE =
  `The Free plan records up to ${FREE_DAILY_PAGEVIEWS.toLocaleString('en-US')} pageviews a day within its 50,000 a month, and includes ${FREE_EVENT_NAMES} custom event names and ${FREE_GOALS} goals. Pageviews over the limit are not recorded.`
