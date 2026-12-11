#!/usr/bin/env bash
# Runs on the VPS (installed at /srv/portals/bin/backup-db.sh). Dumps a portal's database to /srv/portals/<app>/backups
# and keeps the newest 14. Used before every deployment and by the nightly cron job that setup-portals.sh adds.
# Attachments are files in /srv/portals/<app>/shared/data/files: copy that folder and the backups off the server too.
# Usage: backup-db.sh <app> [label]
set -euo pipefail

APP="${1:?app missing (support, store, partners or licenses)}"
case "$APP" in support|store|partners|licenses) ;; *) echo "No database for: $APP" >&2; exit 2 ;; esac
LABEL="${2:-nightly}"
case "$LABEL" in *[!A-Za-z0-9._-]*) echo "Bad label: $LABEL" >&2; exit 2 ;; esac
BASE="/srv/portals/$APP"
ENV="$BASE/shared/$APP.env"
OUT="$BASE/backups"
mkdir -p "$OUT"; chmod 700 "$OUT"

get() { grep -E "^\s*$1\s*=" "$ENV" | tail -n 1 | sed -E "s/^[^=]*=\s*//; s/\s+$//; s/^['\"]//; s/['\"]$//"; }
DB_HOST="$(get DB_HOST)"; DB_PORT="$(get DB_PORT)"; DB_NAME="$(get DB_NAME)"; DB_USER="$(get DB_USER)"; DB_PASSWORD="$(get DB_PASSWORD)"

FILE="$OUT/$(date -u +%Y%m%dT%H%M%SZ)-$LABEL.sql.gz"
MYSQL_PWD="$DB_PASSWORD" mysqldump --single-transaction --no-tablespaces -h "${DB_HOST:-127.0.0.1}" -P "${DB_PORT:-3306}" -u "$DB_USER" "$DB_NAME" | gzip > "$FILE"
chmod 600 "$FILE"
echo "Backup written: $FILE"

ls -1t "$OUT"/*.sql.gz 2>/dev/null | tail -n +15 | xargs -r rm -f
