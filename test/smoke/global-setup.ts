// Playwright reuses a server already listening on 8787 (outside CI). If that
// server was started without PUBLIC_BASE_URL, its pages load Beam's tracker
// from production and every smoke test writes pageviews into beam-privacy.com's
// real analytics. Stop before any test runs in that case.

const PRODUCTION_TRACKER = 'https://beam-privacy.com/js/beam.js'

export default async function globalSetup(): Promise<void> {
  const res = await fetch('http://localhost:8787/', { headers: { Accept: 'text/html' } })
  const html = await res.text()
  if (html.includes(PRODUCTION_TRACKER)) {
    throw new Error(
      'The server on localhost:8787 embeds the production tracker, so smoke tests would write ' +
      'to beam-privacy.com analytics. Stop it and either let Playwright start its own server, or run ' +
      '`npm run dev -- --port 8787` (which sets PUBLIC_BASE_URL to localhost).',
    )
  }
}
