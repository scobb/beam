// Outside CI, Playwright reuses a server already listening on 8787, and runs
// pointed at another local URL use whatever server is there. If that server was
// started without PUBLIC_BASE_URL set to a local address, its pages load Beam's
// tracker from a real deployment (beam-privacy.com by default) and every smoke
// test writes pageviews into real analytics. Stop before any test runs.

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]'])
const TRACKER_SRC = /<script[^>]*\bsrc="([^"]*\/js\/beam\.js)"[^>]*\bdata-site-id=/i

export default async function globalSetup(): Promise<void> {
  const base = new URL(process.env.BASE_URL ?? 'http://localhost:8787')
  const res = await fetch(new URL('/', base), {
    headers: { Accept: 'text/html' },
    signal: AbortSignal.timeout(15_000),
  })
  const src = TRACKER_SRC.exec(await res.text())?.[1]
  if (!src) return // no tracker on the page, nothing to leak

  const trackerHost = new URL(src, base).hostname
  if (!LOCAL_HOSTS.has(trackerHost) && trackerHost !== base.hostname) {
    throw new Error(
      `The server at ${base.origin} loads Beam's tracker from ${trackerHost}, so smoke tests would ` +
      'write to real analytics. Stop it and either let Playwright start its own server, or run ' +
      '`npm run dev -- --port 8787` (which sets PUBLIC_BASE_URL to localhost).',
    )
  }
}
