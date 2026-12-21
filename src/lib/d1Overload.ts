import { captureMessage } from '@sentry/cloudflare'

/**
 * Graceful handling for D1 overload on unauthenticated, D1-heavy routes.
 *
 * A single client hammering Beam's own public dashboard (~290 req/min on
 * 2026-12-04, Sentry BEAM-7/BEAM-8; also 2026-11-25, BEAM-2) tipped D1 into
 * "D1 DB is overloaded. Too many resources consumed within a 10 second window."
 * Those surfaced as unhandled 500s and one Sentry error per request. Overload is
 * transient and caused by load, not by a bug, so these routes answer 503 with
 * Retry-After and report at most one throttled warning instead.
 */

const D1_OVERLOAD_PATTERNS = [
  /D1 DB is overloaded/i,
  /Too many resources consumed/i,
  /Network connection lost/i,
  /caused object to be reset/i, // storage timeouts and D1 restarts (BEAM-D)
  /internal error; reference =/i, // D1 platform errors (BEAM-9)
]

/** True when `err` (or anything in its `cause` chain) is a transient D1 error: overload, dropped connection, reset or internal error. */
export function isD1OverloadError(err: unknown): boolean {
  let current: unknown = err
  for (let depth = 0; depth < 5 && current != null; depth++) {
    const message = current instanceof Error
      ? current.message
      : typeof current === 'object' && typeof (current as { message?: unknown }).message === 'string'
        ? (current as { message: string }).message
        : typeof current === 'string' ? current : ''
    if (D1_OVERLOAD_PATTERNS.some(re => re.test(message))) return true
    current = typeof current === 'object' ? (current as { cause?: unknown }).cause : undefined
  }
  return false
}

export const D1_OVERLOAD_RETRY_AFTER_SECONDS = 10

const OVERLOAD_HTML = `<!DOCTYPE html>
<html lang="en">
<head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex, nofollow"><title>Temporarily unavailable — Beam</title></head>
<body style="font-family:system-ui,-apple-system,sans-serif;max-width:32rem;margin:4rem auto;padding:0 1rem;color:#111827">
<h1 style="font-size:1.25rem">This dashboard is busy</h1>
<p style="color:#4b5563">We couldn't load the data right now. Please try again in a few seconds.</p>
</body>
</html>`

export function d1OverloadResponse(): Response {
  return new Response(OVERLOAD_HTML, {
    status: 503,
    headers: {
      'Content-Type': 'text/html; charset=UTF-8',
      'Retry-After': String(D1_OVERLOAD_RETRY_AFTER_SECONDS),
      'X-Robots-Tag': 'noindex, nofollow',
      'Cache-Control': 'no-store',
    },
  })
}

/** At most one Sentry warning per route per isolate per window; a burst is one incident. */
export const D1_OVERLOAD_REPORT_INTERVAL_MS = 60_000
const lastOverloadReportAt = new Map<string, number>()

export function shouldReportD1Overload(route: string, now: number = Date.now()): boolean {
  const last = lastOverloadReportAt.get(route)
  if (last !== undefined && now - last < D1_OVERLOAD_REPORT_INTERVAL_MS) return false
  lastOverloadReportAt.set(route, now)
  return true
}

/** Test hook: forget the last report times. */
export function resetD1OverloadReportThrottle(): void {
  lastOverloadReportAt.clear()
}

function reportD1Overload(route: string, err: unknown): void {
  const message = err instanceof Error ? err.message : String(err)
  console.warn(`[d1-overload] ${route}: ${message}`)
  if (!shouldReportD1Overload(route)) return
  captureMessage(`D1 unavailable on ${route}`, {
    level: 'warning',
    fingerprint: ['d1-overload', route],
    tags: { route },
    extra: { error: message },
  })
}

/**
 * Wraps a route handler so D1 overload errors become a 503 (see
 * `d1OverloadResponse`). Any other error is rethrown to the app's onError.
 */
export function withD1OverloadFallback<C, R extends Response>(
  route: string,
  handler: (c: C) => Promise<R>,
): (c: C) => Promise<R | Response> {
  return async (c: C) => {
    try {
      return await handler(c)
    } catch (err) {
      if (!isD1OverloadError(err)) throw err
      reportD1Overload(route, err)
      return d1OverloadResponse()
    }
  }
}
