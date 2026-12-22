import { defineConfig, devices } from '@playwright/test'

// When BASE_URL is set to anything else, Playwright does not start wrangler dev.
const DEFAULT_LOCAL_URL = 'http://localhost:8787'
const BASE_URL = process.env.BASE_URL ?? DEFAULT_LOCAL_URL
const baseOrigin = new URL(BASE_URL).origin
const startsOwnServer = baseOrigin === DEFAULT_LOCAL_URL
const isLocalHost = ['localhost', '127.0.0.1', '[::1]'].includes(new URL(BASE_URL).hostname)
// Against production only the read-only prod.spec.ts may run: the other
// suites sign up users, create sites and post pageviews.
const isProduction = new URL(BASE_URL).hostname === 'beam-privacy.com'

// Pages embed Beam's own tracker from PUBLIC_BASE_URL, which defaults to
// https://beam-privacy.com. Without this override every local run sends its
// pageviews to production analytics.
const LOCAL_SERVER_COMMAND = `npx wrangler dev --port 8787 --var PUBLIC_BASE_URL:${DEFAULT_LOCAL_URL} --var OWNER_EMAILS:smoke-owner@example.com`

export default defineConfig({
  testDir: './test/smoke',

  // prod.spec.ts is the read-only subset for the live site (npm run smoke:prod)
  // and the only file that runs against production. Every other target skips
  // it: it checks production-only data such as Beam's own public dashboard.
  ...(isProduction
    ? { testMatch: ['**/prod.spec.ts'] }
    : { testIgnore: ['**/prod.spec.ts'] }),

  // Fail the build on CI if you accidentally left test.only in the source code.
  forbidOnly: !!process.env.CI,

  // Retries on CI to handle flakiness from wrangler dev startup
  retries: process.env.CI ? 1 : 0,

  // Refuses to run against a reused server that still points at production.
  // Any local server (including one Playwright reuses) must not point the
  // tracker at a real deployment.
  globalSetup: isLocalHost ? './test/smoke/global-setup.ts' : undefined,

  // Run tests sequentially to avoid overwhelming the local wrangler dev server
  workers: 1,

  reporter: [['list'], ['html', { open: 'never', outputFolder: 'screenshots/smoke/report' }]],

  use: {
    baseURL: BASE_URL,
    // Capture screenshots on failure
    screenshot: 'only-on-failure',
    // Capture trace on first retry
    trace: 'on-first-retry',
  },

  projects: [
    {
      name: 'desktop',
      use: {
        ...devices['Desktop Chrome'],
        viewport: { width: 1280, height: 720 },
      },
    },
    {
      name: 'mobile',
      use: {
        ...devices['Pixel 5'],
        // Pixel 5 is 393x851 — representative Android mobile viewport
      },
    },
  ],

  // Start wrangler dev automatically when not testing against a remote URL
  webServer: startsOwnServer ? {
    command: LOCAL_SERVER_COMMAND,
    port: 8787,
    timeout: 60_000,
    reuseExistingServer: !process.env.CI,
  } : undefined,
})
