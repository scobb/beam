import test from 'node:test'
import assert from 'node:assert/strict'
import { app } from '../src/index'

/**
 * A headless crawler (browser "Other", 1600px, CN) has walked /demo's filter
 * links since 2026-04-18, ~950 renders a day by 2026-12. Every filter value is
 * a link to another query-string variant, and the demo data reseeds daily, so
 * the URL space never runs out. /demo itself stays indexable; its filtered
 * variants are closed to crawlers and do not load the tracker.
 */

const env = { PUBLIC_BASE_URL: 'https://beam-privacy.com' }

function get(path: string): Promise<Response> {
  return Promise.resolve(app.request(`https://beam-privacy.com${path}`, {}, env))
}

test('robots.txt disallows filtered demo variants but not /demo itself', async () => {
  const body = await (await get('/robots.txt')).text()
  assert.match(body, /^Disallow: \/demo\?$/m)
  assert.doesNotMatch(body, /^Disallow: \/demo$/m)
})

test('every same-page link on /demo is nofollow', async () => {
  const html = await (await get('/demo?range=7d&country=US')).text()
  const variantLinks = [...html.matchAll(/<a href="\?[^"]*"[^>]*>/g)].map(m => m[0])
  assert.ok(variantLinks.length >= 5, `expected filter and range links, saw ${variantLinks.length}`)
  for (const a of variantLinks) assert.match(a, /rel="nofollow"/, `missing nofollow: ${a}`)
})

test('filtered demo views are noindex and do not load the tracker', async () => {
  for (const path of ['/demo?country=US', '/demo?range=30d']) {
    const res = await get(path)
    const html = await res.text()
    assert.equal(res.status, 200)
    assert.equal(res.headers.get('x-robots-tag'), 'noindex, nofollow', path)
    assert.match(html, /<meta name="robots" content="noindex, nofollow"/, path)
    assert.doesNotMatch(html, /\/js\/beam\.js/, `${path} should not load the tracker`)
    assert.doesNotMatch(html, /demo_view/, `${path} should not send demo_view`)
  }
})

test('bare /demo and campaign links to it stay indexable and keep the tracker', async () => {
  for (const path of ['/demo', '/demo?ref=producthunt&utm_source=producthunt&utm_campaign=launch&offer=ph']) {
    const res = await get(path)
    const html = await res.text()
    assert.equal(res.status, 200)
    assert.equal(res.headers.get('x-robots-tag'), null, path)
    assert.match(html, /<meta name="robots" content="index, follow"/, path)
    assert.match(html, /\/js\/beam\.js/, path)
    assert.match(html, /demo_view/, path)
  }
})
