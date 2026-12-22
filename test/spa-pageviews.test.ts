import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import { BEAM_JS } from '../src/routes/tracking'

/** The script as customers had it before data-spa existed. */
const BEFORE = readFileSync(new URL('./helpers/beam-before-spa.js', import.meta.url), 'utf8')

interface Options {
  url?: string
  attrs?: Record<string, string>
  referrer?: string
  doNotTrack?: string
  prerendering?: boolean
}

/** A page with just the browser features the script uses, and a hand-moved clock. */
function browser({ url = 'https://shop.example/', attrs = {}, referrer = 'https://news.example/', doNotTrack, prerendering = false }: Options = {}) {
  const requests: { url: string; init: Record<string, unknown>; body: Record<string, unknown> }[] = []
  const listeners: Record<string, ((e: unknown) => void)[]> = {}
  let timers: { id: number; at: number; fn: () => void }[] = []
  let now = 1_000_000
  let nextId = 1
  const location = new URL(url)
  const on = (type: string, fn: (e: unknown) => void) => { (listeners[type] ??= []).push(fn) }
  const move = (_s: unknown, _t: unknown, to?: string) => {
    if (to === 'https://evil.example/') throw new Error('SecurityError')
    if (to) location.href = new URL(to, location.href).href
    return undefined
  }
  const history = { pushState: move, replaceState: move }
  class FakeDate extends Date { static now() { return now } }
  const window: Record<string, unknown> = {
    location, history, URL, URLSearchParams, Intl, Date: FakeDate,
    document: { currentScript: null as unknown, referrer, prerendering, addEventListener: on },
    navigator: { language: 'en-US', doNotTrack },
    screen: { width: 1440 },
    addEventListener: on,
    setTimeout: (fn: () => void, ms: number) => { timers.push({ id: nextId, at: now + ms, fn }); return nextId++ },
    clearTimeout: (id: number) => { timers = timers.filter(t => t.id !== id) },
    fetch: (to: string, init: Record<string, unknown>) => {
      // Copied, because deepEqual rejects objects made inside the vm context.
      requests.push({ url: to, init: JSON.parse(JSON.stringify(init)), body: JSON.parse(String(init.body)) })
      return Promise.resolve()
    },
  }
  window.window = window
  const context = vm.createContext(window)
  const emit = (type: string, event: unknown = {}) => { for (const fn of listeners[type] ?? []) fn(event) }
  const page = {
    requests, listeners, history, native: move, window, emit,
    paths: () => requests.map(r => r.body.path),
    run(script = BEAM_JS, more: Record<string, string> = {}) {
      const all: Record<string, string> = { 'data-site-id': 'site-1', ...attrs, ...more }
      ;(window.document as { currentScript: unknown }).currentScript = {
        src: 'https://beam.example/js/beam.js',
        getAttribute: (name: string) => all[name] ?? null,
      }
      vm.runInContext(script, context)
      return page
    },
    wait(ms: number) {
      const end = now + ms
      for (;;) {
        const due = timers.filter(t => t.at <= end).sort((a, b) => a.at - b.at)[0]
        if (!due) break
        now = due.at
        timers = timers.filter(t => t !== due)
        due.fn()
      }
      now = end
      return page
    },
    push(to: string) { history.pushState({}, '', to); return page },
    replace(to: string) { history.replaceState({}, '', to); return page },
    /** Back or forward: the address changes first, then popstate fires. */
    pop(to: string) { location.href = new URL(to, location.href).href; emit('popstate'); return page },
  }
  return page
}

const spa = (options: Options = {}) => browser({ ...options, attrs: { 'data-spa': '', ...options.attrs } })
const browse = (page: ReturnType<typeof browser>) => {
  page.wait(5000).push('/a').wait(5000).replace('/b').wait(5000).pop('/').wait(5000)
  page.emit('pagehide')
  page.emit('pageshow', { persisted: true })
  page.wait(5000)
}

test('without data-spa, requests are identical to the script before it existed', () => {
  const cases: Options[] = [
    {},
    { url: 'https://shop.example/p/?utm_source=n&utm_medium=email&utm_campaign=c&x=1#h' },
    { referrer: '' },
    { attrs: { 'data-api': 'https://proxy.example' } },
    { attrs: { 'data-spa': 'false' } },
    { doNotTrack: '1' },
    { prerendering: true },
  ]
  for (const options of cases) {
    const [before, after] = [BEFORE, BEAM_JS].map((script) => {
      const page = browser(options).run(script)
      const track = (page.window.beam as { track?: (n: string, p?: unknown) => void } | undefined)?.track
      track?.('signup', { plan: 'pro' })
      browse(page)
      track?.('later')
      return page
    })
    assert.deepEqual(after!.requests, before!.requests, JSON.stringify(options))
    assert.equal(after!.requests.length, options.doNotTrack ? 0 : 3)
    // Nothing on the page is touched either.
    assert.deepEqual(Object.keys(after!.window), Object.keys(before!.window))
    assert.deepEqual(after!.listeners, {})
    assert.equal(after!.history.pushState, after!.native)
    assert.equal(after!.history.replaceState, after!.native)
  }
})

test('every data-spa request is sent the same way as the first one', () => {
  const page = spa().run()
  const first = browser().run(BEFORE).requests[0]!
  page.wait(5000).push('/a').wait(300)
  assert.equal(page.requests.length, 2)
  assert.deepEqual(page.requests[0], first)
  const { body: _a, ...init } = page.requests[1]!.init
  const { body: _b, ...firstInit } = first.init
  assert.deepEqual(init, firstInit)
  assert.equal(page.requests[1]!.url, first.url)
})

test('push, replace, back and forward each count once', () => {
  const page = spa().run().wait(5000)
  page.push('/a').wait(5000).push('/b').wait(5000).pop('/a').wait(5000).pop('/b').wait(5000).replace('/c').wait(5000)
  assert.deepEqual(page.paths(), ['/', '/a', '/b', '/a', '/b', '/c'])
})

test('query, hash, trailing-slash and same-path changes do not count', () => {
  const page = spa({ url: 'https://shop.example/list' }).run().wait(5000)
  page.push('/list?page=2').wait(5000).push('/list#top').wait(5000).replace('/list/').wait(5000).pop('/list').wait(5000).replace('/list').wait(5000)
  assert.deepEqual(page.paths(), ['/list'])
})

test('a redirect counts once, at its destination', () => {
  const page = spa().run().wait(5000)
  page.push('/old').wait(20).replace('/new').wait(5000)
  page.push('/x').wait(20).push('/y').wait(5000)
  assert.deepEqual(page.paths(), ['/', '/new', '/y'])
})

test('a replaceState soon after a counted view belongs to that view', () => {
  const page = spa().run().wait(200).replace('/en').wait(5000)
  assert.deepEqual(page.paths(), ['/'])
  page.push('/en/a').wait(5000).pop('/en').wait(5000)
  assert.deepEqual(page.paths(), ['/', '/en/a', '/en'])
})

test('a router calling replaceState during popstate does not hide the navigation (Next.js)', () => {
  const page = spa().run().wait(5000).push('/a').wait(700)
  // The router's popstate listener runs before ours, with the path already changed.
  ;(page.window.location as URL).href = 'https://shop.example/'
  page.replace('/')
  page.emit('popstate')
  page.wait(5000)
  assert.deepEqual(page.paths(), ['/', '/a', '/'])
})

test('leaving before the delay is over still counts the page, once', () => {
  const page = spa().run().wait(5000).push('/a').wait(50)
  page.emit('pagehide')
  page.wait(5000)
  assert.deepEqual(page.paths(), ['/', '/a'])
})

test('later pageviews keep the source of the visit', () => {
  const page = spa({ url: 'https://shop.example/?utm_source=n&utm_medium=email&utm_campaign=c' }).run().wait(5000).push('/a').wait(5000)
  const { path: _p, ...landing } = page.requests[0]!.body
  const { path, ...later } = page.requests[1]!.body
  assert.equal(path, '/a')
  assert.deepEqual(later, landing)
  assert.equal(later.referrer, 'https://news.example/')
})

test('a back/forward-cache restore counts, an ordinary pageshow does not', () => {
  const page = spa().run().wait(5000)
  page.emit('pageshow', { persisted: false })
  assert.equal(page.requests.length, 1)
  page.emit('pageshow', { persisted: true })
  assert.deepEqual(page.paths(), ['/', '/'])
})

test('a prerendered page counts only once shown', () => {
  const page = spa({ prerendering: true }).run().wait(5000).replace('/en').wait(5000)
  assert.equal(page.requests.length, 0)
  page.emit('prerenderingchange')
  page.push('/a').wait(5000)
  assert.deepEqual(page.paths(), ['/en', '/a'])
})

test('two sites on one page each count once; the same snippet run again adds nothing', () => {
  const page = spa().run().run(BEAM_JS, { 'data-site-id': 'site-2' }).wait(5000).push('/a').run().wait(5000)
  const seen = page.requests.map(r => `${r.body.site_id} ${r.body.path}`).sort()
  assert.deepEqual(seen, ['site-1 /', 'site-1 /a', 'site-2 /', 'site-2 /a'])
})

test('Do Not Track leaves the page alone', () => {
  const page = spa({ doNotTrack: '1' }).run()
  browse(page)
  assert.equal(page.requests.length, 0)
  assert.equal(page.history.pushState, page.native)
})

test('history calls keep their result and their own errors', () => {
  const page = spa().run().wait(5000)
  assert.equal(page.history.pushState({}, '', '/a'), undefined)
  assert.throws(() => page.push('https://evil.example/'), /SecurityError/)
  page.wait(5000).push('/b').wait(5000)
  assert.deepEqual(page.paths(), ['/', '/a', '/b'])
})
