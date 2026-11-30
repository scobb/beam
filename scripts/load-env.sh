# Sourced by deploy.sh and ping-sitemap.sh: exports local secrets and
# overrides (SENTRY_AUTH_TOKEN, INDEXNOW_KEY, PUBLIC_BASE_URL, ...) from the
# gitignored .env at the repo root, if present. Values in .env override the
# same names already set in the shell.
_beam_env_file="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)/.env"
if [ -f "$_beam_env_file" ]; then
  set -a
  # shellcheck disable=SC1090
  . "$_beam_env_file"
  set +a
fi
unset _beam_env_file
