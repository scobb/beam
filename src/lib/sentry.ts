import type { CloudflareOptions, ErrorEvent } from '@sentry/cloudflare'

type TransactionEvent = Parameters<NonNullable<CloudflareOptions['beforeSendTransaction']>>[0]

/**
 * Query parameters that grant access on their own: `token` (password reset,
 * digest unsubscribe), `password` (a login form submitted without its script),
 * `session_id` (Stripe checkout return) and `api_key_flash`
 * (shows a new API key once). Add any new secret that travels in a URL here. Matches them URL-encoded too, as when one
 * address is nested inside another.
 */
const SECRET_QUERY_PARAMS = /((?:^|[?&]|%3F|%26)(?:token|password|session_id|api_key_flash)(?:=|%3D))[^&#\s"']+/gi

/**
 * Secrets recognisable by shape, wherever they appear: Beam API keys (64 hex
 * characters, see createApiKey), Stripe checkout session IDs (in paths we
 * fetch), Stripe and Resend secrets (should an error message quote one; a
 * Resend match needs a digit, so that names like re_engagement_emails are left
 * alone), and JWTs. A JWT must start a run of its own characters (or follow a
 * %XX escape), which also keeps the search fast on long input.
 * The first two have no \b in front: in URL-encoded text the character before
 * them is often a digit or letter, as in `Bearer%20<key>`.
 */
const SECRET_VALUES = /[0-9a-f]{64,}|cs_(?:live|test)_[a-z0-9]+|\b(?:sk|rk)_(?:live|test)_[a-z0-9]+|\bwhsec_[a-z0-9+/=]+|\bre_(?=[a-z_]*[0-9])[a-z0-9]{6,}_[a-z0-9]{12,}|(?<=^|[^a-z0-9_-]|%[0-9a-f]{2})eyj[a-z0-9_-]+\.eyj[a-z0-9_-]+\.[a-z0-9_-]+/gi

function redactStrings(value: unknown): unknown {
  if (typeof value === 'string') {
    return value.replace(SECRET_QUERY_PARAMS, '$1[Filtered]').replace(SECRET_VALUES, '[Filtered]')
  }
  if (Array.isArray(value)) return value.map(redactStrings)
  if (value && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype) {
    return Object.fromEntries(Object.entries(value).map(([key, v]) => [key, redactStrings(v)]))
  }
  return value
}

/**
 * Removes secrets carried in URLs from a whole Sentry event. The same address
 * appears in several places (request.url, query_string, the Referer header,
 * span and trace attributes, breadcrumbs), so every string is checked. Run it
 * for errors and transactions: beforeSend is not called for transactions.
 */
export function scrubUrlSecrets<T extends object>(event: T): T {
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(event)) {
    // Live SDK objects, dropped by the SDK before sending.
    out[key] = key === 'sdkProcessingMetadata' ? value : redactStrings(value)
  }
  return out as T
}

/**
 * Strips credentials and account details from a Sentry event, error or transaction.
 *
 * - Removes Authorization and Cookie header values
 * - Removes user email (only user.id is kept)
 * - Removes the IP address fields Sentry sets itself. Request headers keep the
 *   visitor's IP and User-Agent on purpose, for debugging: see /privacy#monitoring
 */
export function scrubEventPII<T extends ErrorEvent | TransactionEvent>(event: T): T {
  // Strip sensitive request headers
  if (event.request?.headers) {
    const headers = { ...event.request.headers }
    for (const key of Object.keys(headers)) {
      const lower = key.toLowerCase()
      if (lower === 'authorization' || lower === 'cookie' || lower === 'set-cookie') {
        headers[key] = '[Filtered]'
      }
    }
    event.request = { ...event.request, headers }
  }

  // Remove cookies entirely
  if (event.request?.cookies) {
    event.request = { ...event.request, cookies: {} }
  }

  // Remove IP address from request
  if (event.request) {
    const req = event.request as Record<string, unknown>
    if (req['env'] && typeof req['env'] === 'object') {
      const env = req['env'] as Record<string, unknown>
      if ('REMOTE_ADDR' in env) {
        delete env['REMOTE_ADDR']
      }
    }
  }

  // Strip email from user context — keep only id
  if (event.user) {
    event.user = { id: event.user.id }
  }

  // Remove IP from user context
  if (event.user?.ip_address) {
    event.user = { ...event.user, ip_address: undefined }
  }

  return event
}

/** beforeSend: everything an error event must lose before it leaves the Worker. */
export function scrubErrorEvent(event: ErrorEvent): ErrorEvent | null {
  return scrubEventPII(scrubUrlSecrets(event))
}

/** beforeSendTransaction: the same, for performance transactions. */
export function scrubTransactionEvent(event: TransactionEvent): TransactionEvent | null {
  return scrubEventPII(scrubUrlSecrets(event))
}
