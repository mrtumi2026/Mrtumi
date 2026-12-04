#!/usr/bin/env bash
# One-step release on the cPanel server: backup, install, migrate, restart, health check.
# Run from the app root after pulling the new code:  bash scripts/go-live.sh
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."

# Read single values from .env (works in the restricted cPanel shell).
envval() {
  grep -E "^$1=" .env | head -1 | cut -d= -f2- | sed -e 's/^"//' -e 's/"$//' -e "s/^'//" -e "s/'\$//"
}
DB_HOST="$(envval DB_HOST)"; DB_PORT="$(envval DB_PORT)"; DB_USER="$(envval DB_USER)"
DB_PASSWORD="$(envval DB_PASSWORD)"; DB_NAME="$(envval DB_NAME)"

mkdir -p "$HOME/db_backups"
chmod 700 "$HOME/db_backups"
FILE="$HOME/db_backups/mt_$(date +%Y%m%d_%H%M)_release.sql.gz"
MYSQL_PWD="${DB_PASSWORD:-}" mysqldump --single-transaction --no-tablespaces \
  -h"${DB_HOST:-127.0.0.1}" -P"${DB_PORT:-3306}" -u"${DB_USER}" "${DB_NAME}" | gzip > "$FILE"
chmod 600 "$FILE"
gzip -t "$FILE"
echo "BACKUP OK: $FILE ($(du -h "$FILE" | cut -f1))"

npm install --omit=dev --no-audit --no-fund 2>&1 | tail -3 || echo "NPM INSTALL WARNING (site keeps working without the optional picture shrinker)"
CONFIRM_PRODUCTION_MIGRATION=true npm run migrate:up 2>&1 | tail -6
mkdir -p tmp && touch tmp/restart.txt
sleep 8
node scripts/health-check.js
echo "LIVE COMMIT: $(git rev-parse --short HEAD)"
