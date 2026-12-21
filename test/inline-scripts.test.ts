import test from 'node:test'
import assert from 'node:assert/strict'
import { Script } from 'node:vm'
import { app } from '../src/index'

// Page scripts live inside template literals, so `\'` reaches the browser as a
// bare `'`. One such apostrophe broke the whole /switch calculator (2026-12-07).
test('inline scripts on sitemap-backed public pages parse', async () => {
  const env = { PUBLIC_BASE_URL: 'https://beam-privacy.com' }
  const xml = await (await app.request('http://localhost/sitemap.xml', {}, env)).text()
  const paths = [...new Set([...xml.matchAll(/<loc>https?:\/\/[^/<]+([^<]*)<\/loc>/g)].map(m => m[1] || '/'))]
  assert.ok(paths.includes('/switch'))

  const broken: string[] = []
  let parsed = 0
  for (const path of paths) {
    const html = await (await app.request(`http://localhost${path}`, {}, env)).text()
    for (const [, attrs = '', code = ''] of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
      if (/\bsrc=|type="(?!text\/javascript)/i.test(attrs) || !code.trim()) continue
      parsed++
      try { new Script(code) } catch (err) { broken.push(`${path}: ${(err as Error).message}`) }
    }
  }
  assert.ok(parsed > 0)
  assert.deepEqual(broken, [])
})
