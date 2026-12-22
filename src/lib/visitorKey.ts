/**
 * Cookieless unique-visitor keys. Use these inside COUNT(DISTINCT ...) so every
 * surface (dashboard, public, API, insights, goals, digest) counts visitors the
 * same way.
 *
 * From VISITOR_ID_FROM on, a visitor is one daily visitor hash (visitorHash.ts).
 * Before it, a visitor is a distinct combination of country, browser and screen
 * width within one UTC day; those days keep that key, so history never changes.
 *
 * The page path is deliberately NOT part of any key: including it counted one
 * person browsing N pages as N visitors.
 */

/**
 * First UTC day counted by visitor hash. This is the only place the date is
 * set: queries, dashboard and email notes, page copy and tests all follow it.
 *
 * It must be a day that hasn't started when this deploys. The switch is by date,
 * not by row, because a day counted partly by each key would count people twice.
 */
export const VISITOR_ID_FROM = '2027-01-01'

/** VISITOR_ID_FROM for people, e.g. "January 1, 2027". */
export const VISITOR_ID_FROM_LABEL = new Intl.DateTimeFormat('en-US', { dateStyle: 'long', timeZone: 'UTC' })
  .format(new Date(VISITOR_ID_FROM))

const DAY_SQL = `strftime('%Y-%m-%d', timestamp)`
const COARSE_SQL = `COALESCE(country, '') || '|' || COALESCE(browser, '') || '|' || CAST(COALESCE(screen_width, 0) AS TEXT)`
// Timestamps are ISO with a 'T', so every one on the first day sorts after the
// bare date. Rows without a hash (no IP, or no salt) keep the older key.
const HAS_VISITOR_ID_SQL = `timestamp >= '${VISITOR_ID_FROM}' AND visitor_id IS NOT NULL`

/** Visitor key for rows in `pageviews`. */
export const PAGEVIEW_VISITOR_KEY_SQL =
  `${DAY_SQL} || '|' || CASE WHEN ${HAS_VISITOR_ID_SQL} THEN visitor_id ELSE ${COARSE_SQL} END`

/**
 * Visitor key for rows in `custom_events`. It matches the pageview key, so an
 * event and a pageview from one visitor normally count as the same visitor. An
 * event can still have a key no pageview has, for example when the visitor's IP
 * address changes between the two, so converters can exceed visitors.
 *
 * Rows written before migration 0017 have NULL browser and keep the legacy
 * date|country|referrer key, so historical event counts do not change.
 */
export const EVENT_VISITOR_KEY_SQL =
  `${DAY_SQL} || '|' || CASE WHEN ${HAS_VISITOR_ID_SQL} THEN visitor_id WHEN browser IS NULL THEN COALESCE(country, '') || '|' || COALESCE(referrer, '') ELSE ${COARSE_SQL} END`

/**
 * Whether visitor counts from `startISO` (inclusive) to `endISO` (exclusive) all
 * use one key. For a comparison, pass the start of the earlier period and the
 * end of the later one; when false, any visitor change shown would be partly
 * the counting change, so hide it. Compares instants, not strings: a range
 * ending at midnight on the switch day does not span it.
 */
export function visitorCountsComparable(startISO: string, endISO: string): boolean {
  const from = Date.parse(VISITOR_ID_FROM)
  return Date.parse(startISO) >= from || Date.parse(endISO) <= from
}

/** Whether a range ending at `endISO` (exclusive) has any day counted by visitor hash. */
export function includesVisitorIds(endISO: string): boolean {
  return Date.parse(endISO) > Date.parse(VISITOR_ID_FROM)
}

/** Shown next to visitor numbers while a range or its comparison spans the switch. */
export const VISITOR_COUNT_CHANGE_NOTE =
  `Beam changed how it counts unique visitors on ${VISITOR_ID_FROM_LABEL} (UTC), so visitor numbers before and after that date can't be compared directly. Pageviews are counted as before.`

/** Replaces a visitor trend that would span the switch. */
export const VISITOR_TREND_HIDDEN_TEXT = `No trend: counting changed ${VISITOR_ID_FROM_LABEL}`
