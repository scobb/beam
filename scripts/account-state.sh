#!/usr/bin/env bash
# account-state.sh: lists the account facts that restoring a database would undo,
# one per line, so that a list from before can be compared with one from after.
# Read-only. Prints ids and settings, no email addresses. See docs/runbook.md.
#
# Usage: bash scripts/account-state.sh DB --remote > before.txt
#        bash scripts/account-state.sh DB --remote --config wrangler.staging.toml

set -euo pipefail
cd "$(dirname "$0")/.."

SQL="SELECT 'user ' || id || ' passwords-reset ' || session_version || ' plan ' || plan
    || ' emails-off ' || COALESCE(digest_opt_out, 0) || ' api-key ' || COALESCE(substr(api_key, 1, 6), 'none') AS line FROM users
  UNION ALL SELECT 'site ' || id || ' public ' || public || ' alerts ' || COALESCE(alerts_enabled, 1) FROM sites
  UNION ALL SELECT 'goal ' || id FROM goals
  ORDER BY line"

npx wrangler d1 execute "$@" --json --command "$SQL" |
  node -e 'for (const r of JSON.parse(require("fs").readFileSync(0, "utf8"))[0].results) console.log(r.line)'
