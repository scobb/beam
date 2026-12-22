#!/usr/bin/env bash
# deploy-staging.sh — typecheck, migrate and deploy the staging Worker.
#
# Usage: npm run deploy:staging
#
# Does not load .env itself, which can hold production overrides;
# staging-target.ts reads only BEAM_STAGING_URL from it. Wrangler does load it.

set -euo pipefail
cd "$(dirname "$0")"
unset CLOUDFLARE_ENV PUBLIC_BASE_URL
# Wrangler lets this replace the Worker name in the config, which would send
# staging's code and empty database to production. Pinned, not unset, because
# wrangler would otherwise still take a value from .env.
export WRANGLER_CI_OVERRIDE_NAME=beam-staging

CONFIG=wrangler.staging.toml
DB=beam-db-staging

echo "=== Beam STAGING deploy ==="

# Stops here if the config points at anything but staging.
STAGING_URL="$(npx tsx scripts/staging-target.ts "$CONFIG")"
echo "Target: $STAGING_URL"

# Only these secrets belong on staging. In particular no RESEND_API_KEY (it
# would mail real people) and no SENTRY_DSN (it would raise production alerts).
npx wrangler secret list --config "$CONFIG" | node -e '
  const allowed = ["BEAM_JWT_SECRET", "STRIPE_SECRET_KEY", "STRIPE_WEBHOOK_SECRET", "STRIPE_LAUNCH_PROMOTION_CODE_ID"]
  const names = JSON.parse(require("fs").readFileSync(0, "utf8")).map(s => s.name)
  const extra = names.filter(n => !allowed.includes(n))
  if (extra.length) { console.error("REFUSING: remove these secrets from staging: " + extra.join(", ")); process.exit(1) }
  if (!names.includes("BEAM_JWT_SECRET")) { console.error("REFUSING: BEAM_JWT_SECRET is not set on staging (see AGENTS.md)"); process.exit(1) }
'

echo "Step 1/3: Typecheck..."
npm run typecheck

echo "Step 2/3: D1 migrations on $DB..."
npx wrangler d1 migrations apply "$DB" --remote --config "$CONFIG"
# The seeded Beam site has a production domain; collect would reject staging's
# own pageviews for it.
npx wrangler d1 execute "$DB" --remote --config "$CONFIG" --command \
  "UPDATE sites SET domain = '${STAGING_URL#https://}' WHERE id = 'dfa32f6b-0775-43df-a2c4-eb23787e5f03'"

echo "Step 3/3: Deploy..."
npx wrangler deploy --config "$CONFIG" --var "PUBLIC_BASE_URL:$STAGING_URL"

curl -fsS --retry 5 --retry-delay 2 --retry-all-errors "$STAGING_URL/health"
echo
echo "=== Staging is live: $STAGING_URL ==="
echo "Run 'npm run smoke:staging' to test it."
