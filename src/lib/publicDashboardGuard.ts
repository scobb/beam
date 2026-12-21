/**
 * Guards for the unauthenticated public dashboard (`/public/:site_id`).
 *
 * Every filter link on that page is a new URL, and every URL runs the full
 * analytics batch. Crawlers walking those links (bingbot, PetalBot, DotBot and
 * unverified scrapers, observed 2026-10-12) drove D1 to 24.0B rows read in 32
 * days against 25B included — almost all of it renders of Beam's own public
 * dashboard. These helpers stop that before any query runs.
 */

export const PUBLIC_FILTER_KEYS = ['page', 'referrer', 'country', 'browser', 'device', 'channel'] as const

/**
 * Humans add filters one click at a time; crawler URLs stacked three to five.
 * Capping at two keeps the combination space bounded.
 */
export const MAX_PUBLIC_FILTERS = 2

/** How long a rendered public dashboard and its event queries are reused. */
export const PUBLIC_DASH_CACHE_TTL_SECONDS = 300

// `bot` must be followed by `/ ; ) -` so phone models like "Cubot X30" pass.
const CRAWLER_UA = /bot[\/;)\-]|\bbot\b|crawl|spider|slurp|scrap|bingpreview|facebookexternalhit|bytespider|headless|python-requests|python-urllib|curl\/|wget\/|go-http-client|okhttp|java\//i

export function activePublicFilters(query: (key: string) => string | undefined): string[] {
  return PUBLIC_FILTER_KEYS.filter(key => query(key) !== undefined)
}

/** Cloudflare-verified bots, plus anything that self-identifies as one. */
export function isCrawlerRequest(req: Request): boolean {
  const cf = (req as Request & { cf?: { verifiedBotCategory?: string } }).cf
  if (cf?.verifiedBotCategory) return true
  return CRAWLER_UA.test(req.headers.get('user-agent') ?? '')
}

/**
 * Origin for edge-cache keys, always https. Keyed on the request's own scheme,
 * http:// and https:// copies of a page missed each other's entries; a 77-request
 * burst split across both overloaded D1 on 2026-11-25 (Sentry BEAM-2).
 */
export function cacheOrigin(requestUrl: string): string {
  return `https://${new URL(requestUrl).host}`
}

/**
 * Cache key for a rendered dashboard: only the parameters the page reads, in a
 * fixed order, so `?country=US&range=7d` and `?range=7d&country=US` share it.
 */
export function publicDashCacheKey(origin: string, siteId: string, range: string, query: (key: string) => string | undefined): string {
  const params = new URLSearchParams({ range })
  for (const key of PUBLIC_FILTER_KEYS) {
    const value = query(key)
    if (value !== undefined) params.set(key, value)
  }
  return `${origin}/public/${encodeURIComponent(siteId)}?${params.toString()}`
}

function edgeCache(): Cache | null {
  // `caches.default` exists only in the Workers runtime; tests run without it.
  const store = (globalThis as { caches?: { default?: Cache } }).caches
  return store?.default ?? null
}

export async function readCachedResponse(key: string): Promise<Response | null> {
  const cache = edgeCache()
  if (!cache) return null
  return (await cache.match(key)) ?? null
}

/**
 * Stores a copy built from scratch, so headers added by middleware (notably
 * Set-Cookie from first-touch attribution) never enter the shared cache.
 */
export function cacheableCopy(body: string, contentType: string): Response {
  return new Response(body, {
    headers: {
      'Content-Type': contentType,
      'Cache-Control': `public, max-age=${PUBLIC_DASH_CACHE_TTL_SECONDS}`,
    },
  })
}

export async function writeCachedResponse(key: string, res: Response): Promise<void> {
  const cache = edgeCache()
  if (!cache) return
  await cache.put(key, res)
}

/** Memoises a JSON-serialisable result in the edge cache for the dashboard TTL. */
export async function cachedJson<T>(key: string, compute: () => Promise<T>, defer: (p: Promise<unknown>) => void): Promise<T> {
  const hit = await readCachedResponse(key)
  if (hit) return (await hit.json()) as T
  const value = await compute()
  if (edgeCache()) defer(writeCachedResponse(key, cacheableCopy(JSON.stringify(value), 'application/json')))
  return value
}

type InFlightRender = {
  html: Promise<string>
  /** Set once the render itself resolves or rejects, before `html` does. */
  settled: boolean
}

/**
 * Renders in flight in this isolate, keyed by page cache key. The edge cache
 * only helps once the first render has written it; until then every concurrent
 * miss ran the full batch, which is how a ~290 req/min burst overloaded D1 on
 * 2026-12-04 (Sentry BEAM-7). Concurrent misses now await one render.
 */
const inFlightRenders = new Map<string, InFlightRender>()

/**
 * Runs `render` unless a render for `key` is already in flight in this isolate,
 * in which case it shares that one. The entry is removed when the render settles
 * (success or failure), so a failed render is retried by the next request.
 *
 * If the leading request ends first, its render never settles. Workers then
 * either leaves waiters hanging or rejects them ("This promise was created by a
 * request that has since ended", Sentry BEAM-A). Both are handled the same way:
 * evict the dead render and lead or join a fresh one.
 */
/**
 * How long a coalesced request waits on another request's render before
 * rendering itself. The shared promise belongs to the first request; if that
 * request is cancelled (client disconnect), Workers may cancel its I/O and the
 * promise may never settle, so waiters must not depend on it indefinitely.
 */
export const COALESCE_WAIT_MS = 8_000

const COALESCE_TIMEOUT = Symbol('coalesce-timeout')

export function coalesceRender(
  key: string,
  render: () => Promise<string>,
  waitMs: number = COALESCE_WAIT_MS,
): { html: Promise<string>; shared: boolean } {
  const existing = inFlightRenders.get(key)
  if (existing) {
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<typeof COALESCE_TIMEOUT>(resolve => { timer = setTimeout(() => resolve(COALESCE_TIMEOUT), waitMs) })
    const rerender = () => {
      // The leader is dead or stuck. Evict it (unless another waiter already
      // did) so later misses don't wait on it too, then lead or join a fresh one.
      if (inFlightRenders.get(key) === existing) inFlightRenders.delete(key)
      return coalesceRender(key, render, waitMs).html
    }
    const html = Promise.race([existing.html, timeout])
      .finally(() => { if (timer !== undefined) clearTimeout(timer) })
      .then(
        result => result === COALESCE_TIMEOUT ? rerender() : result,
        err => {
          // The render itself failed: share the failure rather than have every
          // waiter re-run the batch against a struggling database.
          if (existing.settled) throw err
          return rerender()
        },
      )
    return { html, shared: true }
  }
  // The async wrapper turns a synchronous throw from render() into a rejection,
  // and `.finally` always runs after this function returns, so `entry` is
  // assigned and registered before the cleanup can read it.
  const html = (async () => render())().finally(() => {
    entry.settled = true
    // Only remove our own entry: an evicted leader that settles late must not
    // delete the render that replaced it.
    if (inFlightRenders.get(key) === entry) inFlightRenders.delete(key)
  })
  const entry: InFlightRender = { html, settled: false }
  inFlightRenders.set(key, entry)
  return { html, shared: false }
}

/** Test hook: number of renders currently in flight. */
export function inFlightRenderCount(): number {
  return inFlightRenders.size
}
