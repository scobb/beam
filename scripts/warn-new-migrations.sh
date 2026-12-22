#!/usr/bin/env bash
# Warns, without failing, when a pull request adds a D1 migration. Merging
# deploys, and CI does not apply migrations. Prints a GitHub annotation, which
# needs no write access, so it also works on pull requests from forks.
#
# Usage: scripts/warn-new-migrations.sh <base commit>

set -euo pipefail

added="$(git diff --name-only --no-renames --diff-filter=A "${1:?usage: warn-new-migrations.sh <base commit>}" HEAD -- 'migrations/*.sql')"
if [ -z "$added" ]; then
  echo "No new migrations."
  exit 0
fi

while IFS= read -r file; do
  echo "::warning file=$file,line=1,title=Apply this migration before merging::CI does not apply D1 migrations. After merging, the deploy will stop unless this one is already applied to production."
done <<< "$added"

{
  echo "### This pull request adds D1 migrations"
  echo
  while IFS= read -r file; do echo "- \`$file\`"; done <<< "$added"
  echo
  echo "Make sure they work with the code already in production, try them on staging, then, with the owner's go-ahead, apply them **before merging**: \`npx wrangler d1 migrations apply beam-db --remote\`"
} >> "${GITHUB_STEP_SUMMARY:-/dev/stdout}"
