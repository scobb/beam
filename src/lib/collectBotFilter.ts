/**
 * Bot filter for /api/collect.
 *
 * Report-only unless COLLECT_BOT_FILTER is exactly 'enforce': flagged hits are
 * counted in Analytics Engine and still stored. Only DROP_REASONS are ever
 * dropped, and each needs the client, or Cloudflare, to say it is a bot. Being
 * unusual (no Origin, no User-Agent, unknown browser) is recorded but never a
 * reason to drop: a CORS bug once lost about half of all pageviews for weeks.
 */

export type DropReason = 'verified_bot' | 'headless_browser' | 'declared_bot'
export type ObserveReason = 'http_client' | 'no_user_agent' | 'no_origin'

const DROP_REASONS: ReadonlySet<string> = new Set<DropReason>(['verified_bot', 'headless_browser', 'declared_bot'])

const HEADLESS = /HeadlessChrome|PhantomJS|SlimerJS|HtmlUnit|jsdom\//i

// "bot" must end the product name, and "Cubot" is a phone brand. Stricter than
// publicDashboardGuard's list, where a false match only hides filter links.
const DECLARED_BOT = /(?<!cu)bot(?=[/;)]|$)|\bbot\b|AdsBot-|crawler|spider\b|\bslurp\b|BingPreview|facebookexternalhit|meta-externalagent|GoogleOther|Google-InspectionTool|Chrome-Lighthouse|GTmetrix|PingdomTMS/i

// Scripts, not visitors, but a site owner may send events from a server.
const HTTP_CLIENT = /^(?:curl|wget|python|aiohttp|go-http-client|okhttp|java|axios|node|undici|ruby|guzzlehttp|libwww-perl|postmanruntime)\b/i

export function classifyCollectRequest(req: Request): DropReason | ObserveReason | null {
  const ua = req.headers.get('user-agent') ?? ''
  const cf = (req as Request & { cf?: { verifiedBotCategory?: string } }).cf
  if (cf?.verifiedBotCategory) return 'verified_bot'
  if (HEADLESS.test(ua) || HEADLESS.test(req.headers.get('sec-ch-ua') ?? '')) return 'headless_browser'
  if (DECLARED_BOT.test(ua)) return 'declared_bot'
  if (HTTP_CLIENT.test(ua)) return 'http_client'
  if (!ua) return 'no_user_agent'
  if (!req.headers.get('origin')) return 'no_origin'
  return null
}

/**
 * Classifies a hit, counts it if flagged, and returns whether to drop it. The
 * data point holds no IP, User-Agent, path or visitor id. Its blob order is
 * what queries read (blob1 reason, blob2 action, blob3 type, blob4 browser
 * family), so only ever append to it.
 */
export function shouldDropHit(
  req: Request,
  env: { COLLECT_BOT_FILTER?: string; COLLECT_BOTS?: AnalyticsEngineDataset },
  hit: { siteId: string; isEvent: boolean; browser: string },
): boolean {
  const reason = classifyCollectRequest(req)
  if (!reason) return false
  const droppable = DROP_REASONS.has(reason)
  const drop = droppable && env.COLLECT_BOT_FILTER === 'enforce'
  const action = drop ? 'dropped' : droppable ? 'would_drop' : 'observed'
  try {
    env.COLLECT_BOTS?.writeDataPoint({
      indexes: [hit.siteId],
      blobs: [reason, action, hit.isEvent ? 'event' : 'pageview', hit.browser],
      doubles: [1],
    })
  } catch (err) {
    // Counting must never break collection.
    console.error('[collectBotFilter] write failed', err instanceof Error ? err.message : err)
  }
  return drop
}
