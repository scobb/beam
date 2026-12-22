/**
 * Bot filter for /api/collect.
 *
 * Report-only unless COLLECT_BOT_FILTER is exactly 'enforce': flagged hits are
 * counted in Analytics Engine and still stored. Only DROP_REASONS are ever
 * dropped, and those match named public crawlers, headless browsers, and the
 * crawler categories Cloudflare verifies. Anything else is only counted: a
 * CORS bug once lost about half of all pageviews for weeks.
 */

export type DropReason = 'verified_crawler' | 'headless_browser' | 'known_crawler'
export type ObserveReason = 'verified_other' | 'unlisted_bot' | 'http_client' | 'no_user_agent' | 'no_origin'

const DROP_REASONS: ReadonlySet<string> = new Set<DropReason>(['verified_crawler', 'headless_browser', 'known_crawler'])

/**
 * Cloudflare verified-bot categories that crawl for themselves. Others are kept,
 * including new ones: "Agent", "AI Assistant" and "AI Search" can be a visit
 * made for a person.
 */
export const CRAWLER_CATEGORIES: readonly string[] = [
  'Search Engine Crawler', 'Search Engine Optimization', 'AI Crawler', 'Advertising & Marketing',
  'Monitoring & Analytics', 'Page Preview', 'Feed Fetcher', 'Aggregator', 'Archiver',
]

export const HEADLESS_NAMES: readonly string[] = ['HeadlessChrome', 'PhantomJS', 'SlimerJS', 'HtmlUnit', 'jsdom']

/**
 * Public crawlers by name. There is deliberately no general "bot" or "spider"
 * pattern: phones are sold as "M BOT" and "Spider 8", and a customer's own
 * server may call itself "acme-bot". Leave out tools that fetch a page because
 * a person asked, such as ChatGPT-User.
 */
export const CRAWLER_NAMES: readonly string[] = [
  'Googlebot', 'AdsBot-Google', 'Storebot-Google', 'Mediapartners-Google', 'GoogleOther', 'Google-InspectionTool',
  'bingbot', 'BingPreview', 'Yahoo! Slurp', 'DuckDuckBot', 'YandexBot', 'YandexRenderResourcesBot', 'Baiduspider',
  'Baiduspider-render', 'Sogou web spider', 'SeznamBot', 'Applebot', 'PetalBot', 'Bytespider', 'Amazonbot', 'GPTBot', 'OAI-SearchBot',
  'ClaudeBot', 'PerplexityBot', 'CCBot', 'meta-externalagent', 'facebookexternalhit', 'Twitterbot', 'LinkedInBot',
  'AhrefsBot', 'AhrefsSiteAudit', 'SemrushBot', 'SiteAuditBot', 'DataForSeoBot', 'MJ12bot', 'DotBot', 'BLEXBot',
  'Screaming Frog SEO Spider', 'Chrome-Lighthouse', 'UptimeRobot',
]

// The whole name, followed by a version or the end of its field, so a longer
// name that only starts the same way is not matched.
const named = (names: readonly string[]) =>
  new RegExp(`(?<![\\w-])(?:${names.join('|')})(?=[/;,)]|$| \\d)`, 'i')
const HEADLESS = named(HEADLESS_NAMES)
const HEADLESS_BRAND = /"HeadlessChrome"/i
const KNOWN_CRAWLER = named(CRAWLER_NAMES)

// Says it is automated, but is not on the list: worth seeing, not dropping.
const UNLISTED_BOT = /bot\/\d|crawler|\+https?:\/\//i

const HTTP_CLIENT = /^(?:curl|wget|python|aiohttp|go-http-client|okhttp|java|axios|node|undici|ruby|guzzlehttp|libwww-perl|postmanruntime)\b/i

/** Cloudflare's verified-bot category, or '' when it sent none. */
function verifiedCategory(req: Request): string {
  return (req as Request & { cf?: { verifiedBotCategory?: string } }).cf?.verifiedBotCategory ?? ''
}

export function classifyCollectRequest(req: Request): DropReason | ObserveReason | null {
  const ua = req.headers.get('user-agent') ?? ''
  // First, so a verified agent is kept whatever browser it runs.
  const category = verifiedCategory(req)
  if (category) return CRAWLER_CATEGORIES.includes(category) ? 'verified_crawler' : 'verified_other'
  if (HEADLESS.test(ua) || HEADLESS_BRAND.test(req.headers.get('sec-ch-ua') ?? '')) return 'headless_browser'
  if (KNOWN_CRAWLER.test(ua)) return 'known_crawler'
  if (UNLISTED_BOT.test(ua)) return 'unlisted_bot'
  if (HTTP_CLIENT.test(ua)) return 'http_client'
  if (!ua) return 'no_user_agent'
  if (!req.headers.get('origin')) return 'no_origin'
  return null
}

/**
 * Classifies a hit, counts it if flagged, and returns whether to drop it. The
 * data point holds no IP, User-Agent, path or visitor id. Its blob order is
 * what queries read (blob1 reason, blob2 action, blob3 type, blob4 browser
 * family, blob5 Cloudflare's verified-bot category or ''), so only ever append
 * to it. Points are kept three months, even if the site is deleted: /privacy
 * says what they hold, so change both together.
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
      blobs: [reason, action, hit.isEvent ? 'event' : 'pageview', hit.browser, verifiedCategory(req)],
      doubles: [1],
    })
  } catch (err) {
    // Counting must never break collection.
    console.error('[collectBotFilter] write failed', err instanceof Error ? err.message : err)
  }
  return drop
}
