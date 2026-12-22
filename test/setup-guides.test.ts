import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { app } from '../src/index'
import {
  FREE_DAILY_PAGEVIEWS,
  FREE_EVENT_NAMES,
  FREE_GOALS,
  FREE_LIMITS_SENTENCE,
  PAGE_COUNTING_RULE,
} from '../src/lib/trackingFacts'

const BASE = 'https://beam-privacy.com'
const env = { PUBLIC_BASE_URL: BASE }

async function page(path: string): Promise<string> {
  const res = await app.request(`${BASE}${path}`, { headers: { Accept: 'text/html' } }, env)
  assert.equal(res.status, 200, path)
  return res.text()
}

async function sitemapPaths(): Promise<string[]> {
  const xml = await page('/sitemap.xml')
  return [...xml.matchAll(/<loc>https:\/\/beam-privacy\.com([^<]*)<\/loc>/g)].map((m) => m[1] || '/')
}

const attr = (html: string, pattern: RegExp): string | undefined => html.match(pattern)?.[1]

const EXPECTED_POSTS: Record<string, string> = {
  'plausible-alternative': 'Why We Built a Plausible Alternative',
  'cookie-free-analytics-guide': 'Cookie-Free Analytics in 2026: Why It Matters and How to Switch',
  'add-analytics-in-5-minutes': 'How to Add Cookie-Free Analytics to Any Website in 5 Minutes',
  'nextjs-privacy-analytics': 'Privacy Analytics for Next.js Apps: A Complete Setup Guide',
  'google-analytics-alternatives-2026': 'Google Analytics Alternatives in 2026: A Complete Guide',
  'beam-analytics-shutdown-migration-guide': 'beamanalytics.io Is Shutting Down: Your Migration Options',
}

test('every blog post is served under its own title, canonical link and structured data', async () => {
  const index = await page('/blog')
  const listed = [...index.matchAll(/<a href="\/blog\/([a-z0-9-]+)" class="hover:text-indigo-600">([^<]+)<\/a>/g)]
    .map((m) => [m[1]!, m[2]!] as const)
  assert.deepEqual(Object.fromEntries(listed), EXPECTED_POSTS)

  for (const [slug, title] of listed) {
    const html = await page(`/blog/${slug}`)
    const url = `${BASE}/blog/${slug}`
    assert.equal(attr(html, /<title>([^<]*)<\/title>/), `${title} — Beam`, slug)
    assert.equal(attr(html, /<h1[^>]*>([^<]*)<\/h1>/), title, slug)
    assert.equal(attr(html, /<link rel="canonical" href="([^"]*)"/), url, slug)
    assert.equal(attr(html, /<meta property="og:title" content="([^"]*)"/), title, slug)
    assert.equal(attr(html, /<meta property="og:url" content="([^"]*)"/), url, slug)
    const ld = JSON.parse(attr(html, /<script type="application\/ld\+json">([\s\S]*?)<\/script>/)!)
    assert.equal(ld.headline, title, slug)
    assert.equal(ld.url, url, slug)
    assert.equal(ld.mainEntityOfPage['@id'], url, slug)
  }
})

test('no public page claims page changes are tracked without a reload', async () => {
  const claims = [
    /auto-?(matically )?(tracks?|captures?)[^.<]*(navigation|route|pageview)/i,
    /automatically listens for/i,
    /handles (SPA|single-page)[^.]*(transitions|navigation)/i,
    /tracks route changes/i,
    /transitions aware/i,
    /client-navigation coverage/i,
    /dynamic route tracking/i,
    /pageview coverage stays accurate/i,
  ]
  for (const path of await sitemapPaths()) {
    const html = await page(path)
    for (const claim of claims) assert.doesNotMatch(html, claim, path)
  }
})

test('pages for sites that change pages in place state the page counting rule', async () => {
  const guides = (await sitemapPaths()).filter((path) => path.startsWith('/for/'))
  assert.equal(guides.length, 10)
  const others = ['/blog/nextjs-privacy-analytics', '/blog/add-analytics-in-5-minutes', '/how-it-works', '/vs/vercel-analytics']
  for (const path of [...guides, ...others]) assert.ok((await page(path)).includes(PAGE_COUNTING_RULE), path)
  for (const path of ['/for/nextjs', '/for/remix', '/for/framer']) {
    assert.match(await page(path), /but not the pages they/, path)
  }
})

test('the page counting rule matches the script', async () => {
  // If the script ever follows page changes, the guides and src/lib/trackingFacts.ts must change with it.
  assert.doesNotMatch(await page('/js/beam.js'), /pushState|replaceState|popstate|navigatesuccess|astro:page-load/)
})

test('no public page sends people to the npm package or a call that does not exist', async () => {
  for (const path of await sitemapPaths()) {
    const html = await page(path)
    assert.doesNotMatch(html, /@keylightdigital\/beam|npm install|useBeam/, path)
    assert.doesNotMatch(html, /\bbeam\((&#39;|')event/, path)
  }
})

test('the Astro guide imports the component current Astro exports', async () => {
  const html = await page('/for/astro')
  assert.match(html, /import \{ ClientRouter \} from 'astro:transitions'/)
  assert.doesNotMatch(html, /import \{ ViewTransitions \}/)
})

test('guides show the tested way to count a link: load the page in full', async () => {
  assert.ok((await page('/for/astro')).includes('&lt;a href="/pricing" data-astro-reload&gt;Pricing&lt;/a&gt;'))
  assert.ok((await page('/for/remix')).includes('&lt;Link to="/pricing" reloadDocument&gt;Pricing&lt;/Link&gt;'))
  for (const path of ['/for/nextjs', '/blog/nextjs-privacy-analytics']) {
    assert.ok((await page(path)).includes('&lt;a href="/pricing"&gt;Pricing&lt;/a&gt;'), path)
  }
})

test('Plausible is not described as lacking reports or alerts', async () => {
  const html = await page('/blog/plausible-alternative')
  for (const feature of ['Traffic alerts', 'Weekly digest emails']) {
    const row = html.match(new RegExp(`${feature}</td>[\\s\\S]*?</tr>`))?.[0] ?? ''
    const cells = [...row.matchAll(/<td[^>]*>([^<]*)<\/td>/g)].map((m) => m[1])
    assert.match(cells.at(-1) ?? '', /^✓/, feature)
  }
  const plausible = (await page('/switch')).match(/'plausible': \[\s*\{ feature[\s\S]*?\],/)?.[0] ?? ''
  assert.match(plausible, /Traffic alerts/)
  assert.doesNotMatch(plausible, /competitor: 'No'/)
})

test('Free plan limits are stated, and match what the code enforces', async () => {
  const collect = readFileSync(new URL('../src/routes/collect.ts', import.meta.url), 'utf8')
  assert.equal(Number(collect.match(/FREE_DAILY_CAP = (\d+)/)?.[1]), FREE_DAILY_PAGEVIEWS)
  assert.equal(Number(collect.match(/uniqueCount\?\.count \?\? 0\) >= (\d+)/)?.[1]), FREE_EVENT_NAMES)
  const dashboard = readFileSync(new URL('../src/routes/dashboard.ts', import.meta.url), 'utf8')
  assert.equal(Number(dashboard.match(/goalCount\?\.count \?\? 0\) >= (\d+)/)?.[1]), FREE_GOALS)

  for (const path of ['/', '/for/nextjs', '/blog/add-analytics-in-5-minutes']) {
    assert.ok((await page(path)).includes(FREE_LIMITS_SENTENCE), path)
  }
  for (const path of ['/', '/about']) {
    const html = await page(path)
    assert.match(html, /50,000 pageviews \/ month, up to 5,000 a day/, path)
    assert.match(html, /5 custom event names and 3 goals/, path)
  }
})

test('the removed WordPress plugin page redirects to the guide and nothing points at it', async () => {
  const res = await app.request(`${BASE}/wordpress-plugin?utm_source=x`, {}, env)
  assert.equal(res.status, 301)
  assert.equal(res.headers.get('location'), '/for/wordpress?utm_source=x')

  const paths = await sitemapPaths()
  assert.ok(!paths.includes('/wordpress-plugin'))
  for (const path of paths) {
    assert.doesNotMatch(await page(path), /\/wordpress-plugin|beam-wordpress-plugin|official (Beam |WordPress )?plugin/i, path)
  }
  const ping = readFileSync(new URL('../ping-sitemap.sh', import.meta.url), 'utf8')
  assert.doesNotMatch(ping, /wordpress-plugin/)

  const guide = await page('/for/wordpress')
  assert.match(guide, /Option A - Add to functions\.php/)
  assert.match(guide, /Option B - Use a header\/footer snippet plugin/)
})

test('Beam is described as open source (MIT), with self-hosting not supported', async () => {
  for (const [slug, open, selfHost] of [
    ['google-analytics-alternatives-2026', 'Open Source', 'Self-Hosted'],
    ['beam-analytics-shutdown-migration-guide', 'Open Source', 'Self-Host'],
  ] as const) {
    const table = (await page(`/blog/${slug}`)).match(/<table[\s\S]*?<\/table>/)?.[0] ?? ''
    const headers = [...table.matchAll(/<th[^>]*>([^<]*)<\/th>/g)].map((m) => m[1])
    const beam = table.match(/>Beam<\/td>[\s\S]*?<\/tr>/)?.[0] ?? ''
    const cells = ['Beam', ...[...beam.matchAll(/<td[^>]*>([^<]*)<\/td>/g)].map((m) => m[1])]
    assert.equal(cells.length, headers.length, slug)
    assert.equal(cells[headers.indexOf(open)], 'Yes (MIT)', slug)
    assert.equal(cells[headers.indexOf(selfHost)], 'Not supported', slug)
  }

  const beamCell = (html: string, feature: string) =>
    html.match(new RegExp(`${feature}</td>\\s*<td[^>]*>(?:\\s*<[^/][^>]*>)*\\s*([^<]*)`))?.[1]?.trim()
  for (const [path, selfHost] of [
    ['/vs/plausible', 'Self-hostable'],
    ['/vs/umami', 'Self-hostable'],
    ['/vs/matomo', 'Self-hostable'],
    ['/vs/rybbit', 'Self-hostable'],
    ['/blog/plausible-alternative', 'Self-hosting'],
  ] as const) {
    const html = await page(path)
    assert.match(beamCell(html, 'Open source') ?? '', /Yes \(MIT\)$/, path)
    assert.match(beamCell(html, selfHost) ?? '', /Not supported$/, path)
  }

  const calculator = await page('/switch')
  assert.match(calculator, /feature: 'Open source', beam: 'Yes \(MIT\)'/)
  assert.match(calculator, /feature: 'Self-hostable', beam: 'Not supported'/)

  for (const path of [...(await sitemapPaths()), '/product-hunt', '/show-hn']) {
    const html = await page(path)
    assert.doesNotMatch(html, /not open source|tracking script only|when self-hosted or proxied/i, path)
    assert.doesNotMatch(html, /Beam (is|can be) self-host/i, path)
  }
})
