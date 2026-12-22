import type { ErrorEvent } from '@sentry/cloudflare'

/**
 * Query parameters that grant access on their own: `token` (password reset,
 * digest unsubscribe) and `session_id` (Stripe checkout return). Add any new
 * secret that travels in a URL here. Matches them URL-encoded too, as when one
 * address is nested inside another.
 */
const SECRET_QUERY_PARAMS = /((?:^|[?&]|%3F|%26)(?:token|session_id)(?:=|%3D))[^&#\s"']+/gi

function redactStrings(value: unknown): unknown {
  if (typeof value === 'string') return value.replace(SECRET_QUERY_PARAMS, '$1[Filtered]')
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
 * Strips PII from Sentry events before they are sent.
 *
 * - Removes Authorization and Cookie header values
 * - Removes user email (only user.id is kept)
 * - Removes IP addresses
 */
export function scrubEventPII(event: ErrorEvent): ErrorEvent | null {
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
