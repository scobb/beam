/**
 * Production-safe smoke tests: run after every deploy against the live site.
 *
 *   npm run smoke:prod            (BASE_URL=https://beam-privacy.com)
 *
 * Rules for anything added here, because it runs against real users' data:
 * - Read-only. No signup, login, form posts, or anything that writes to D1.
 * - Beam's own tracker is blocked on every page (see beforeEach), so these
 *   runs never add pageviews to beam-privacy.com's analytics.
 * - Browser requests only. The WAF challenges HTTP/1.x clients, so Node-side
 *   `request` calls would fail against production.
 * - Light on D1: at most one unfiltered /public/ load (rate limit: 20 req/10s
 *   per IP, and filtered /public/ views are refused to headless browsers).
 *
 * Local runs skip this file (playwright.config.ts); `npm run test:smoke` covers
 * the full flows against wrangler dev.
 */

import { test, expect, type Page } from '@playwright/test'

// Beam's own site, whose public dashboard is linked from the landing page.
const SELF_SITE_ID = 'dfa32f6b-0775-43df-a2c4-eb23787e5f03'

test.beforeEach(async ({ page }) => {
  // Never send analytics from a test run: block the tracker and any collect POST.
  await page.route('**/js/beam.js', route => route.abort())
  await page.route('**/api/collect', route =>
    route.request().method() === 'POST' ? route.abort() : route.continue())
})

async function open(page: Page, path: string) {
  const res = await page.goto(path)
  expect(res?.status(), `GET ${path}`).toBe(200)
  return res!
}

test.describe('Production smoke @prod-safe', () => {
  test('landing page renders with its headline, signup CTA and tracker tag', async ({ page }) => {
    await open(page, '/')
    await expect(page.getByRole('heading', { level: 1 })).toContainText('Privacy-first web analytics')
    await expect(page.getByRole('link', { name: /get started/i }).first()).toBeVisible()
    // The tag is still in the HTML (we only block its request).
    await expect(page.locator(`script[src$="/js/beam.js"][data-site-id="${SELF_SITE_ID}"]`)).toHaveCount(1)
  })

  test('key marketing and trust pages render', async ({ page }) => {
    const pages: Array<[string, RegExp]> = [
      ['/how-it-works', /how beam works/i],
      ['/about', /about beam/i],
      ['/vs/plausible', /plausible/i],
      ['/for', /integration guides/i],
      ['/migrate', /switch analytics tools/i],
      ['/blog', /^blog$/i],
    ]
    for (const [path, h1] of pages) {
      await open(page, path)
      await expect(page.getByRole('heading', { level: 1 }).first(), path).toContainText(h1)
    }
  })

  test('the /switch savings calculator shows results', async ({ page }) => {
    await open(page, '/switch')
    // Placeholders are "—" until the page's script runs.
    await expect(page.locator('#beam-cost')).not.toHaveText('—')
    await expect(page.locator('#current-cost')).not.toHaveText('—')
    await expect(page.locator('#comparison-table table')).toBeVisible()
  })

  test('privacy policy is the current version', async ({ page }) => {
    await open(page, '/privacy')
    await expect(page.getByRole('heading', { level: 1, name: 'Privacy Policy' })).toBeVisible()
    await expect(page.getByRole('heading', { level: 2, name: 'How unique visitors are counted' })).toBeVisible()
  })

  test('demo dashboard renders and its filters work', async ({ page }) => {
    await open(page, '/demo')
    await expect(page.getByRole('heading', { name: 'Analytics' })).toBeVisible()
    await page.getByRole('link', { name: '30 Days' }).click()
    await expect(page).toHaveURL(/range=30d/)
    await page.locator('a[title^="Filter by"]').first().click()
    await expect(page).toHaveURL(/(page|referrer|country|browser|device)=/)
  })

  test('Beam\'s public dashboard renders live data', async ({ page }) => {
    await open(page, `/public/${SELF_SITE_ID}`)
    // Beam's own site always has traffic in the default range; zero here means
    // collection or the dashboard queries are broken.
    const total = page.locator('p', { hasText: /^Total Pageviews$/ }).locator('xpath=following-sibling::p[1]')
    const count = Number((await total.innerText()).replace(/[^0-9]/g, ''))
    expect(count, 'Total Pageviews on Beam\'s public dashboard').toBeGreaterThan(0)
  })

  test('signup and login forms render (not submitted)', async ({ page }) => {
    await open(page, '/signup')
    await expect(page.locator('input[type="email"]')).toBeVisible()
    await open(page, '/login')
    await expect(page.locator('input[type="password"]')).toBeVisible()
  })

  test('the dashboard requires a login', async ({ page }) => {
    await page.goto('/dashboard')
    await expect(page).toHaveURL(/\/login/)
  })

  test('the tracker script is served', async ({ page }) => {
    await page.unrouteAll()
    const res = await page.goto('/js/beam.js')
    expect(res?.status()).toBe(200)
    expect(res?.headers()['content-type'] ?? '').toContain('javascript')
    expect(await res!.text()).toContain('/api/collect')
  })

  test('the collect endpoint is up (CORS preflight only, nothing written)', async ({ page }) => {
    await open(page, '/')
    const preflight = await page.evaluate(async () => {
      const res = await fetch('/api/collect', { method: 'OPTIONS' })
      return { status: res.status, allow: res.headers.get('access-control-allow-methods') }
    })
    expect(preflight.status).toBe(204)
    expect(preflight.allow).toContain('POST')
  })

  test('sitemap, robots.txt and OG images are served', async ({ page }) => {
    const sitemap = await open(page, '/sitemap.xml')
    expect(await sitemap.text()).toContain('<loc>')
    const robots = await open(page, '/robots.txt')
    expect(await robots.text()).toContain('Sitemap:')
    const og = await open(page, '/og/landing')
    expect(og.headers()['content-type'] ?? '').toContain('image/svg+xml')
  })
})
