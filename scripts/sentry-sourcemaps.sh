#!/usr/bin/env bash
# Uploads the deployed Worker bundle and its source map to Sentry, so stack
# traces point at src/*.ts instead of lines in a 1.4MB bundled index.js.
#
# Usage: scripts/sentry-sourcemaps.sh <release> [bundle-dir]
#
# <release> must equal the SENTRY_RELEASE var the Worker was deployed with
# (the SDK reads it from env); Sentry matches maps to events by release.
# Needs SENTRY_AUTH_TOKEN with project:releases scope.

set -euo pipefail

RELEASE="${1:?usage: sentry-sourcemaps.sh <release> [bundle-dir]}"
DIR="${2:-dist}"
ORG="${SENTRY_ORG:-keylight-digital}"
PROJECT="${SENTRY_PROJECT:-beam}"

if [ -z "${SENTRY_AUTH_TOKEN:-}" ]; then
  echo "SENTRY_AUTH_TOKEN is not set; cannot upload source maps for $RELEASE" >&2
  exit 1
fi
if [ ! -f "$DIR/index.js.map" ]; then
  echo "No $DIR/index.js.map; deploy with --outdir $DIR --upload-source-maps first" >&2
  exit 1
fi

npx sentry-cli releases new "$RELEASE" --org "$ORG" --project "$PROJECT"
# Events report frames at /index.js; "~/" matches that path on any host.
npx sentry-cli sourcemaps upload --org "$ORG" --project "$PROJECT" \
  --release "$RELEASE" --url-prefix '~/' "$DIR"
npx sentry-cli releases finalize "$RELEASE" --org "$ORG" --project "$PROJECT"
