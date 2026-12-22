import test from 'node:test'
import assert from 'node:assert/strict'
import { app } from '../src/index'
import { PRO_ANNUAL_USD, PRO_MONTHLY_USD } from '../src/lib/pricing'

const HISTORICAL_PATH_ALLOWLIST = new Set<string>(['/changelog'])

const STALE_BEAM_PRICING_PATTERNS: RegExp[] = [
  /Free \(up to 5K pv\/mo\)/i,
  /\$5\/mo \(100K pv\/mo\)/i,
  /Yes — 1 site, 5K pv\/mo/i,
  /Free \(1 site, 5K pv\/mo\)/i,
  /\$5\/mo for 100K pv/i,
  /1 site, 5K pageviews\/month/i,
  /\$5\/month for unlimited sites and up to 100K pageviews/i,
  // Pro cost $5/month until December 2026. A server's price is the one $5 left.
  /\$5(<[^>]*>)*\s*(\/month|\/mo\b|per month|a month)(?! before database)/i,
  /\$60\/year/i,
  /"name":\s*"Pro",\s*"price":\s*"5"/,
]

// Public pages that quote the price but are deliberately not in the sitemap.
const UNLISTED_PRICED_PATHS = ['/product-hunt', '/show-hn', '/demo']

function extractSitemapPaths(xml: string): string[] {
  const matches = [...xml.matchAll(/<loc>https?:\/\/[^/]+([^<]*)<\/loc>/g)]
  const paths = matches
    .map((match) => match[1] || '/')
    .filter((path): path is string => Boolean(path))

  return [...new Set(paths)]
}

test('sitemap-backed public pages do not leak stale Beam pricing copy', async () => {
  const env = { PUBLIC_BASE_URL: 'https://beam-privacy.com' }
  const sitemapResponse = await app.request('http://localhost/sitemap.xml', {}, env)
  assert.equal(sitemapResponse.status, 200)

  const sitemapXml = await sitemapResponse.text()
  const sitemapPaths = extractSitemapPaths(sitemapXml)
  assert.ok(sitemapPaths.length > 0)
  const paths = [...new Set([...sitemapPaths, ...UNLISTED_PRICED_PATHS])]

  for (const path of paths) {
    const response = await app.request(`http://localhost${path}`, {}, env)
    assert.equal(response.status, 200, `Expected HTTP 200 for ${path}`)

    const contentType = response.headers.get('content-type') ?? ''
    if (!contentType.includes('text/html')) continue
    if (HISTORICAL_PATH_ALLOWLIST.has(path)) continue

    const html = await response.text()

    for (const pattern of STALE_BEAM_PRICING_PATTERNS) {
      assert.doesNotMatch(
        html,
        pattern,
        `Found stale Beam pricing copy on ${path}: ${pattern.source}`
      )
    }
  }
})

test('pages that state the Pro price show the current monthly and yearly amounts', async () => {
  const env = { PUBLIC_BASE_URL: 'https://beam-privacy.com' }
  for (const path of ['/', '/about', '/terms']) {
    const html = await (await app.request(`http://localhost${path}`, {}, env)).text()
    assert.ok(html.includes(`$${PRO_MONTHLY_USD}`), `${path} monthly price`)
    assert.ok(html.includes(`$${PRO_ANNUAL_USD}/year`), `${path} yearly price`)
  }
})
