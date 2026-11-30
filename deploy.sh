#!/usr/bin/env bash
# deploy.sh — Safe production deploy for Beam
#
# Usage:
#   cd beam && bash deploy.sh
#   npm run deploy     (from beam/ directory)
#
# Steps (in order):
#   1. TypeScript typecheck — fail fast on type errors
#   2. D1 migrations apply --remote — never skip schema migrations
#   3. wrangler deploy — publish updated worker
#   4. Upload source maps to Sentry (needs SENTRY_AUTH_TOKEN; warns on failure)
#   5. (Optional) npm run ping — notify search engines (run separately)
#
# This script ensures migrations are always applied before code deploys.
# Run `npm run deploy:ping` to also ping search engines after deploying.

set -euo pipefail

# Local secrets (e.g. SENTRY_AUTH_TOKEN) from the gitignored .env next to this
# script, if present. Values in .env override the same names in the shell.
ENV_FILE="$(dirname "$0")/.env"
if [ -f "$ENV_FILE" ]; then
  set -a
  # shellcheck disable=SC1090
  . "$ENV_FILE"
  set +a
fi

echo "=== Beam Production Deploy ==="
echo ""

# ── 1. TypeScript typecheck ──────────────────────────────────────────────────
echo "Step 1/3: TypeScript typecheck..."
npm run typecheck
echo "  ✓ TypeScript clean"
echo ""

# ── 2. D1 migrations apply --remote ─────────────────────────────────────────
echo "Step 2/3: Applying D1 migrations to remote database..."
npx wrangler d1 migrations apply beam-db --remote
echo "  ✓ Migrations applied"
echo ""

# ── 3. Wrangler deploy ───────────────────────────────────────────────────────
# Uses wrangler-noroutesdeploy.toml (matches CI). The only difference from
# wrangler.toml is the omitted beam.keylightdigital.dev route block, which
# requires Zone:Edit on keylightdigital.dev. beam-privacy.com is a Worker
# Custom Domain (configured via dashboard) and persists across deploys
# regardless of this config.
#
# SENTRY_RELEASE tags every error with the commit; the bundle and source map
# written to dist/ are uploaded under that release in step 4.
RELEASE="$(git rev-parse HEAD)"
if [ -n "$(git status --porcelain -- src)" ]; then RELEASE="$RELEASE-dirty"; fi
echo "Step 3/3: Deploying Worker to Cloudflare (release $RELEASE)..."
rm -rf dist
npx wrangler deploy --config wrangler-noroutesdeploy.toml \
  --outdir dist --upload-source-maps --var "SENTRY_RELEASE:$RELEASE"
echo "  ✓ Worker deployed"
echo ""

# ── 4. Sentry source maps ───────────────────────────────────────────────────
# The Worker is already live, so a failed upload warns rather than aborts.
echo "Uploading source maps to Sentry..."
if bash scripts/sentry-sourcemaps.sh "$RELEASE" dist; then
  echo "  ✓ Source maps uploaded"
else
  echo "  ⚠ Source map upload FAILED — Sentry stack traces for $RELEASE will be minified"
fi
echo ""

echo "=== Deploy complete ==="
echo "Run 'npm run ping' to notify search engines."
