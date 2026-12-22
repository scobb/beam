import test from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { app } from '../src/index'
import { FIRST_TOUCH_COOKIE } from '../src/lib/attribution'

/**
 * Claims buyers can check against reality: there is no free trial (checkout
 * charges at once), no plan carries an uptime SLA, and Pro is 500K pageviews.
 */

const env = { PUBLIC_BASE_URL: 'https://beam-privacy.com' }

async function page(path: string): Promise<string> {
  const res = await app.request(`https://beam-privacy.com${path}`, { headers: { Accept: 'text/html' } }, env)
  assert.equal(res.status, 200, path)
  return res.text()
}

test('landing page promises no trial and no uptime figure', async () => {
  const html = await page('/')
  assert.doesNotMatch(html, /free trial/i)
  assert.doesNotMatch(html, /99\.9/)
  assert.doesNotMatch(html, /SLA-backed/i)
})

test('comparison pages claim no uptime SLA or figure for Beam', async () => {
  for (const path of ['/vs/fathom', '/switch']) {
    const html = await page(path)
    assert.doesNotMatch(html, /Cloudflare (edge \(99\.9%\+\)|99\.99%)/, path)
    assert.match(html, /None \(best effort, on Cloudflare(&#39;|&#x27;|')s edge\)/, path)
  }
})

test('terms disclaim an SLA for every plan, not just free accounts', async () => {
  const html = await page('/terms')
  assert.doesNotMatch(html, /for free plan accounts/)
  assert.match(html, /no plan includes a service level agreement/)
})

test('dashboard billing copy states the 500K Pro limit', () => {
  const src = readFileSync(new URL('../src/routes/billing.ts', import.meta.url), 'utf8')
  assert.doesNotMatch(src, /100K pageviews/)
  assert.match(src, /500K pageviews\/month/)
})

test('/switch never quotes Beam above the 500K Pro limit', async () => {
  const html = await page('/switch')
  const select = html.match(/<select id="pageviews"[\s\S]*?<\/select>/)?.[0] ?? ''
  const volumes = [...select.matchAll(/value="(\d+)"/g)].map(m => Number(m[1]))
  assert.ok(volumes.length > 0)
  assert.equal(Math.max(...volumes), 500_000)
  assert.doesNotMatch(html, /\$5\/mo after that/)
})

test('no sitemap page overclaims privacy now that a daily visitor hash is stored', async () => {
  const sitemap = await page('/sitemap.xml')
  const paths = [...sitemap.matchAll(/<loc>https:\/\/beam-privacy\.com([^<]*)<\/loc>/g)]
    .map(m => m[1] || '/')
    // /changelog keeps its launch entry as written; /demo runs its own data.
    .filter(path => path !== '/changelog' && path !== '/demo')
  assert.ok(paths.length > 40, `only ${paths.length} sitemap paths found`)

  const overclaims = [
    /no tracking[,.]/i,
    /nothing to disclose/i,
    /nothing personal/i,
    /no personal data/i,
    /personal identifiers/i,
    /non-personal/i,
    /nothing is stored that could identify/i,
    /without legal risk/i,
  ]
  for (const path of paths) {
    const html = await page(path)
    for (const claim of overclaims) assert.doesNotMatch(html, claim, path)
  }
})

test('privacy policy names every cookie the code sets and what the snippet reads', async () => {
  const html = await page('/privacy')
  assert.doesNotMatch(html, /cookies<\/strong> of any kind/i)
  assert.doesNotMatch(html, /reads and stores nothing/i)

  // Read the cookie names from the code, so a new cookie fails until disclosed.
  const srcDir = new URL('../src/', import.meta.url)
  const names = new Set<string>()
  for (const file of readdirSync(srcDir, { recursive: true, encoding: 'utf8' })) {
    if (!file.endsWith('.ts')) continue
    const src = readFileSync(new URL(file, srcDir), 'utf8')
    for (const [, arg] of src.matchAll(/\bsetCookie\(\s*\w+,\s*([^,\s]+)\s*,/g)) {
      names.add(arg === 'FIRST_TOUCH_COOKIE' ? FIRST_TOUCH_COOKIE : arg.replace(/['"]/g, ''))
    }
  }
  assert.ok(names.size >= 2, `only found ${[...names].join(', ')}`)
  for (const name of names) assert.ok(html.includes(`<code>${name}</code>`), `${name} is not in the policy`)

  assert.match(html, /time zone/i)
  assert.match(html, /<code>utm_source<\/code>/)
  assert.match(html, /Custom events/)
})

test('IP claims are about analytics, and Sentry is disclosed as the exception', async () => {
  const html = await page('/privacy')
  const section = html.match(/<section id="monitoring">[\s\S]*?<\/section>/)?.[0] ?? ''
  assert.match(section, /Sentry/)
  assert.match(section, /IP address/)
  assert.match(html, /href="#monitoring"/)
  // Request details, IP included, go to Sentry, so these would be false.
  assert.doesNotMatch(html, /We (<strong>)?never store (raw )?IP addresses/i)
  assert.doesNotMatch(html, /never logged/i)
  assert.doesNotMatch(html, /nor our email provider/i)
  for (const path of ['/', '/about', '/how-it-works', '/vs/google-analytics']) {
    const other = await page(path)
    assert.doesNotMatch(other, /IP addresses are never stored|the IP is never stored/i, path)
    assert.doesNotMatch(other, /never shared with third parties|sends no data to third parties/i, path)
  }
})

test('privacy policy discloses the record of automated requests', async () => {
  const html = await page('/privacy')
  assert.match(html, /looks automated[^<]*three months even if the site is deleted[^<]*no IP address, User-Agent, page address, or visitor hash/)
})

test('nothing offers weekly digests while they are switched off', async () => {
  const sitemap = await page('/sitemap.xml')
  const paths = [...sitemap.matchAll(/<loc>https:\/\/beam-privacy\.com([^<]*)<\/loc>/g)].map(m => m[1] || '/')
  for (const path of [...paths, '/product-hunt', '/show-hn']) {
    // Allowed: the Plausible comparisons, which say Beam does not have them, and Cloudflare's own email.
    const html = (await page(path))
      .replace('Weekly summary email; traffic alerts on Enterprise plans', '')
      .replace(/Weekly digest emails<\/td>\s*<td[^>]*>No<\/td>/g, '')
      .replace(/feature: 'Weekly digest emails', beam: 'No'|"feature":"Weekly digest emails","beam":"No"/g, '')
    assert.doesNotMatch(html, /digests?\b|weekly (summar(y|ies) emails?|emails?|reports?|alerts?)\b/i, path)
  }
})

test('privacy policy says weekly summaries are off, and what alerts and the visit check share', async () => {
  const html = await page('/privacy')
  assert.match(html, /We do not send weekly summaries\. In December 2026 we tested them by sending them to ourselves/)
  assert.match(html, /Traffic alerts contain your site's name, pageview totals, dates, and top referrer, but not individual visitor records/)
  assert.match(html, /we also send Sentry pageview totals across all sites, for the browsers we recognize together[^<]*no site names, addresses, or visitor details/)
})
