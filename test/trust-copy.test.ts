import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { app } from '../src/index'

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
  // Section 10 promises 14 days' email notice of material changes.
  assert.match(html, /Effective date: December 21, 2026/)
})

test('dashboard billing copy states the 500K Pro limit', () => {
  const src = readFileSync(new URL('../src/routes/billing.ts', import.meta.url), 'utf8')
  assert.doesNotMatch(src, /100K pageviews/)
  assert.match(src, /500K pageviews\/month/)
})
