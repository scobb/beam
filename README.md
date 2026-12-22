# Beam — Privacy-First Web Analytics

[![CI](https://github.com/scobb/beam/actions/workflows/ci.yml/badge.svg)](https://github.com/scobb/beam/actions/workflows/ci.yml)
[![Version](https://img.shields.io/badge/version-0.1.0-informational)](CHANGELOG.md)
[![Live](https://img.shields.io/badge/live-beam--privacy.com-blue)](https://beam-privacy.com)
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
- **Traffic alerts** — email when a site stops sending pageviews or spikes
- **Stripe billing** — $9/month or $90/year, cancel anytime
- **API access** — query your analytics programmatically

## Live Site

[https://beam-privacy.com](https://beam-privacy.com)

## Quickstart

### 1. Sign up

Create an account at [beam-privacy.com/signup](https://beam-privacy.com/signup).

### 2. Add your site

After signing in, click **Add Site** and enter your domain.

### 3. Add the tracking snippet

Add this snippet before `</body>` on every page you want to track:

```html
<script
  defer
  src="https://beam-privacy.com/js/beam.js"
  data-site-id="YOUR_SITE_ID"
></script>
```

Replace `YOUR_SITE_ID` with the ID shown in your dashboard.

### 4. View your analytics

Visit your dashboard at [beam-privacy.com/dashboard](https://beam-privacy.com/dashboard).

## Tech Stack

| Layer | Technology |
|-------|-----------|
| Runtime | Cloudflare Workers (Hono framework) |
| Database | Cloudflare D1 (SQLite at the edge) |
| Cache / Sessions | Cloudflare KV |
| Payments | Stripe |
| Email | Resend API |
| Language | TypeScript |

## Running your own copy

Beam doesn't currently offer support for this. The defaults in this repo point at Beam's own production service.

For local development:

```bash
git clone https://github.com/scobb/beam.git
cd beam
npm install
cp .dev.vars.example .dev.vars   # then set BEAM_JWT_SECRET
npm run migrations:local
npm run dev
```

Before deploying a copy to your own Cloudflare account:

1. Create your own D1 database, named `beam-db`, and a KV namespace. Put their ids in both `wrangler.toml` and `wrangler-noroutesdeploy.toml`.
2. In both files, add `PUBLIC_BASE_URL` with your own address under `[vars]`. Without it, your pages load Beam's production tracker and your traffic lands in Beam's analytics.
3. In `wrangler.toml`, remove the `routes` block.
4. Set `BEAM_JWT_SECRET` (see below) **before the first deploy**.
5. Run `npm run deploy`.

Not configurable:

- **Billing:** with `ENVIRONMENT = "production"`, checkout always uses Beam's Stripe price ids. Change them in `src/lib/pricing.ts`.
- **Email:** sender, admin and reply-to addresses are hardcoded (search `src/` for `keylightdigital.dev` and `support@beam-privacy.com`). Weekly digests also need `DIGEST_MODE=live`. Site copy and legal pages also describe Beam's own service.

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

**Set `BEAM_JWT_SECRET` before you deploy.** Without it, nobody can sign up or log in: Beam refuses to run on a default secret outside local development.

## API

Pageviews are recorded by the tracking script, which posts to `/api/collect`. Pro accounts can read their stats with an API key:

```bash
curl "https://beam-privacy.com/api/v1/sites/YOUR_SITE_ID/stats?range=7d" \
  -H "Authorization: Bearer YOUR_API_KEY"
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
