#!/usr/bin/env bash
# test-visits-alert.sh: sends one real "far fewer visits" alert to Sentry from
# a throwaway local database, to check that the alert reaches your inbox.
#
# Usage: SENTRY_DSN=<the beam project's DSN> bash scripts/test-visits-alert.sh
#
# Never touches production: the database is local and deleted afterwards. The
# environment is "alert-test", so the daily job's monitor is left alone, and no
# customer email can be sent. In Sentry, resolve or delete the issue afterwards.

set -euo pipefail
cd "$(dirname "$0")/.."
: "${SENTRY_DSN:?Set SENTRY_DSN to the beam project DSN (Sentry > Project settings > Client keys)}"

PORT="${PORT:-8813}"
WORK="$(mktemp -d)"
LOG="$WORK/server.log"
SERVER=""
cleanup() {
  [ -z "$SERVER" ] || kill "$SERVER" 2>/dev/null || true
  [ -z "$SERVER" ] || wait "$SERVER" 2>/dev/null || true
  rm -rf "$WORK"
}
trap cleanup EXIT

# 77 days at 120 pageviews, then nothing for the last 24 hours.
cat > "$WORK/seed.sql" <<'SQL'
INSERT INTO pageviews (site_id, path, browser, timestamp)
WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < 9239)
SELECT (SELECT id FROM sites LIMIT 1), '/', CASE WHEN i % 3 = 0 THEN 'Safari' ELSE 'Chrome' END,
  strftime('%Y-%m-%dT%H:%M:%S.000Z', 'now', '-1 day', '-' || (i * 720 + 60) || ' seconds')
FROM n;
SQL
npx wrangler d1 migrations apply beam-db --local --persist-to "$WORK/db" > "$LOG" 2>&1 || { cat "$LOG"; exit 1; }
npx wrangler d1 execute beam-db --local --persist-to "$WORK/db" --file "$WORK/seed.sql" > "$LOG" 2>&1 || { cat "$LOG"; exit 1; }

npx wrangler dev --port "$PORT" --test-scheduled --persist-to "$WORK/db" \
  --var ENVIRONMENT:alert-test --var "SENTRY_DSN:$SENTRY_DSN" --var RESEND_API_KEY: --var NEXUS_API_KEY: \
  --var DIGEST_MODE: --var DIGEST_PREVIEW_TO: --var "PUBLIC_BASE_URL:http://localhost:$PORT" > "$LOG" 2>&1 &
SERVER=$!
for _ in $(seq 60); do
  grep -q "Ready on" "$LOG" && break
  kill -0 "$SERVER" 2>/dev/null || { echo "The local server did not start (is port $PORT in use?)"; exit 1; }
  sleep 1
done
grep -q "Ready on" "$LOG" || { echo "The local server did not start in time"; exit 1; }

curl -fsS "http://localhost:$PORT/__scheduled?cron=0+9+*+*+*"
echo
sleep 5 # let the SDK finish sending
if grep -q "\[scheduled\]" "$LOG"; then grep "\[scheduled\]" "$LOG"; echo "A job failed, so this test proves nothing"; exit 1; fi
echo "Sent. Expect an email from Sentry: \"Beam is recording far fewer visits than normal\", environment alert-test."
