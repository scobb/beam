# Beam — Privacy-First Web Analytics

[![CI](https://github.com/scobb/beam/actions/workflows/ci.yml/badge.svg)](https://github.com/scobb/beam/actions/workflows/ci.yml)
[![Version](https://img.shields.io/badge/version-0.1.0-informational)](CHANGELOG.md)
[![Live](https://img.shields.io/badge/live-beam.keylightdigital.com-blue)](https://beam.keylightdigital.com)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

Beam is a lightweight, cookie-free, GDPR-compliant web analytics service built on Cloudflare's edge network. Add a tiny JS snippet to collect pageviews — no cookies, no stored IP addresses, no consent banner.

**Free for one site, $9/month (or $90/year) for unlimited sites** and up to 500,000 pageviews a month.

## Features

- **Cookie-free tracking** — no consent banners required
- **GDPR / CCPA compliant** — no cookies, and no IP addresses in your analytics
- **Edge-native** — runs on Cloudflare Workers, fast everywhere
- **Tiny script** — < 2KB gzipped, no dependencies
- **Real-time dashboard** — pageviews, referrers, countries, devices
- **Custom domains** — track as many sites as you want
- **Email reports** — weekly digests sent automatically
- **Stripe billing** — $9/month or $90/year, cancel anytime
- **API access** — query your analytics programmatically

## Live Site

[https://beam.keylightdigital.com](https://beam.keylightdigital.com)

## Quickstart

### 1. Sign up

Create an account at [beam.keylightdigital.com/register](https://beam.keylightdigital.com/register).

### 2. Add your site

After signing in, click **Add Site** and enter your domain.

### 3. Add the tracking snippet

Add this snippet before `</body>` on every page you want to track:

```html
<script
  async
  src="https://beam.keylightdigital.com/beam.js"
  data-site-id="YOUR_SITE_ID"
></script>
```

Replace `YOUR_SITE_ID` with the ID shown in your dashboard.

### 4. View your analytics

Visit your dashboard at [beam.keylightdigital.com/dashboard](https://beam.keylightdigital.com/dashboard).

## Tech Stack

| Layer | Technology |
|-------|-----------|
| Runtime | Cloudflare Workers (Hono framework) |
| Database | Cloudflare D1 (SQLite at the edge) |
| Cache / Sessions | Cloudflare KV |
| Payments | Stripe |
| Email | Resend API |
| Language | TypeScript |

## Self-Hosting

Beam is built on Cloudflare's free-tier-friendly stack. You can self-host it on your own Cloudflare account:

```bash
# Clone the repo
git clone https://github.com/scobb/beam.git
cd beam

# Install dependencies
npm install

# Configure your environment
cp .dev.vars.example .dev.vars
# Edit .dev.vars with your credentials

# Run migrations
npm run migrations:local

# Start dev server
npm run dev

# Deploy to Cloudflare Workers
npm run deploy
```

### Staging

`npm run deploy:staging` deploys to a separate Worker, database and KV namespace, and `npm run smoke:staging` tests it. Stripe keys there must be test-mode only. See the Staging section of [AGENTS.md](AGENTS.md).

### Environment Variables

For local development, copy `.dev.vars.example` to `.dev.vars`. For a deployment, set each one with `npx wrangler secret put <NAME>`:

| Name | Required | Purpose |
|------|----------|---------|
| `BEAM_JWT_SECRET` | Yes | Signs login sessions. Use a long random string, such as the output of `openssl rand -hex 32`. |
| `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET` | For billing | Checkout and subscription updates |
| `RESEND_API_KEY` | For email | Password resets, alerts and digests |
| `SENTRY_DSN` | No | Error monitoring |

**Set `BEAM_JWT_SECRET` before you deploy.** Without it, Beam signs sessions with a default value that is visible in this repo, and anyone could forge a login.

## API

Pageviews are recorded by the tracking script, which posts to `/api/collect`. Pro accounts can read their stats with an API key:

```bash
curl "https://beam-privacy.com/api/v1/sites/YOUR_SITE_ID/stats?range=7d" \
  -H "Authorization: Bearer beam_your_api_key_here"
```

`GET /api/v1/sites` lists your sites, and `GET /api/v1/sites/:id/events` returns custom events. `range` is `today`, `7d` or `30d`. Full reference: [beam-privacy.com/docs/api](https://beam-privacy.com/docs/api).

## Pricing

| Plan | Price | Features |
|------|-------|---------|
| Free | $0 | 1 site, 50K pageviews/mo |
| Pro | $9/mo or $90/yr | Unlimited sites, 500K pageviews/mo, email reports, API access |

## License

MIT — see [LICENSE](LICENSE)

## Examples

Working integration examples for popular frameworks are available at **[scobb/beam-examples](https://github.com/scobb/beam-examples)**:

| Framework | Example |
|-----------|---------|
| [Next.js](https://github.com/scobb/beam-examples/tree/main/examples/nextjs) | App Router + Pages Router with `next/script` |
| [Astro](https://github.com/scobb/beam-examples/tree/main/examples/astro) | Layout head integration |
| [SvelteKit](https://github.com/scobb/beam-examples/tree/main/examples/sveltekit) | `app.html` integration |

Each example includes "Run in 2 minutes" instructions.

## Contributing

Issues and PRs welcome. See [CONTRIBUTING.md](CONTRIBUTING.md), and open an issue first for larger changes.

---

Built by [Keylight Digital LLC](https://keylightdigital.com)
